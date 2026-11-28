import { describe, expect, test } from "bun:test";
import { aggregate } from "../../src/domain/agents/aggregate.ts";
import { groupSameIssue, renderReportMarkdown } from "../../src/render/report-markdown.ts";
import { renderTraceSummary } from "../../src/render/trace-summary.ts";
import type { RawFinding } from "../../src/domain/schemas/finding.ts";
import type { TraceRecord } from "../../src/domain/schemas/trace.ts";
import type { VerifierVerdict } from "../../src/domain/schemas/verdict.ts";

function finding(id: string, severity: RawFinding["severity"], line: number): RawFinding {
  return { id, concern: "security", file: "src/api.ts", lineStart: line, lineEnd: line, severity, title: `Issue ${id}`, rationale: "because", suggestedFix: "fix it", reviewerConfidence: 0.9, hunkIndex: 0 };
}
function verdict(id: string, outcome: VerifierVerdict["outcome"]): VerifierVerdict {
  return { findingId: id, outcome, verifierConfidence: 0.85, reasoning: "judged", unverified: false };
}

const report = aggregate({
  runId: "run-xyz",
  diffSummary: { files: 1, hunks: 2 },
  items: [
    { finding: finding("k1", "critical", 10), verdict: verdict("k1", "upheld") },
    { finding: finding("d1", "high", 80), verdict: verdict("d1", "refuted") },
  ],
  failedNodes: [{ nodeId: "r:perf", type: "reviewer", concern: "performance", file: "src/api.ts", reason: "timeout" }],
  cost: { inputTokens: 1200, outputTokens: 340, usd: 0.0123 },
  latencyMs: 4567,
  tiering: { planner: "claude-opus-4-8", reviewer: "claude-sonnet-4-6" },
  cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
  coverage: { plannedTasks: 3, reviewedTasks: 2 },
});

describe("renderReportMarkdown", () => {
  const md = renderReportMarkdown(report);

  test("headlines run id and partial status (a node failed)", () => {
    expect(md).toContain("run-xyz");
    expect(md.toLowerCase()).toContain("partial");
  });

  test("shows the kept finding with location, title and provenance", () => {
    expect(md).toContain("src/api.ts:10");
    expect(md).toContain("Issue k1");
    expect(md).toContain("verifier");
  });

  test("shows what the verifier dropped, for transparency", () => {
    expect(md).toContain("Issue d1");
    expect(md.toLowerCase()).toContain("refuted");
  });

  test("surfaces the coverage gap from the failed reviewer", () => {
    expect(md.toLowerCase()).toContain("performance");
    expect(md).toContain("timeout");
  });

  test("reports cost and latency", () => {
    expect(md).toContain("1200");
    expect(md).toContain("4567");
  });

  test("the header shows how many planned tasks were reviewed, and the gap heading carries a plain count", () => {
    expect(md).toContain("Reviewed 2 of 3 planned tasks");
    expect(md).toContain("## Coverage gaps (1)");
  });

  test("a single kept finding is counted as '1 kept', not as a group count (A2-M12 N22)", () => {
    expect(md).toContain("## Findings (1 kept)\n");
  });

  test("a drop line names the outcome, the confidence and the verifier's reasoning (A2-M12 N20, N24)", () => {
    expect(md).toContain("- src/api.ts:80 · security: “Issue d1”: refuted (0.85): judged\n");
  });
});

