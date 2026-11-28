// The coverage seam: what the planner was shown is what got reviewed, or the report says it was not.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { z } from "zod";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import { runReview } from "../../src/domain/orchestrator.ts";
import type { LLMProvider, LlmRequest, LlmResult } from "../../src/domain/ports/llm-provider.ts";
import { renderReportMarkdown } from "../../src/render/report-markdown.ts";

const L = (...l: string[]): string => `${l.join("\n")}\n`;
const simple = L("diff --git a/app.ts b/app.ts", "--- a/app.ts", "+++ b/app.ts", "@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 1;", "+const b = 2;");
const modeOnly = L("diff --git a/app.ts b/app.ts", "old mode 100644", "new mode 100755");
const binarySameAsText = L(
  "diff --git a/x.ts b/x.ts", "Binary files a/x.ts and b/x.ts differ", "@@ -1 +1 @@", "-old", "+BINARY-HUNK",
  "diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-t", "+TEXT-HUNK",
);
const binaryThenText = L("diff --git a/x.bin b/x.bin", "Binary files a/x.bin and b/x.bin differ", "@@ -1 +1 @@", "-old", "+BINARY-HUNK") + simple;
const noPathThenText = L("diff --git a/x.ts b/x.ts", "--- /dev/null", "+++ /dev/null", "@@ -1 +1 @@", "-p", "+q") + simple;
const renameWithHunk = L("diff --git a/old.ts b/new.ts", "similarity index 90%", "rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts", "@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 1;", "+const b = 2;");
const fixture = (name: string): string => readFileSync(`tests/fixtures/${name}`, "utf8");

interface Opts {
  concerns?: string[];
  items?: unknown[];
  repeatItems?: boolean;
  select?: (label: string) => boolean;
  delay?: (role: string, n: number) => number;
  fail?: (role: string, n: number) => Error | null;
}

/** The planner plans every block it is shown; each reviewer flags the first new line of its window; verifiers uphold. */
function echo(opts: Opts = {}) {
  const seen: Record<LlmRequest["role"], string[]> = { planner: [], reviewer: [], verifier: [] };
  const provider: LLMProvider = {
    async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
      const n = seen[req.role].push(req.user) - 1;
      const d = opts.delay?.(req.role, n) ?? 0;
      if (d) await new Promise((r) => setTimeout(r, d));
      const f = opts.fail?.(req.role, n);
      if (f) throw f;
      let parsed: unknown;
      if (req.role === "planner") {
        let items: unknown[] =
          opts.items ??
          blocks(req.user)
            .filter((b) => opts.select?.(b.label) ?? true)
            .map((b) => ({ file: b.label.slice(0, b.label.lastIndexOf("#")), hunkIndex: Number(b.label.slice(b.label.lastIndexOf("#") + 1)), concerns: opts.concerns ?? ["security"], reason: "x" }));
        if (opts.repeatItems) items = [...items, ...items];
        parsed = { items };
      } else if (req.role === "reviewer") {
        const m = /^\s*(\d+) [+ ] /m.exec(req.user);
        parsed = { findings: m ? [{ lineStart: Number(m[1]), lineEnd: Number(m[1]), severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] : [] };
      } else {
        parsed = { outcome: "upheld", confidence: 0.9, reasoning: "r" };
      }
      return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
    },
  };
  return { provider, seen };
}

/** The planner prompt's blocks, each as its label `file#hunkIndex` and the hunk window under it. */
function blocks(plannerUser: string | undefined): Array<{ label: string; window: string }> {
  if (plannerUser === undefined) return [];
  return plannerUser
    .split("\n\n")
    .filter((b) => b.startsWith("### "))
    .map((b) => {
      const m = /^### file="(.*)" hunkIndex=(\d+)$/.exec(b.slice(0, b.indexOf("\n")))!;
      return { label: `${m[1]}#${m[2]}`, window: b.slice(b.indexOf("\n") + 1) };
    });
}
const reviewerWindow = (u: string): string => u.split("\n\nReport ")[0]!;
const verifierWindow = (u: string): string => u.slice(u.indexOf("this hunk:\n") + "this hunk:\n".length).split("\n\n")[0]!;

async function run(raw: string, opts: Opts = {}) {
  const { provider, seen } = echo(opts);
  let t = 0;
  const outcome = await runReview(parseDiff(raw), { provider, cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 4, runId: "r", clock: { now: () => (t += 1) } });
  return { ...outcome, seen, shown: blocks(seen.planner[0]), md: renderReportMarkdown(outcome.report) };
}

