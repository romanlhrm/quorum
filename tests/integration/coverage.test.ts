// The coverage seam: what the planner was shown is what got reviewed, or the report says it was not.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { z } from "zod";
import { reviewableHunks } from "../../src/domain/diff/hunk-lookup.ts";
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

const diffGaps = (r: { failedNodes: Array<{ nodeId: string; type: string; reason: string }> }): string[] =>
  r.failedNodes.filter((n) => n.type === "diff" && n.nodeId !== "diff").map((n) => n.reason);
const NO_HUNK = "no reviewable hunk in the diff; the planner was not called";

describe("coverage: whole or gap, and gaps reach the report (I4, I6)", () => {
  test("every parsed hunk is shown or listed (shown + gaps = parsed)", async () => {
    const inputs: Record<string, string> = {
      typechange: fixture("typechange.diff"),
      logp: fixture("logp.diff"),
      "binary and text on one path": binarySameAsText,
      "binary then text": binaryThenText,
      "no path then text": noPathThenText,
      "mode change then edit": modeOnly + simple,
      rename: renameWithHunk,
      deletion: L("diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "--- a/gone.ts", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-const a = 1;", "-const b = 2;"),
      blank: fixture("blank.diff"),
      "-U0": L("diff --git a/z.ts b/z.ts", "--- a/z.ts", "+++ b/z.ts", "@@ -3 +3 @@", "-old", "+new", "@@ -10,0 +11,2 @@", "+x", "+y"),
      "no newline": L("diff --git a/n.ts b/n.ts", "--- a/n.ts", "+++ b/n.ts", "@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file"),
    };
    for (const [name, raw] of Object.entries(inputs)) {
      const parsed = parseDiff(raw).files.reduce((n, f) => n + f.hunks.length, 0);
      const { shown, report } = await run(raw);
      expect({ name, shownPlusGaps: shown.length + diffGaps(report).length }).toEqual({ name, shownPlusGaps: parsed });
    }
  });

  test("a diff gap makes a run partial when something else was reviewed", async () => {
    const tc = await run(fixture("typechange.diff"));
    expect(tc.report.runStatus).toBe("partial");
    expect(tc.report.coverage).toEqual({ plannedTasks: 2, reviewedTasks: 2 });
    expect(diffGaps(tc.report)).toEqual(["repeats path auth.ts of an earlier section (section 3, hunk 0): not reviewed"]);
    expect(tc.md).toContain("## Coverage gaps (1)");
    const gapLines = tc.md.split("\n").filter((l) => l.startsWith("- diff on auth.ts ") && l.endsWith(" repeats path auth.ts of an earlier section (section 3, hunk 0): not reviewed"));
    expect(gapLines).toHaveLength(1);
    const lp = await run(fixture("logp.diff"));
    expect(lp.report.runStatus).toBe("partial");
    expect(diffGaps(lp.report)).toEqual([
      "repeats path app.ts of an earlier section (section 3, hunk 0): not reviewed",
      "repeats path auth.ts of an earlier section (section 4, hunk 0): not reviewed",
      "repeats path auth.ts of an earlier section (section 5, hunk 0): not reviewed",
    ]);
    const np = await run(noPathThenText);
    expect(np.report.runStatus).toBe("partial");
    expect(diffGaps(np.report)).toEqual(["no path (both sides /dev/null) (section 1, hunk 0): not reviewed"]);
  });
});

describe("coverage: the planner's trace and the refused plan items (C1-M2, C1-M3)", () => {
  test("on a typechange the planner trace record counts the 2 hunks the planner was shown, not the 3 parsed", async () => {
    const { report, trace, shown } = await run(fixture("typechange.diff"));
    expect(report.diffSummary.hunks).toBe(3);
    expect(shown).toHaveLength(2);
    expect(trace.filter((r) => r.type === "planner").map((r) => r.inputSummary)).toEqual(["2 hunk(s)"]);
  });

  test("a plan item refused twice is listed once in Coverage gaps, and another hunk of that file still has its own line", async () => {
    const unknown = { file: "d.ts", hunkIndex: 7, concerns: ["security"], reason: "x" };
    const items = [unknown, { file: "app.ts", hunkIndex: 0, concerns: ["security"], reason: "x" }, unknown, { ...unknown, hunkIndex: 8 }];
    const { report, md } = await run(simple, { items });
    expect(report.failedNodes.filter((n) => n.type === "plan-item").map((n) => n.nodeId)).toEqual(["plan:d.ts#7", "plan:d.ts#8"]);
    expect(md).toContain("## Coverage gaps (2)");
    expect(md.split("\n").filter((l) => l.startsWith("- plan-item on d.ts · plan item refused: no hunk 7 in d.ts"))).toHaveLength(1);
  });
});

