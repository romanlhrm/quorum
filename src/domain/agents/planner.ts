import type { Diff } from "../diff/diff.types.ts";
import { reviewableHunks } from "../diff/hunk-lookup.ts";
import { renderHunkWindow } from "../diff/render-hunk.ts";
import type { LLMProvider } from "../ports/llm-provider.ts";
import { PlannerOutput, type ReviewTask } from "../schemas/review-plan.ts";

const PLANNER_SYSTEM =
  "You are the planner in a multi-agent code review. For each changed hunk you decide WHICH review " +
  "concerns genuinely warrant a specialist pass. The concerns are: correctness, security, performance, " +
  "maintainability. Be selective — do NOT default to all four. A pure-formatting hunk may need none; a " +
  "hunk touching auth needs security; a tight loop needs performance. Choosing well is the point.";

interface EnumeratedHunk {
  readonly file: string;
  readonly hunkIndex: number;
  readonly window: string;
}

function enumerateHunks(diff: Diff): EnumeratedHunk[] {
  return reviewableHunks(diff).shown.map((h) => ({ file: h.file, hunkIndex: h.hunkIndex, window: renderHunkWindow(h.file, h.hunk) }));
}

function buildPrompt(hunks: EnumeratedHunk[]): string {
  const blocks = hunks
    .map((h) => `### file="${h.file}" hunkIndex=${h.hunkIndex}\n${h.window}`)
    .join("\n\n");
  return (
    `${blocks}\n\n` +
    "For each hunk above, return the concerns that genuinely warrant review and a one-line reason. " +
    "Reference `file` and `hunkIndex` exactly as shown. Omit a hunk entirely if no concern applies."
  );
}

/**
 * Decompose a diff into review tasks. The planner picks the applicable concerns
 * PER hunk (variable topology), and the code expands each (hunk × concern) into
 * one task with a deterministic id. Items referencing a hunk that does not exist
 * are refused and returned, so the caller can list them as coverage gaps.
 */
export async function plan(
  diff: Diff,
  provider: LLMProvider,
  opts: { maxTokens?: number } = {},
): Promise<{ tasks: ReviewTask[]; refused: Array<{ file: string; hunkIndex: number }> }> {
  const hunks = enumerateHunks(diff);
  if (hunks.length === 0) return { tasks: [], refused: [] };

  const result = await provider.complete(
    { role: "planner", system: PLANNER_SYSTEM, user: buildPrompt(hunks), maxTokens: opts.maxTokens ?? 4096 },
    PlannerOutput,
  );

  const known = new Set(hunks.map((h) => `${h.file}#${h.hunkIndex}`));
  const tasks: ReviewTask[] = [];
  const refused: Array<{ file: string; hunkIndex: number }> = [];
  for (const item of result.parsed.items) {
    if (refused.some((r) => r.file === item.file && r.hunkIndex === item.hunkIndex)) continue; // refused once, listed once
    if (!known.has(`${item.file}#${item.hunkIndex}`)) {
      refused.push({ file: item.file, hunkIndex: item.hunkIndex });
      continue;
    }
    for (const concern of item.concerns) {
      const id = `t:${item.file}#${item.hunkIndex}:${concern}`;
      if (tasks.some((t) => t.id === id)) continue; // a repeated item or concern is the same task: plan it once
      tasks.push({ id, file: item.file, hunkIndex: item.hunkIndex, concern });
    }
  }
  return { tasks, refused };
}