describe("renderReportMarkdown when nothing was reviewed", () => {
  const run = (failedNodes: Parameters<typeof aggregate>[0]["failedNodes"], plannedTasks: number) =>
    renderReportMarkdown(
      aggregate({
        runId: "run-none",
        diffSummary: { files: 1, hunks: 1 },
        items: [],
        failedNodes,
        cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
        latencyMs: 1,
        tiering: {},
        cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
        coverage: { plannedTasks, reviewedTasks: 0 },
      }),
    );

  test("a failed planner: says nothing was reviewed, gives the planner error, never claims findings were verified away", () => {
    const md = run([{ nodeId: "planner", type: "planner", concern: null, file: null, reason: "planner exploded" }], 0);
    expect(md).toContain("**Status:** failed");
    expect(md).toContain("Nothing was reviewed.");
    expect(md).toContain("planner exploded");
    expect(md).not.toContain("Reviewed 0 of 0 planned tasks");
    expect(md).not.toContain("No findings survived verification.");
    expect(md).not.toContain("The planner selected nothing for review.");
  });

  test("the Status line itself carries the failure reason when no task was planned, and the task count otherwise (T4-M7)", () => {
    const status = (md: string) => md.split("\n").find((l) => l.startsWith("**Status:**"));
    const planner = run([{ nodeId: "planner", type: "planner", concern: null, file: null, reason: "planner exploded" }], 0);
    expect(status(planner)).toBe("**Status:** failed · **Files:** 1 · **Hunks:** 1 · planner exploded");
    const reviewers = run([{ nodeId: "t:a#0:security", type: "reviewer", concern: "security", file: "a.ts", reason: "r1" }], 2);
    expect(status(reviewers)).toBe("**Status:** failed · **Files:** 1 · **Hunks:** 1 · Reviewed 0 of 2 planned tasks");
  });

  test("every reviewer failed: the reason counts the failed reviewers against the planned tasks", () => {
    const md = run(
      [
        { nodeId: "t:a#0:security", type: "reviewer", concern: "security", file: "a.ts", reason: "r1" },
        { nodeId: "t:a#0:correctness", type: "reviewer", concern: "correctness", file: "a.ts", reason: "r2" },
      ],
      2,
    );
    expect(md).toContain("Nothing was reviewed.");
    expect(md).toContain("no reviewer succeeded (2 of 2 failed)");
    expect(md).toContain("Reviewed 0 of 2 planned tasks");
    expect(md).toContain("## Coverage gaps (2)");
  });

  test("only refused plan items: the reason says every plan item was refused and the item is listed", () => {
    const md = run([{ nodeId: "plan:a.ts#9", type: "plan-item", concern: null, file: "a.ts", reason: "no hunk 9 in a.ts" }], 0);
    expect(md).toContain("Nothing was reviewed.");
    expect(md).toContain("every plan item was refused");
    expect(md).toContain("no hunk 9 in a.ts");
  });

  test("a success run with zero tasks says the planner selected nothing, not that findings were verified away", () => {
    const md = run([], 0);
    expect(md).toContain("**Status:** success");
    expect(md).toContain("The planner selected nothing for review.");
    expect(md).not.toContain("Nothing was reviewed.");
    expect(md).not.toContain("No findings survived verification.");
  });

  test("a success run that reviewed tasks and kept nothing still says no findings survived", () => {
    const md = renderReportMarkdown(
      aggregate({
        runId: "run-clean",
        diffSummary: { files: 1, hunks: 1 },
        items: [],
        failedNodes: [],
        cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
        latencyMs: 1,
        tiering: {},
        cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
        coverage: { plannedTasks: 2, reviewedTasks: 2 },
      }),
    );
    expect(md).toContain("No findings survived verification.");
    expect(md).not.toContain("The planner selected nothing for review.");
  });
});

describe("renderReportMarkdown names what dropped each finding", () => {
  const dropped = aggregate({
    runId: "run-drop",
    diffSummary: { files: 1, hunks: 1 },
    items: [
      { finding: { ...finding("a", "high", 10), title: "Refuted one" }, verdict: verdict("a", "refuted") },
      { finding: { ...finding("b", "high", 30), title: "Hesitant one" }, verdict: { ...verdict("b", "upheld"), verifierConfidence: 0.4 } },
      { finding: { ...finding("c", "medium", 50), title: "Lone one" }, verdict: verdict("c", "upheld") },
    ],
    failedNodes: [],
    cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
    latencyMs: 1,
    tiering: {},
    cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
    coverage: { plannedTasks: 1, reviewedTasks: 1 },
  });
  const md = renderReportMarkdown(dropped);
  const section = (heading: string) => {
    const start = md.indexOf(`## ${heading}`);
    if (start === -1) return "";
    const next = md.indexOf("\n## ", start + 1);
    return md.slice(start, next === -1 ? undefined : next);
  };

  test("each dropped finding is listed under the heading for its own reason and no other", () => {
    const refuted = section("Refuted by the verifier");
    const low = section("Upheld below the confidence threshold");
    const rule = section("Upheld, below the keep rule");
    expect(refuted).toContain("Refuted one");
    expect(refuted).not.toContain("Hesitant one");
    expect(refuted).not.toContain("Lone one");
    expect(low).toContain("Hesitant one");
    expect(low).not.toContain("Refuted one");
    expect(low).not.toContain("Lone one");
    expect(rule).toContain("Lone one");
    expect(rule).not.toContain("Refuted one");
    expect(rule).not.toContain("Hesitant one");
  });

  test("a section with no findings is not printed", () => {
    const only = renderReportMarkdown(
      aggregate({
        runId: "run-one",
        diffSummary: { files: 1, hunks: 1 },
        items: [{ finding: finding("a", "high", 10), verdict: verdict("a", "refuted") }],
        failedNodes: [],
        cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
        latencyMs: 1,
        tiering: {},
        cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
        coverage: { plannedTasks: 1, reviewedTasks: 1 },
      }),
    );
    expect(only).toContain("## Refuted by the verifier (1)");
    expect(only).not.toContain("Upheld below the confidence threshold");
    expect(only).not.toContain("Upheld, below the keep rule");
  });
});