describe("coverage: nothing reviewed is failed (I7)", () => {
  test("a hunkless diff through runReview is failed, makes no planner call and does not say the planner selected nothing", async () => {
    const { report, trace, seen, md } = await run(L("diff --git a/a.ts b/b.ts", "similarity index 100%", "rename from a.ts", "rename to b.ts"));
    expect(report.runStatus).toBe("failed");
    expect(report.coverage).toEqual({ plannedTasks: 0, reviewedTasks: 0 });
    expect(seen).toEqual({ planner: [], reviewer: [], verifier: [] });
    expect(trace.some((r) => r.type === "planner")).toBe(false);
    expect(report.failedNodes).toEqual([{ nodeId: "diff", type: "diff", concern: null, file: null, reason: NO_HUNK }]);
    expect(md).toContain("Reason: nothing was reviewed (see Coverage gaps)");
    expect(md).not.toContain("selected nothing");
  });

  test("a diff whose only hunk is refused is failed, makes no planner call and lists that hunk", async () => {
    const onlyBinary = L("diff --git a/x.bin b/x.bin", "Binary files a/x.bin and b/x.bin differ", "@@ -1 +1 @@", "-old", "+BINARY-HUNK");
    const { report, trace, seen, md } = await run(onlyBinary);
    expect(report.runStatus).toBe("failed");
    expect(seen.planner).toEqual([]);
    expect(trace.some((r) => r.type === "planner")).toBe(false);
    expect(report.failedNodes.map((n) => n.reason)).toEqual(["binary section (section 1, hunk 0): not reviewed", NO_HUNK]);
    expect(md).toContain("Reason: nothing was reviewed (see Coverage gaps)");
  });

  test("the planner declining every shown hunk while a diff gap exists is failed, and the reason points at the gaps", async () => {
    const { report, seen, md } = await run(binaryThenText, { select: () => false });
    expect(seen.planner).toHaveLength(1);
    expect(report.runStatus).toBe("failed");
    expect(diffGaps(report)).toEqual(["binary section (section 1, hunk 0): not reviewed"]);
    expect(md).toContain("Reason: nothing was reviewed (see Coverage gaps)");
    expect(md).not.toContain("selected nothing");
  });
});

describe("coverage: final at return (I9)", () => {
  test("the report runReview resolves with does not change afterwards", async () => {
    const { report } = await run(simple, {
      concerns: ["security", "security"],
      delay: (role, n) => (role === "reviewer" ? (n === 0 ? 40 : 1) : 0),
      fail: (role, n) => (role === "reviewer" && n === 0 ? new Error("slow reviewer failed") : null),
    });
    const atReturn = JSON.stringify(report);
    expect(report.runStatus).toBe("failed");
    expect(report.coverage).toEqual({ plannedTasks: 1, reviewedTasks: 0 });
    await new Promise((r) => setTimeout(r, 80));
    expect(JSON.stringify(report)).toBe(atReturn);
  });
});

