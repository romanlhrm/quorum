import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeProvider, resolveMode } from "../adapters/llm/make-provider.ts";
import { writeTrace } from "../adapters/io/trace-writer.ts";
import { systemClock } from "../adapters/system-clock.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_FIXTURES_DIR, DEFAULT_KEEP } from "../config.ts";
import { reviewableHunks } from "../domain/diff/hunk-lookup.ts";
import { parseDiff } from "../domain/diff/parse-diff.ts";
import { runReview, type ReviewOutcome } from "../domain/orchestrator.ts";
import type { Clock } from "../domain/ports/clock.ts";
import { FatalProviderError, type LLMProvider } from "../domain/ports/llm-provider.ts";
import { oneLine, renderReportMarkdown } from "../render/report-markdown.ts";
import { renderTraceSummary } from "../render/trace-summary.ts";
import { errorLabel, internalError } from "./internal-error.ts";

const REPLAY_HINT =
  "Replay mode only knows the committed examples. To review your own diff run it live: PROVIDER=live ANTHROPIC_API_KEY=<key> bun run review <diff-file>";

/** Deterministic counter clock — keeps replay traces stable (no wall time). */
function counterClock(): Clock {
  let t = 0;
  return { now: () => (t += 1) };
}

async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: { provider?: LLMProvider },
): Promise<number> {
  const file = argv[0];
  if (argv.length !== 1 || !file) {
    process.stderr.write("usage: review <diff-file>   (PROVIDER=replay|record|live, default replay)\n");
    return 2;
  }

  let mode: ReturnType<typeof resolveMode>;
  try {
    mode = resolveMode(env);
  } catch (e) {
    process.stderr.write(`${oneLine(e instanceof Error ? e.message : String(e))}\n`);
    return 2;
  }

  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    process.stderr.write(`${oneLine(`cannot read diff file ${file}: ${e instanceof Error ? e.message : String(e)}`)}\n`);
    return 2;
  }
  const diff = parseDiff(raw);
  const reviewable = reviewableHunks(diff);
  // A file that is UTF-16 as a whole: no hunk shown, every gap outside every section, and a UTF-16 byte order mark at
  // the start (FF FE or FE FF, which read as UTF-8 give two U+FFFD) or a NUL in every line outside every hunk.
  // UTF-16 text after a UTF-8 diff, and UTF-8 text with a NUL in some lines only, get a report.
  if (reviewable.shown.length === 0 && reviewable.gaps.every((g) => g.section === 0)) {
    const rawLines = raw.split("\n");
    if (raw.startsWith("\u{FFFD}\u{FFFD}") || (diff.unplaced.length > 0 && diff.unplaced.every((n) => rawLines[n - 1]?.includes("\u0000")))) {
      process.stderr.write("no reviewable files in diff: the file is not UTF-8 text (for example UTF-16 from a shell redirect); save it as UTF-8\n");
      return 1;
    }
  }
  // Nothing at all to review. A diff whose hunks are all refused goes on, so its report lists them.
  if (reviewable.shown.length === 0 && reviewable.gaps.length === 0) {
    process.stderr.write("no reviewable hunk found in the input\n");
    return 1;
  }

  const provider = deps.provider ?? makeProvider({ mode, fixturesDir: env["FIXTURES_DIR"] ?? DEFAULT_FIXTURES_DIR });
  const runId = `run-${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 8)}`;
  const clock = mode === "replay" ? counterClock() : systemClock;

  let outcome: ReviewOutcome;
  try {
    outcome = await runReview(diff, {
      provider,
      cfg: DEFAULT_KEEP,
      concurrency: DEFAULT_CONCURRENCY,
      runId,
      clock,
    });
  } catch (e) {
    if (e instanceof FatalProviderError) {
      process.stderr.write(`${oneLine(e.message)}\n${REPLAY_HINT}\n`);
      return 3;
    }
    throw e;
  }
  const { report, trace } = outcome;

  // The report goes out before the trace file: a trace that cannot be written costs one warning line, never the review.
  process.stdout.write(renderReportMarkdown(report));
  process.stderr.write(`\n--- execution trace (${mode}) ---\n${renderTraceSummary(trace)}\n`);
  const tracePath = join("runs", `${runId}.jsonl`);
  try {
    writeTrace(tracePath, trace);
    process.stderr.write(`\ntrace written to ${tracePath}\n`);
  } catch (e) {
    process.stderr.write(`\nwarning: trace not written to ${tracePath} (${errorLabel(e)})\n`);
  }

  return report.runStatus === "failed" ? 1 : 0;
}

/** Exit codes: 0 success or partial, 1 failed or no hunk to review, 2 usage, 3 fixtures do not match this code, 4 internal error. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: { provider?: LLMProvider } = {},
): Promise<number> {
  try {
    return await run(argv, env, deps);
  } catch (e) {
    return internalError(e);
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), process.env));
}