describe("coverage: one identity per hunk (I2)", () => {
  test("reviewableHunks gives one identity per hunk on a typechange and on git log -p output", async () => {
    for (const name of ["typechange.diff", "logp.diff"]) {
      const { shown, seen } = await run(fixture(name));
      expect({ name, labels: shown.map((b) => b.label) }).toEqual({ name, labels: ["app.ts#0", "auth.ts#0"] });
      expect({ name, reviewerCalls: seen.reviewer.length }).toEqual({ name, reviewerCalls: 2 });
    }
  });
});

describe("coverage: shown = given (I3)", () => {
  test("the reviewer of auth.ts#0 gets the hunk the planner showed under auth.ts#0, never a later section's", async () => {
    const { shown, seen } = await run(fixture("typechange.diff"));
    const auth = shown.filter((b) => b.label === "auth.ts#0");
    expect(auth).toHaveLength(1);
    const authReviewers = seen.reviewer.map(reviewerWindow).filter((w) => w.startsWith("File: auth.ts\n"));
    expect(authReviewers).toEqual([auth[0]!.window]);
    expect(seen.reviewer.some((u) => u.includes("eval(pw)"))).toBe(false);
    for (const w of seen.reviewer.map(reviewerWindow)) expect(shown.map((b) => b.window)).toContain(w);
  });

  test("the verifier window equals the planner block of its finding's identity", async () => {
    // A hunkless mode change on app.ts, then the content edit: the old lookup landed on the hunkless section.
    const { shown, seen } = await run(modeOnly + simple);
    expect(shown.map((b) => b.label)).toEqual(["app.ts#0"]);
    expect(seen.verifier).toHaveLength(1);
    expect(verifierWindow(seen.verifier[0]!)).toBe(shown[0]!.window);
  });

  test("a binary section with a hunk never reaches a reviewer and does not shadow the text section", async () => {
    const same = await run(binarySameAsText);
    expect(same.seen.planner.join("")).not.toContain("BINARY-HUNK");
    expect(same.seen.reviewer.some((u) => u.includes("BINARY-HUNK"))).toBe(false);
    const apart = await run(binaryThenText);
    expect(apart.shown.map((b) => b.label)).toEqual(["app.ts#0"]);
    expect(apart.seen.reviewer.map(reviewerWindow)).toEqual([apart.shown[0]!.window]);
  });
});

describe("coverage: the planner's known set is the enumeration", () => {
  test("a plan item naming a refused section's identity is refused as a plan item", async () => {
    const items = [
      { file: "(unknown)", hunkIndex: 0, concerns: ["security"], reason: "x" },
      { file: "app.ts", hunkIndex: 0, concerns: ["security"], reason: "x" },
    ];
    const { shown, report, seen } = await run(noPathThenText, { items });
    expect(shown.map((b) => b.label)).toEqual(["app.ts#0"]);
    expect(report.failedNodes.filter((n) => n.type === "plan-item").map((n) => n.file)).toEqual(["(unknown)"]);
    expect(report.failedNodes.some((n) => n.type === "reviewer")).toBe(false);
    expect(seen.reviewer).toHaveLength(1);
    expect(report.coverage).toEqual({ plannedTasks: 1, reviewedTasks: 1 });
  });

  test("a renamed file with a hunk is shown, reviewed and reported under its new path", async () => {
    const { shown, seen, report } = await run(renameWithHunk);
    expect(shown.map((b) => b.label)).toEqual(["new.ts#0"]);
    expect(seen.reviewer.map(reviewerWindow)).toEqual([shown[0]!.window]);
    expect(report.findings.map((f) => f.file)).toEqual(["new.ts"]);
    expect(report.runStatus).toBe("success");
  });
});

describe("coverage: unique tasks (I8)", () => {
  test("a repeated plan item or a repeated concern is reviewed once and counted once", async () => {
    for (const opts of [{ repeatItems: true }, { concerns: ["security", "security"] }]) {
      const { seen, report, md } = await run(simple, opts);
      expect(seen.reviewer).toHaveLength(1);
      expect(report.coverage).toEqual({ plannedTasks: 1, reviewedTasks: 1 });
      expect(md).toContain("Reviewed 1 of 1 planned tasks");
    }
  });
});