describe("renderReportMarkdown flags an unverified finding", () => {
  const withVerdict = (unverified: boolean) =>
    renderReportMarkdown(
      aggregate({
        runId: "run-flag",
        diffSummary: { files: 1, hunks: 1 },
        items: [{ finding: finding("u", "critical", 10), verdict: { ...verdict("u", "upheld"), unverified } }],
        failedNodes: [],
        cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
        latencyMs: 1,
        tiering: {},
        cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
        coverage: { plannedTasks: 1, reviewedTasks: 1 },
      }),
    );

  test("the report marks an unverified finding", () => {
    expect(withVerdict(true)).toContain("unverified (verifier failed)");
  });

  test("a verified finding carries no unverified mark", () => {
    expect(withVerdict(false)).not.toContain("unverified (verifier failed)");
  });
});

describe("renderTraceSummary", () => {
  const trace: TraceRecord[] = [
    { runId: "r", nodeId: "planner", type: "planner", parentNodeIds: [], concern: null, target: null, model: "claude-opus-4-8", inputSummary: "2 hunks", outputSummary: "3 tasks", tokens: { input: 500, output: 80 }, latencyMs: 900, attempts: 1, status: "success", error: null, startedAt: 0, endedAt: 900, providerMode: "replay" },
    { runId: "r", nodeId: "v:f1", type: "verifier", parentNodeIds: ["t:a"], concern: "security", target: { file: "a.ts", hunkIndex: 0 }, model: "claude-opus-4-8", inputSummary: "Issue", outputSummary: "refuted", tokens: { input: 200, output: 30 }, latencyMs: 400, attempts: 1, status: "success", error: null, startedAt: 900, endedAt: 1300, providerMode: "replay" },
  ];

  test("renders one readable line per node with type, status and model", () => {
    const out = renderTraceSummary(trace);
    expect(out).toContain("planner");
    expect(out).toContain("verifier");
    expect(out).toContain("claude-opus-4-8");
    expect(out.split("\n").filter((l) => l.trim().length > 0).length).toBeGreaterThanOrEqual(2);
  });
});