describe("coverage: the deferred half of I5", () => {
  test("deferred to the recording plan: a hunk cut short of or running past its header counts is still reviewed as parsed", async () => {
    const t = (path: string, ...body: string[]) => L(`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...body);
    const inputs: Record<string, string> = {
      "truncated mid-hunk": t("t.ts", "@@ -1,50 +1,50 @@", " a", "-b", "+B"),
      "body past header counts": t("o.ts", "@@ -1,2 +1,2 @@", " a", "-b", "+B", "+extra()"),
      "format-patch trailer after the last hunk": simple + L("-- ", "2.43.0"),
    };
    for (const [name, raw] of Object.entries(inputs)) {
      expect({ name, matchesHeader: parseDiff(raw).files[0]!.hunks[0]!.matchesHeader }).toEqual({ name, matchesHeader: false });
      const { shown, seen, report } = await run(raw);
      expect({ name, shown: shown.length, reviewers: seen.reviewer.length, gaps: diffGaps(report), status: report.runStatus }).toEqual({ name, shown: 1, reviewers: 1, gaps: [], status: "success" });
    }
  });

  test("deferred to the recording plan: exactly three committed diffs have a header that disagrees with their body (README Limitations)", () => {
    const files = ["examples/demo.diff", "eval/dataset/coerced-id-sql.diff", "eval/dataset/const-table-sql.diff", "eval/dataset/n-plus-one.diff", "eval/dataset/null-deref.diff", "eval/dataset/sql-injection.diff"];
    const wrong = files.filter((f) => parseDiff(readFileSync(f, "utf8")).files.some((x) => x.hunks.some((h) => !h.matchesHeader)));
    expect(wrong).toEqual(["examples/demo.diff", "eval/dataset/coerced-id-sql.diff", "eval/dataset/const-table-sql.diff"]);
  });

  test("deferred to the recording plan (C1-I-N1): lines after the header's counts are used up, behind a blank line, are dropped with no trace", async () => {
    const raw = L("diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -1,3 +1,3 @@", " a", "-b", "+B", " c", "", "-d", "+eval(c)");
    // The counts are used up after " c", so the header refusal would not catch this hunk: matchesHeader is true.
    const hunk = parseDiff(raw).files[0]!.hunks[0]!;
    expect(hunk.matchesHeader).toBe(true);
    expect(hunk.lines.map((l) => l.content)).toEqual(["a", "b", "B", "c"]);
    const { seen, report } = await run(raw);
    expect(seen.reviewer).toHaveLength(1);
    expect(seen.reviewer.some((u) => u.includes("eval(c)"))).toBe(false);
    expect({ gaps: diffGaps(report), status: report.runStatus }).toEqual({ gaps: ["2 line(s) outside every hunk were not read, first at input line 10: not reviewed"], status: "partial" });
  });
});

describe("coverage: a binary section that comes first on a path (README, Limitations)", () => {
  test("neither it nor the text section on the same path is reviewed, and both hunks are listed", () => {
    const { shown, gaps } = reviewableHunks(parseDiff(binarySameAsText));
    expect(shown).toEqual([]);
    expect(gaps.map((g) => g.reason)).toEqual(["binary section (section 1, hunk 0): not reviewed", "repeats path x.ts of an earlier section (section 2, hunk 0): not reviewed"]);
  });
});

describe("coverage: text the parser could not read (design review 2)", () => {
  const sec = (f: string): string => L(`diff --git a/${f} b/${f}`, `--- a/${f}`, `+++ b/${f}`, "@@ -1,1 +1,1 @@", "-a", `+eval(${f.slice(0, -3)})`);
  const git = (name: string): string => fixture(`git/${name}.diff`);
  const outside = (n: number, line: number): string => `${n} line(s) outside every hunk were not read, first at input line ${line}: not reviewed`;
  const unread = (n: number, line: number, section: number, hunk: number): string => `${n} line(s) not in the form git prints, first at input line ${line} (section ${section}, hunk ${hunk}): not reviewed`;
  const indent = (raw: string, by: string): string => raw.split("\n").map((l) => (l ? `${by}${l}` : l)).join("\n");
  const ESC = "\u001b";
  const unifiedSvn = L("Index: s.ts", "===================================================================", "--- s.ts\t(revision 1)", "+++ s.ts\t(working copy)", "@@ -1,2 +1,2 @@", " a", "-b", "+eval(s)");
  const hgPlain = L("diff -r 1a2b3c4d5e6f h.ts", "--- a/h.ts\tThu Jan 01 00:00:00 1970 +0000", "+++ b/h.ts\tThu Jan 01 00:00:00 1970 +0000", "@@ -1,2 +1,2 @@", " a", "-b", "+eval(h)");
  const crSection = (f: string): string => `${[`diff --git a/${f} b/${f}`, `--- a/${f}`, `+++ b/${f}`, "@@ -1,1 +1,1 @@", "-a", `+eval(${f.slice(0, -3)})`].join("\r")}\r`;
  const loneCr = (n: number, line: number): string => `${n} line(s) start a section whose lines end in a lone carriage return, which is not read as a line end, first at input line ${line}: not reviewed`;
  const binaryFile = (section: number): string => `binary file (section ${section}): not reviewed`;
  const cr = (...xs: string[]): string => `${xs.join("\r")}\r`;
  const logMessage = (line: string): string => L("commit 2222222222222222222222222222222222222222", "Author: A <a@b>", "Date:   Thu Jan 1 00:00:00 1970 +0000", "", line, "");
  const MIXED_SHOWN = ["README.md#0", "added.ts#0", "app.ts#0", "app.ts#1", "app.ts#2", "\"b/caf\\303\\251.ts\"#0", "crlf.ts#0", "deep.ts#0", "gone.ts#0", "my file.ts#0", "new.ts#0", "nonl.ts#0"];

  // Each row: the input, the status, the diff gaps, and the hunks the planner was shown.
  const rows: Array<[string, string, "success" | "partial" | "failed", string[], string[]]> = [
    ["a byte order mark before the first diff --git line is not part of the diff", "\uFEFF" + sec("one.ts") + sec("two.ts"), "success", [], ["one.ts#0", "two.ts#0"]],
    ["a byte order mark before real git diff output: every hunk is reviewed", "\uFEFF" + git("git-diff"), "partial", [binaryFile(5)], ["a.ts#0", "a.ts#1", "\"b/caf\\303\\251.ts\"#0", "sp ace.ts#0"]],
    ["plain diff -u output before a git section is listed by its @@ line", git("diff-u") + sec("two.ts"), "partial", [outside(5, 1)], ["two.ts#0"]],
    ["diff -ru output before a git section is listed by its @@ line", git("diff-ru") + sec("two.ts"), "partial", [outside(7, 1)], ["two.ts#0"]],
    ["diff -ru output after a git section refuses that section, so its hunk is not reviewed as one.ts", sec("one.ts") + git("diff-ru"), "failed", [unread(4, 7, 1, 0), unread(4, 7, 1, 1)], []],
    ["svn diff output after a git section refuses that section", sec("one.ts") + unifiedSvn, "failed", [unread(4, 7, 1, 0), unread(4, 7, 1, 1)], []],
    ["hg diff output (no --git) after a git section refuses that section", sec("one.ts") + hgPlain, "failed", [unread(3, 7, 1, 0), unread(3, 7, 1, 1)], []],
    ["a context diff (diff -c) after a git section is listed by its hunk line", sec("one.ts") + git("diff-c"), "partial", [outside(7, 7)], ["one.ts#0"]],
    ["a space before diff --git", " " + sec("one.ts") + sec("two.ts"), "partial", [outside(5, 2)], ["two.ts#0"]],
    ["a tab before diff --git", "\t" + sec("one.ts") + sec("two.ts"), "partial", [outside(5, 2)], ["two.ts#0"]],
    ["a > quoted diff after a git section", sec("zero.ts") + indent(sec("one.ts"), "> "), "partial", [outside(6, 7)], ["zero.ts#0"]],
    ["a coloured diff (git diff --color to a file)", git("git-diff-color"), "failed", [outside(37, 1)], []],
    ["a coloured section after a plain one", sec("one.ts") + `${ESC}[1mdiff --git a/two.ts b/two.ts${ESC}[m\n${ESC}[36m@@ -1 +1 @@${ESC}[m\n${ESC}[31m-a${ESC}[m\n${ESC}[32m+eval(two)${ESC}[m\n`, "partial", [outside(4, 7)], ["one.ts#0"]],
    ["a combined-diff hunk (@@@) inside a diff --git section", L("diff --git a/m.ts b/m.ts", "--- a/m.ts", "+++ b/m.ts", "@@@ -1,1 -1,1 +1,1 @@@", "- a", " -b", "++eval(m)") + sec("two.ts"), "partial", [outside(3, 4)], ["two.ts#0"]],
    ["a diff --cc section (git show of a merge commit)", git("git-show-merge"), "failed", [outside(7, 8)], []],
    ["a diff --cc section before a git section", git("git-show-merge") + sec("two.ts"), "partial", [outside(7, 8)], ["two.ts#0"]],
    ["a diff --cc section after a git section", sec("one.ts") + git("git-show-merge"), "partial", [outside(7, 14)], ["one.ts#0"]],
    ["git diff during a merge conflict, after a git section, is listed by its @@@ line", sec("one.ts") + git("conflict-git-diff"), "partial", [outside(9, 7)], ["one.ts#0"]],
    ["a first hunk header with no space before its closing @@", L("diff --git a/w.ts b/w.ts", "--- a/w.ts", "+++ b/w.ts", "@@ -1,2 +1,2@@", " a", "-b", "+eval(w)") + sec("two.ts"), "partial", [outside(3, 4)], ["two.ts#0"]],
    ["a second hunk header with no space before its closing @@", L("diff --git a/w.ts b/w.ts", "--- a/w.ts", "+++ b/w.ts", "@@ -1 +1 @@", "-a", "+b", "@@ -9,2 +9,2@@", " a", "-b", "+eval(w)"), "partial", [outside(3, 7)], ["w.ts#0"]],
    ["a tab-indented line mid-body refuses the section (it was the deferred pin's row)", L("diff --git a/t.ts b/t.ts", "--- a/t.ts", "+++ b/t.ts", "@@ -1,3 +1,3 @@", " a", "\tb", "-c", "+eval(c)"), "failed", [outside(2, 7), unread(2, 4, 1, 0)], []],
    ["a word diff line in an add-only hunk refuses the section", L("diff --git a/n.ts b/n.ts", "--- /dev/null", "+++ b/n.ts", "@@ -0,0 +1,2 @@", "{+eval(n)+}", "+b") + sec("two.ts"), "partial", [outside(1, 6), unread(2, 4, 1, 0)], ["two.ts#0"]],
    ["a blank line between two hunks of a section is not an unread line", L("diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1 +1 @@", "-a", "+b", "", "@@ -5 +5 @@", "-c", "+eval(b)"), "success", [], ["b.ts#0", "b.ts#1"]],
    ["git diff --word-diff: no hunk is reviewed as an empty or partial body", git("git-diff-word"), "failed", [outside(7, 14), unread(9, 5, 1, 0), unread(9, 5, 1, 1), unread(2, 25, 2, 0), binaryFile(5), unread(2, 45, 7, 0)], []],
    // Round B8, open item 3: a section whose lines end in a lone CR sits whole inside its diff --git line.
    ["a section whose lines end in a lone carriage return, after an LF section, is listed by its diff --git line", sec("one.ts") + crSection("two.ts"), "partial", [loneCr(1, 7)], ["one.ts#0"]],
    ["a file whose lines all end in a lone carriage return is listed by its first line", crSection("one.ts"), "failed", [loneCr(1, 1)], []],
    ["a lone-CR section after an LF section that ends in CRLF is listed too", sec("one.ts").replaceAll("\n", "\r\n") + crSection("two.ts"), "partial", [loneCr(1, 7)], ["one.ts#0"]],
    ["a hunk-header-shaped line outside every hunk and a lone-CR section are two gaps", git("diff-u") + sec("one.ts") + crSection("two.ts"), "partial", [outside(5, 1), loneCr(1, 14)], ["one.ts#0"]],
    // Round B9: outside every hunk, a line that holds a lone CR is cut at each one; a piece that starts with diff --git or looks like a hunk header lists the line.
    ["lone-CR text after an LF section that starts with a commit header is listed by its line", sec("one.ts") + `commit 2\r${crSection("two.ts")}`, "partial", [outside(1, 7)], ["one.ts#0"]],
    ["a whole git log -p file whose lines end in a lone carriage return (one input line) is listed by line 1", cr("commit 1", "Author: A <a@b>", "", "    msg", "") + crSection("one.ts"), "failed", [outside(1, 1)], []],
    ["lone-CR text whose only matching piece is a diff --git line (a binary section) is listed by its line", sec("one.ts") + cr("commit 2", "diff --git a/i.png b/i.png", "Binary files a/i.png and b/i.png differ"), "partial", [outside(1, 7)], ["one.ts#0"]],
    ["lone-CR diff -u text, whose only matching piece is its hunk header, before a git section is listed by its line", `${cr("--- a/two.ts", "+++ b/two.ts", "@@ -1 +1 @@", "-a", "+eval(two)")}\n${sec("one.ts")}`, "partial", [outside(1, 1)], ["one.ts#0"]],
    ["lone-CR text after a rename-only LF section is listed by its line", L("diff --git a/o.ts b/n.ts", "similarity index 100%", "rename from o.ts", "rename to n.ts") + `commit 2\r${crSection("two.ts")}`, "failed", [outside(1, 5)], []],
    ["lone-CR text that starts with a git header line after an LF diff --git line is listed by its line", sec("one.ts") + "diff --git a/x.ts b/x.ts\n" + cr("index 1111111..2222222 100644", "--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+eval(x)"), "partial", [outside(1, 8)], ["one.ts#0"]],
    ["lone-CR text that starts with a --- line, after an LF diff --git line, is listed by its line (C9-M-3)", sec("one.ts") + "diff --git a/x.ts b/x.ts\n" + cr("--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+eval(x)"), "partial", [outside(1, 8)], ["one.ts#0"]],
    ["a git header line that holds a lone CR before an LF hunk refuses its section", L("diff --git a/x.ts b/x.ts", "index 1111111..2222222 100644\rcommit 2", "--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+eval(x)") + sec("two.ts"), "partial", [unread(1, 2, 1, 0)], ["two.ts#0"]],
    // Round B8, open item 5: every binary section is one gap, so a code file that .gitattributes marks binary is named.
    ["a Binary files section with no hunk, after a reviewed section, is one gap", sec("one.ts") + L("diff --git a/img.png b/img.png", "index 1111111..2222222 100644", "Binary files a/img.png and b/img.png differ"), "partial", [binaryFile(2)], ["one.ts#0"]],
    ["a GIT binary patch section with no hunk, after a reviewed section, is one gap", sec("one.ts") + L("diff --git a/img.png b/img.png", "new file mode 100644", "index 0000000..b61062a", "GIT binary patch", "literal 19", "acmeAS@N?(olHy`uVBq!ia0y~$Vg>*sQUc@v", "", "literal 0", "HcmV?d00001", ""), "partial", [binaryFile(2)], ["one.ts#0"]],
    ["a binary-only diff lists its section, and nothing is reviewed", L("diff --git a/app.ts b/app.ts", "index 1111111..2222222 100644", "Binary files a/app.ts and b/app.ts differ"), "failed", [binaryFile(1)], []],
    ["git diff --binary: the GIT binary patch section is listed", git("git-diff-binary"), "partial", [binaryFile(5)], ["a.ts#0", "a.ts#1", "\"b/caf\\303\\251.ts\"#0", "sp ace.ts#0"]],
    // Round B10, C-1: git never prints a text hunk with no + and no - line, so a parsed hunk with none refuses its section.
    ["git diff --word-diff on an indented hunk: its changed line is not reviewed as context", git("git-diff-word-deep"), "failed", [unread(1, 5, 1, 0)], []],
    ["git diff --word-diff-regex=. on an indented hunk: its changed line is not reviewed as context", git("git-diff-word-regex"), "failed", [unread(1, 5, 1, 0)], []],
    ["a hunk cut before its final -/+ pair holds no changed line and refuses its section (was a deferred pin's row)", L("diff --git a/c.ts b/c.ts", "--- a/c.ts", "+++ b/c.ts", "@@ -1,3 +1,3 @@", " a", " b"), "failed", [unread(1, 4, 1, 0)], []],
    ["a context-only hunk after a changed one refuses the whole section", L("diff --git a/k.ts b/k.ts", "--- a/k.ts", "+++ b/k.ts", "@@ -1 +1 @@", "-a", "+eval(k)", "@@ -9,2 +9,2 @@", " x", " y") + sec("two.ts"), "partial", [unread(1, 7, 1, 0), unread(1, 7, 1, 1)], ["two.ts#0"]],
    // Round B10, I-1: outside every hunk, a line that holds U+0000 is text that is not UTF-8, and joins the outside gap.
    ["real git diff output with UTF-16LE text appended (a PowerShell 5 >> redirect) lists the appended text by its first line", git("git-diff-then-utf16le-append"), "partial", [outside(20, 139)], MIXED_SHOWN],
    ["a git section followed by UTF-16BE text lists that text by its first line", sec("one.ts") + Buffer.from(sec("two.ts"), "utf16le").swap16().toString("utf8"), "partial", [outside(6, 7)], ["one.ts#0"]],
    // Round B10, I-3: the binary marker is only what git prints, so a message line that starts with "Binary files" is not one.
    ["git log -p --format=%B whose message line starts with Binary files, after a mode-only section, lists no binary file", git("git-log-p-message-binary-files"), "partial", [outside(4, 1)], ["nonl.ts#0", "app.ts#0"]],
    // Round B10, I-2 (named, not silent): a message line that is a column-0 hunk header, after another commit's last hunk, is read as a hunk of that file, and that whole section is listed.
    ["git log -p --format=%B whose older commit's message holds a column-0 hunk header: the newer commit's section is listed", git("git-log-p-message-hunk-header"), "partial", [outside(1, 1), unread(3, 11, 1, 0), unread(3, 11, 1, 1)], ["my file.ts#0"]],
    ["git format-patch --stdout whose second patch body holds a column-0 hunk header: the first patch's section is listed", git("format-patch-series-message-hunk-header"), "partial", [unread(7, 24, 1, 0), unread(7, 24, 1, 1)], ["my file.ts#0"]],
    // Round B10, M-3: the | quoting prefix of a hunk header.
    ["a | quoted diff after a git section", sec("zero.ts") + indent(sec("one.ts"), "| "), "partial", [outside(6, 7)], ["zero.ts#0"]],
    ["a NUL inside a UTF-8 hunk body is reviewed (M-7)", L("diff --git a/z.ts b/z.ts", "--- a/z.ts", "+++ b/z.ts", "@@ -1 +1 @@", "-a", "+const s = \"\u0000\";"), "success", [], ["z.ts#0"]],
    // Round B12, C-N2 + I-N3: a line regex reads U+2028, U+2029 (and, in the binary marker, a CR) as text.
    ["git -c core.quotePath=false diff: each binary section whose name holds U+2028 or U+2029 is listed (C-N2)", git("git-diff-quotepath-false-binary"), "partial", [binaryFile(1), binaryFile(2), binaryFile(3), binaryFile(4)], ["other.ts#0"]],
    ["git diff of a file whose function line holds U+2028: git's hunk header is read and its hunk reviewed (I-N3)", git("git-diff-u2028-in-function-line"), "success", [], ["e2.js#0"]],
    // Round B12, M-N1: the binary marker's left anchor.
    ["a message line that ends in differ, after a hunkless section, lists no binary file (M-N1)", L("diff --git a/o.ts b/n.ts", "similarity index 100%", "rename from o.ts", "rename to n.ts", "", "commit 2222222222222222222222222222222222222222", "Author: A <a@b>", "Date:   Thu Jan 1 00:00:00 1970 +0000", "", "    The old and new names differ", "") + sec("two.ts"), "success", [], ["two.ts#0"]],
    // Round B12, C-N1: outside every hunk, a line that is not text git prints there by default joins the outside gap.
    ["git diff --submodule=log: the Submodule line after a section is listed, so the run is never success (C-N1)", git("git-diff-submodule-log"), "partial", [outside(1, 8)], ["other.ts#0"]],
    ["git diff --submodule=log of a submodule bump alone: the Submodule line is listed (C-N1)", git("git-diff-submodule-log-alone"), "failed", [outside(1, 1)], []],
    ["git -c diff.submodule=log diff: the Submodule line is listed (C-N1)", git("git-diff-config-submodule-log"), "partial", [outside(1, 8)], ["other.ts#0"]],
    ["git diff --submodule=diff: the Submodule line is listed and both hunks are still shown (an accepted cost)", git("git-diff-submodule-diff"), "partial", [outside(1, 8)], ["other.ts#0", "sub/s.ts#0"]],
    // Round B12: the earlier tests stay in front of the strict list, for lines the list alone would place.
    ["a git log -p message line that is an indented hunk header is listed", logMessage("    @@ -1 +1 @@") + sec("one.ts"), "partial", [outside(1, 5)], ["one.ts#0"]],
    ["a git log -p message line that is an indented context-diff hunk line is listed", logMessage("    *** 1,2 ****") + sec("one.ts"), "partial", [outside(1, 5)], ["one.ts#0"]],
    ["a git log -p message line that is an indented | quoted hunk header is listed", logMessage("    | @@ -1 +1 @@") + sec("one.ts"), "partial", [outside(1, 5)], ["one.ts#0"]],
    ["UTF-16LE text of an indented message line, after a blank line that ends a section, is listed by its first line", sec("one.ts") + L("") + Buffer.from("    msg\n", "utf16le").toString("utf8"), "partial", [outside(2, 8)], ["one.ts#0"]],
    ["lone-CR text that starts with a full commit header, whose only matching piece is a diff --git line, is listed by its line", sec("one.ts") + cr("commit 2222222", "diff --git a/i.png b/i.png", "Binary files a/i.png and b/i.png differ"), "partial", [outside(1, 7)], ["one.ts#0"]],
    // Round B12, I-N5 (README Limitations): a column-0 hunk header that is a message's first line, after another commit's last hunk, is read as that file's next hunk with the message lines after it.
    ["git log -p --format=%B whose older commit's subject is a column-0 hunk header: the message lines after it are reviewed as a hunk of b.ts", git("git-log-p-message-hunk-header-first-line"), "partial", [outside(1, 1)], ["q.ts#0", "b.ts#0", "b.ts#1", "a.ts#0"]],
    // Round B12, I-N2 (README Limitations, outside the contract): with --output-indicator-new=' ' the added lines read as context.
    ["git diff --output-indicator-new=' ': the added lines are read as context and no gap is listed", git("git-diff-output-indicator-new-space"), "success", [], ["e0.js#0", "other.ts#0"]],
    // Round B13, B12-L2: a line shaped like the binary patch body is read as one only after GIT binary patch, and only until a line that is not of the body.
    ["a one-word message line after a rename-only section, with no GIT binary patch before it, is listed (B12-L2)", L("diff --git a/o.ts b/n.ts", "similarity index 100%", "rename from o.ts", "rename to n.ts", "Refactor") + sec("two.ts"), "partial", [outside(1, 5)], ["two.ts#0"]],
    ["a one-word message line after a line that ends a binary patch body is listed with it (B12-L2)", sec("one.ts") + L("diff --git a/img.png b/img.png", "index 1111111..2222222 100644", "GIT binary patch", "literal 19", "acmeAS@N?(olHy`uVBq!ia0y~$Vg>*sQUc@v", "", "a message line", "Refactor"), "partial", [outside(2, 13), binaryFile(2)], ["one.ts#0"]],
  ];
  for (const [name, raw, status, gaps, shownLabels] of rows) {
    test(name, async () => {
      const { report, shown } = await run(raw);
      expect({ status: report.runStatus, gaps: diffGaps(report), shown: shown.map((b) => b.label) }).toEqual({ status, gaps, shown: shownLabels });
    });
  }

  test("git diff of a file whose function line holds a lone CR: its hunk header is not read, and the input is listed from that line (I-N3, fail-closed)", async () => {
    const raw = git("git-diff-cr-in-function-line");
    const diff = parseDiff(raw);
    expect({ hunks: diff.files[0]!.hunks.length, first: diff.unplaced[0] }).toEqual({ hunks: 0, first: 5 });
    const { report, shown } = await run(raw);
    expect({ status: report.runStatus, shown: shown.length }).toEqual({ status: "failed", shown: 0 });
  });

  test("git diff --output-indicator-new=' ': e0.js's added lines are context lines of its parsed hunk (I-N2)", () => {
    const hunk = parseDiff(git("git-diff-output-indicator-new-space")).files[0]!.hunks[0]!;
    expect(hunk.lines.map((l) => `${l.kind}:${l.content}`)).toEqual(["context:function f() {", "del:  const a = 1;", "del:  return 1;", "context:  const a = 2;", "context:  return 2;", "context:}"]);
  });

  test("the two input-level gaps (hunk-header-shaped lines, lone-CR sections) have distinct node ids", async () => {
    const { report } = await run(git("diff-u") + sec("one.ts") + crSection("two.ts"));
    const ids = report.failedNodes.filter((n) => n.type === "diff").map((n) => n.nodeId);
    expect(ids).toEqual(["diff:0#0", "diff:0#1"]);
  });

  test("guard (round B9): real git log -p output with a CRLF commit message, or a lone CR inside a message line, is read as the LF output is", async () => {
    const lf = git("git-log-p");
    const message = (end: string): string => lf.split("\n").map((l) => (l.startsWith("    ") ? `${l}${end}` : l)).join("\n");
    const read = (raw: string) => {
      const diff = parseDiff(raw);
      const { shown, gaps } = reviewableHunks(diff);
      return { unplaced: diff.unplaced, loneCr: diff.loneCr, shown: shown.map((h) => `${h.file}#${h.hunkIndex}`), gaps: gaps.map((g) => g.reason) };
    };
    const want = read(lf);
    expect(want.unplaced).toEqual([]);
    for (const raw of [message("\r"), message("\rsecond half"), lf.replaceAll("\n", "\r\n")]) expect(read(raw)).toEqual(want);
  });

  test("git log -p --cc: the merge's combined hunk, read into no section, is listed by its line", async () => {
    const { report } = await run(git("git-log-p-cc"));
    expect(report.runStatus).toBe("partial");
    expect(diffGaps(report)[0]).toBe(outside(7, 36));
  });

  test("real git, format-patch and log outputs list no line the parser could not read", async () => {
    // Round B12: the outputs whose message text is not indented moved to their own test below this one.
    const names = ["git-show", "git-log-p", "git-diff-binary", "git-diff-stat-p", "git-diff-copy-break", "git-diff-no-prefix", "git-diff-U0", "git-diff-gitlink", "git-diff-mode-and-content", "git-diff-B-rewrite"];
    // Round B10, I-3: a binary gap is filtered only for an output that holds a binary file.
    const holdsBinary = new Set(["git-show", "git-log-p", "git-diff-binary", "git-diff-stat-p", "git-diff-no-prefix", "git-diff-U0"]);
    for (const name of names) {
      const diff = parseDiff(git(name));
      const { report } = await run(git(name));
      expect({ name, unplaced: diff.unplaced, sections: diff.files.filter((f) => f.unplaced.length > 0).length, gaps: diffGaps(report).filter((g) => !g.startsWith("repeats path ") && !(holdsBinary.has(name) && g.startsWith("binary file "))) }).toEqual({ name, unplaced: [], sections: 0, gaps: [] });
    }
  });

  test("real git format-patch and log --format=%B outputs whose message text is not indented: one outside gap, the same hunks shown (round B12, an accepted cost)", async () => {
    const want: Record<string, [string, string[]]> = {
      "git-log-p-format-B": [outside(10, 1), ["sub#0", "b.ts#0", "a.ts#0", "a.ts#1", "\"b/caf\\303\\251.ts\"#0", "sp ace.ts#0", "c.ts#0", "run.sh#0"]],
      "format-patch-series": [outside(3, 6), ["a.ts#0", "a.ts#1", "\"b/caf\\303\\251.ts\"#0", "sp ace.ts#0", "b.ts#0"]],
      "format-patch-cover": [outside(5, 6), ["a.ts#0", "a.ts#1", "\"b/caf\\303\\251.ts\"#0", "sp ace.ts#0", "b.ts#0"]],
      "git-log-p-message-binary-files": [outside(4, 1), ["nonl.ts#0", "app.ts#0"]],
    };
    for (const [name, [gap, shownLabels]] of Object.entries(want)) {
      const diff = parseDiff(git(name));
      const { report, shown } = await run(git(name));
      const outsideGaps = report.failedNodes.filter((n) => n.nodeId === "diff:0#0").map((n) => n.reason);
      expect({ name, status: report.runStatus, sections: diff.files.filter((f) => f.unplaced.length > 0).length, outsideGaps, shown: shown.map((b) => b.label) }).toEqual({ name, status: "partial", sections: 0, outsideGaps: [gap], shown: shownLabels });
    }
  });

  test("guard (round B12): default git diff, git show, git log -p, git stash show -p, git format-patch with no body and git diff --binary place every line outside hunks", async () => {
    for (const name of ["git-diff", "git-show", "git-log-p", "git-stash-show-p", "format-patch-no-body-binary", "git-diff-binary"]) {
      const diff = parseDiff(git(name));
      const { report } = await run(git(name));
      expect({ name, unplaced: diff.unplaced, sections: diff.files.filter((f) => f.unplaced.length > 0).length, gaps: diffGaps(report).filter((g) => !g.startsWith("repeats path ") && !g.startsWith("binary file ")) }).toEqual({ name, unplaced: [], sections: 0, gaps: [] });
    }
  });

  test("a binary section with no hunk is listed under its file and its own node id (M-4)", async () => {
    const { report, md } = await run(sec("one.ts") + L("diff --git a/img.png b/img.png", "index 1111111..2222222 100644", "Binary files a/img.png and b/img.png differ"));
    expect(report.failedNodes.filter((n) => n.type === "diff").map((n) => n.nodeId)).toEqual(["diff:2#0"]);
    expect(md.split("\n").filter((l) => l.startsWith("- diff"))).toEqual(["- diff on img.png · binary file (section 2): not reviewed"]);
  });

  test("guard (round B10, C-1): real git diff -w, -b --ignore-blank-lines, -W and -U0 outputs show every hunk, with no gap", async () => {
    const want: Record<string, number> = { "git-diff-ignore-all-space": 3, "git-diff-ignore-space-change-blank-lines": 2, "git-diff-function-context": 5, "git-diff-U0-whitespace": 7 };
    for (const [name, hunks] of Object.entries(want)) {
      const parsed = parseDiff(git(name)).files.reduce((n, f) => n + f.hunks.length, 0);
      const { report, shown } = await run(git(name));
      expect({ name, status: report.runStatus, gaps: diffGaps(report), parsed, shown: shown.length }).toEqual({ name, status: "success", gaps: [], parsed: hunks, shown: hunks });
    }
  });
});

describe("coverage: the version line of a format-patch signed by Apple's git build (sweep D1, K-1)", () => {
  // Real git format-patch --stdout output of a commit with no body; only its version line (line 20) was replaced by hand.
  const raw = fixture("git/format-patch-no-body-apple-version-line.diff");

  test("real git format-patch with no body, its version line replaced by hand with 2.39.3 (Apple Git-146): success, no outside line", async () => {
    const { report, shown } = await run(raw);
    expect({ unplaced: parseDiff(raw).unplaced, status: report.runStatus, gaps: diffGaps(report), shown: shown.map((b) => b.label) }).toEqual({ unplaced: [], status: "success", gaps: [], shown: ["a/x.ts#0"] });
  });

  test("the same output with near misses of that line: each stays outside every hunk; plain and Apple version lines do not", () => {
    const withLine = (v: string): number[] => parseDiff(raw.replace("\n2.39.3 (Apple Git-146)\n", `\n${v}\n`)).unplaced;
    const rows: Array<[string, number[]]> = [
      ["2.39.3 (Apple Git-146) extra", [20]],
      ["2.39.3 (Other Git-1)", [20]],
      ["(Apple Git-146)", [20]],
      ["2.46.0.windows.1", []],
      ["2.10.1 (Apple Git-99)", []],
    ];
    expect(rows.map(([v]) => [v, withLine(v)])).toEqual(rows);
  });
});