describe("renderReportMarkdown groups the same issue seen by two concerns", () => {
  const sqli = (id: string, concern: RawFinding["concern"], title: string): RawFinding => ({
    ...finding(id, "critical", 11),
    concern,
    title,
  });
  const twoLens = aggregate({
    runId: "run-dup",
    diffSummary: { files: 1, hunks: 1 },
    items: [
      { finding: sqli("s1", "security", "SQL Injection via string concatenation"), verdict: verdict("s1", "upheld") },
      { finding: sqli("s2", "correctness", "SQL injection via string concatenation"), verdict: verdict("s2", "upheld") },
      { finding: { ...finding("n1", "high", 15), concern: "correctness", title: "Null dereference" }, verdict: verdict("n1", "upheld") },
    ],
    failedNodes: [],
    cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
    latencyMs: 1,
    tiering: {},
    cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
    coverage: { plannedTasks: 3, reviewedTasks: 3 },
  });
  const md = renderReportMarkdown(twoLens);

  test("pipeline still keeps both findings (each concern is a vote)", () => {
    expect(twoLens.findings.length).toBe(3);
  });

  test("report shows the SQL injection once, naming both concerns", () => {
    expect(md.match(/^### /gm)?.length).toBe(2);
    expect(md).toContain("security + correctness");
    expect(md).toContain("2 issues, from 3 kept findings");
  });
});

describe("report grouping: a finding joins a group only when it is the same issue as every member", () => {
  const at = (id: string, concern: RawFinding["concern"], lineStart: number, lineEnd: number, title: string): RawFinding => ({
    ...finding(id, "high", lineStart),
    concern,
    lineEnd,
    title,
    file: "a.ts",
  });
  const kept = (fs: RawFinding[], unverified: string[] = []) =>
    aggregate({
      runId: "run-group",
      diffSummary: { files: 1, hunks: 1 },
      items: fs.map((x) => ({
        finding: x,
        verdict: { ...verdict(x.id, "upheld"), verifierConfidence: unverified.includes(x.id) ? 0 : 0.95, unverified: unverified.includes(x.id) },
      })),
      failedNodes: [],
      cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
      latencyMs: 1,
      tiering: {},
      cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
      coverage: { plannedTasks: 3, reviewedTasks: 3 },
    });
  const A = at("A", "security", 10, 12, "SQL injection");
  const B = at("B", "correctness", 12, 14, "SQL injection");
  const C = at("C", "performance", 14, 16, "SQL injection");

  test("a chain A~B~C where A and C do not overlap is two issues, and C's location is printed (A2-M1)", () => {
    const md = renderReportMarkdown(kept([A, B, C]));
    expect(md).toContain("## Findings (2 issues, from 3 kept findings)");
    expect(md.match(/^### .*a\.ts:14–16/gm)).toHaveLength(1);
  });

  test("the middle finding first: A joins B, C overlaps B but not A, so C stands alone (A2-M1)", () => {
    const vf = (x: RawFinding) => ({ ...x, verdict: verdict(x.id, "upheld"), keptBy: ["verifier"], droppedBy: null, reviewerVotes: 3 });
    expect(groupSameIssue([B, A, C].map(vf)).map((g) => g.map((x) => x.id))).toEqual([["B", "A"], ["C"]]);
  });

  test("neither a prefix title nor a punctuation-only difference groups, and a case-only difference groups, through the shared rule (A2-I5, B5)", () => {
    const prefix = renderReportMarkdown(kept([at("p", "security", 5, 5, "SQL injection"), at("q", "correctness", 5, 5, "SQL injection via the id parameter")]));
    expect(prefix.match(/^### /gm)).toHaveLength(2);
    expect(prefix).not.toContain("security + correctness");
    const punct = renderReportMarkdown(kept([at("p", "security", 5, 5, "SQL-injection!"), at("q", "correctness", 5, 5, "sql injection")]));
    expect(punct.match(/^### /gm)).toHaveLength(2);
    expect(punct).not.toContain("security + correctness");
    const cased = renderReportMarkdown(kept([at("p", "security", 5, 5, "SQL-Injection"), at("q", "correctness", 5, 5, "sql-injection")]));
    expect(cased.match(/^### /gm)).toHaveLength(1);
    expect(cased).toContain("security + correctness");
  });

  test("two lenses on one line whose titles differ by one word are two issues (B5, class S)", () => {
    const md = renderReportMarkdown(kept([at("p", "security", 5, 5, "SQL injection"), at("q", "correctness", 5, 5, "SQL injection here")]));
    expect(md).toContain("## Findings (2 kept)");
    expect(md.match(/^### /gm)).toHaveLength(2);
  });

  test("two lenses on one line whose titles differ only in case are one issue (B5, class S)", () => {
    const md = renderReportMarkdown(kept([at("p", "security", 5, 5, "SQL Injection"), at("q", "correctness", 5, 5, "sql injection")]));
    expect(md).toContain("## Findings (1 issue, from 2 kept findings)");
    expect(md).toContain("security + correctness");
  });

  for (const order of ["unverified first", "unverified second"] as const) {
    test(`a group with an unverified member shows the mark with its count and no twin's verdict (A2-I4, ${order})`, () => {
      const U = at("U", "security", 11, 11, "SQL injection");
      const W = at("W", "correctness", 11, 11, "SQL injection");
      const md = renderReportMarkdown(kept(order === "unverified first" ? [U, W] : [W, U], ["U"]));
      expect(md).toContain("⚠️ 1 of 2 unverified (verifier failed)");
      expect(md).not.toContain("verifier upheld");
    });
  }

  test("kept findings with an empty title on one line render as separate groups (T7 re-review)", () => {
    const md = renderReportMarkdown(kept([at("e1", "security", 5, 5, ""), at("e2", "correctness", 5, 5, "")]));
    expect(md.match(/^### /gm)).toHaveLength(2);
    expect(md).toContain("## Findings (2 kept)");
  });

  test("one issue from two kept findings is '1 issue', not '1 issues' (A2-M6)", () => {
    const md = renderReportMarkdown(kept([at("p", "security", 5, 5, "SQL injection"), at("q", "correctness", 5, 5, "SQL injection")]));
    expect(md).toContain("## Findings (1 issue, from 2 kept findings)");
  });
});

describe("the program prints no em dash", () => {
  test("not in the report, its drop lines, its gap lines or the trace summary", () => {
    const md = renderReportMarkdown(report);
    const trace = renderTraceSummary([
      { runId: "r", nodeId: "aggregator", type: "aggregator", parentNodeIds: [], concern: null, target: null, model: null, inputSummary: "i", outputSummary: "o", tokens: null, latencyMs: 1, attempts: 1, status: "success", error: null, startedAt: 0, endedAt: 1, providerMode: "replay" },
    ]);
    expect(md).toContain("## Refuted by the verifier");
    expect(md).toContain("## Coverage gaps");
    expect(md).not.toContain("\u{2014}");
    expect(trace).not.toContain("\u{2014}");
  });
});

describe("a group's line shows its first finding's lines, kept-by reasons and votes, and the highest verifier confidence (D3-I1, D3-M4, D2-M7; README Limitations)", () => {
  // Two same-titled findings on overlapping lines from two concerns: one issue in the report, led by the first.
  const member = (id: string, concern: RawFinding["concern"], lineStart: number, lineEnd: number, confidence: number) => ({
    finding: { ...finding(id, "high", lineStart), concern, file: "a.ts", lineEnd, title: "Same" },
    verdict: { ...verdict(id, "upheld"), verifierConfidence: confidence },
  });
  const render = (items: ReturnType<typeof member>[]): string[] =>
    renderReportMarkdown(aggregate({ runId: "r", diffSummary: { files: 1, hunks: 1 }, items, failedNodes: [], cost: { inputTokens: 0, outputTokens: 0, usd: 0 }, latencyMs: 0, tiering: {}, cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, coverage: { plannedTasks: 2, reviewedTasks: 2 } }))
      .split("\n")
      .filter((l) => l.startsWith("### ") || l.startsWith("_Kept by "));

  test("the heading shows the first finding's lines, not the last member's", () => {
    expect(render([member("1", "security", 10, 12, 0.9), member("2", "correctness", 11, 14, 0.9)])[0]).toBe("### 🟠 high · a.ts:10–12 · security + correctness");
  });

  test("the confidence shown is the highest among the members, whichever finding leads", () => {
    const lowLeader = render([member("1", "security", 10, 12, 0.7), member("2", "correctness", 11, 14, 0.95)]);
    const highLeader = render([member("1", "security", 10, 12, 0.95), member("2", "correctness", 11, 14, 0.7)]);
    expect(lowLeader[1]).toBe("_Kept by verifier, votes>=2, high-severity · 2 vote(s) · verifier upheld (0.95) · reported by 2 reviewers, shown once_");
    expect(highLeader[1]).toBe(lowLeader[1]);
  });

  test("two findings of one concern print `reported by 2 reviewers`: the count is the group's findings, not its distinct concerns (C9-M-2)", () => {
    const line = render([member("1", "security", 10, 12, 0.9), member("2", "security", 11, 14, 0.9)]);
    expect(line[0]).toBe("### 🟠 high · a.ts:10–12 · security");
    expect(line[1]).toContain(" · 1 vote(s) · ");
    expect(line[1]).toEndWith(" · reported by 2 reviewers, shown once_");
  });
});
