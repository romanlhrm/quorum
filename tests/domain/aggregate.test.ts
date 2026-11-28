import { describe, expect, test } from "bun:test";
import { aggregate, countsAsVote, countVotes, dedupeWithinConcern } from "../../src/domain/agents/aggregate.ts";
import type { AggregateInput } from "../../src/domain/agents/aggregate.ts";
import type { Concern, Severity } from "../../src/domain/schemas/common.ts";
import type { RawFinding } from "../../src/domain/schemas/finding.ts";
import type { VerifierVerdict } from "../../src/domain/schemas/verdict.ts";
import { groupSameIssue } from "../../src/render/report-markdown.ts";

function f(id: string, concern: Concern, lineStart: number, lineEnd: number, severity: Severity = "medium"): RawFinding {
  return { id, concern, file: "a.ts", lineStart, lineEnd, severity, title: id, rationale: "r", suggestedFix: null, reviewerConfidence: 0.8, hunkIndex: 0 };
}
function v(findingId: string, outcome: VerifierVerdict["outcome"], confidence = 0.9, unverified = false): VerifierVerdict {
  return { findingId, outcome, verifierConfidence: confidence, reasoning: "x", unverified };
}

describe("dedupeWithinConcern", () => {
  test("collapses overlapping same-concern findings, keeping the highest severity", () => {
    const out = dedupeWithinConcern([f("a", "correctness", 10, 12, "low"), f("b", "correctness", 11, 13, "high")]);
    expect(out).toHaveLength(1);
    expect(out[0]!.severity).toBe("high");
  });
  test("keeps different concerns on the same lines separate", () => {
    const out = dedupeWithinConcern([f("a", "correctness", 10, 12), f("b", "security", 10, 12)]);
    expect(out).toHaveLength(2);
  });
  test("merges two same-concern overlapping findings with different titles", () => {
    const a = { ...f("a", "correctness", 10, 12, "low"), title: "Off by one", rationale: "ra", reviewerConfidence: 0.5 };
    const b = { ...f("b", "correctness", 12, 15, "high"), title: "Loop bound wrong", rationale: "rb", reviewerConfidence: 0.9, suggestedFix: "fix" };
    const out = dedupeWithinConcern([a, b]);
    expect(out).toEqual([
      { ...a, lineStart: 10, lineEnd: 15, severity: "high", rationale: "ra\nrb", reviewerConfidence: 0.9, suggestedFix: "fix" },
    ]);
  });
  test("dedupeWithinConcern keeps the survivor's hunkIndex", () => {
    // The later finding is the more severe one: the survivor is still the first-seen finding (T8-M3).
    const a = { ...f("a", "correctness", 10, 12, "medium"), hunkIndex: 2 };
    const b = { ...f("b", "correctness", 11, 13, "high"), hunkIndex: 5 };
    const out = dedupeWithinConcern([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe("a");
    expect(out[0]!.hunkIndex).toBe(2);
    expect(out[0]!.severity).toBe("high");
  });
  test("two equal rationales are kept once, and the first non-null fix wins (A2-M12 N5, N6)", () => {
    const a = { ...f("a", "correctness", 10, 12), rationale: "same", suggestedFix: "first" };
    const b = { ...f("b", "correctness", 11, 13), rationale: "same", suggestedFix: "second" };
    const [out] = dedupeWithinConcern([a, b]);
    expect(out!.rationale).toBe("same");
    expect(out!.suggestedFix).toBe("first");
  });
  test("keeps the first-seen order and does not merge same-concern findings in another file or on disjoint lines", () => {
    const other = { ...f("b", "correctness", 10, 12), file: "b.ts" };
    const out = dedupeWithinConcern([f("a", "correctness", 10, 12), other, f("c", "correctness", 13, 14), f("d", "correctness", 11, 11)]);
    expect(out.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });
});

describe("countVotes", () => {
  test("counts distinct concerns overlapping a finding, including its own", () => {
    const all = [f("a", "correctness", 10, 12), f("b", "security", 11, 13), f("c", "performance", 50, 50)];
    expect(countVotes(all[0]!, all)).toBe(2); // correctness + security overlap at ~11
    expect(countVotes(all[2]!, all)).toBe(1); // performance alone
  });
  test("a different title does not reduce the count; the same concern twice counts once; another file does not count", () => {
    const a = { ...f("a", "correctness", 10, 12), title: "one wording" };
    const b = { ...f("b", "security", 11, 13), title: "an unrelated wording" };
    const c = { ...f("c", "security", 12, 12), title: "third" };
    const d = { ...f("d", "performance", 10, 12), file: "b.ts" };
    expect(countVotes(a, [a, b, c, d])).toBe(2);
    expect(countVotes(d, [a, b, c, d])).toBe(1);
  });
});

describe("aggregate", () => {
  const base: Omit<AggregateInput, "items" | "failedNodes"> = {
    runId: "run1",
    diffSummary: { files: 1, hunks: 1 },
    cost: { inputTokens: 100, outputTokens: 20, usd: 0.01 },
    latencyMs: 1234,
    tiering: { planner: "claude-opus-4-8" },
    cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
    coverage: { plannedTasks: 3, reviewedTasks: 3 },
  };

  const items = [
    { finding: f("f1", "correctness", 10, 12), verdict: v("f1", "upheld") }, // corroborated by f2 -> kept
    { finding: f("f2", "security", 11, 13), verdict: v("f2", "upheld") }, // corroborated by f1 -> kept
    { finding: f("f3", "performance", 50, 50, "low"), verdict: v("f3", "upheld") }, // lone low -> dropped
    { finding: f("f4", "correctness", 80, 80, "high"), verdict: v("f4", "refuted") }, // refuted -> dropped
    { finding: f("f5", "maintainability", 90, 90, "critical"), verdict: v("f5", "upheld") }, // high sev -> kept
  ];

  test("keeps corroborated and high-severity verified findings, drops the rest", () => {
    const report = aggregate({ ...base, items, failedNodes: [] });
    expect(report.findings.map((x) => x.id).sort()).toEqual(["f1", "f2", "f5"]);
    expect(report.droppedFindings.map((x) => x.id).sort()).toEqual(["f3", "f4"]);
  });

  for (const order of ["security first", "correctness first"] as const) {
    test(`one injection reported by two lenses has 2 votes and is shown once (${order})`, () => {
      const sec = { ...f("s", "security", 10, 10, "high"), title: "SQL injection" };
      const cor = { ...f("c", "correctness", 10, 10, "high"), title: "SQL injection" };
      const pair = order === "security first" ? [sec, cor] : [cor, sec];
      const report = aggregate({ ...base, items: pair.map((finding) => ({ finding, verdict: v(finding.id, "upheld") })), failedNodes: [] });
      expect(report.findings).toHaveLength(2);
      expect(report.findings.map((x) => x.reviewerVotes)).toEqual([2, 2]);
      expect(groupSameIssue(report.findings)).toHaveLength(1);
    });
  }

  test("annotates kept findings with their vote count and keptBy", () => {
    const report = aggregate({ ...base, items, failedNodes: [] });
    const f1 = report.findings.find((x) => x.id === "f1")!;
    expect(f1.reviewerVotes).toBe(2);
    expect(f1.keptBy).toContain("verifier");
  });

  test("kept findings are ordered by severity, then file, then first line; dropped ones the same way (A2-M12 N7, N8, N9)", () => {
    const at = (id: string, file: string, line: number, severity: Severity) => ({ ...f(id, "correctness", line, line, severity), file });
    const order = (list: Array<{ id: string }>) => list.map((x) => x.id);
    const kept = [
      at("b30", "b.ts", 30, "critical"),
      at("a30", "a.ts", 30, "critical"),
      at("a5", "a.ts", 5, "critical"),
      at("b5", "b.ts", 5, "high"),
    ];
    const keptReport = aggregate({ ...base, items: kept.map((finding) => ({ finding, verdict: v(finding.id, "upheld") })), failedNodes: [] });
    expect(order(keptReport.findings)).toEqual(["a5", "a30", "b30", "b5"]);
    // Medium findings with one vote each are dropped by the keep rule, in the same order.
    const lone = [at("y2", "b.ts", 2, "medium"), at("x9", "a.ts", 9, "medium"), at("x1", "a.ts", 1, "medium"), at("z1", "a.ts", 1, "low")];
    const dropReport = aggregate({ ...base, items: lone.map((finding) => ({ finding, verdict: v(finding.id, "upheld") })), failedNodes: [] });
    expect(order(dropReport.droppedFindings)).toEqual(["x1", "x9", "y2", "z1"]);
  });

  test("run status is success with no failed nodes, partial otherwise", () => {
    expect(aggregate({ ...base, items, failedNodes: [] }).runStatus).toBe("success");
    const withFail = aggregate({
      ...base,
      items,
      failedNodes: [{ nodeId: "n", type: "reviewer", concern: "security", file: "a.ts", reason: "timeout" }],
    });
    expect(withFail.runStatus).toBe("partial");
  });

  describe("run status when nothing was reviewed", () => {
    const planner = { nodeId: "planner", type: "planner", concern: null, file: null, reason: "boom" } as const;
    const refusedItem = { nodeId: "plan:a.ts#9", type: "plan-item", concern: null, file: "a.ts", reason: "no hunk 9" } as const;
    const reviewer = { nodeId: "t:a.ts#0:security", type: "reviewer", concern: "security", file: "a.ts", reason: "x" } as const;

    test("failed when the planner failed", () => {
      const r = aggregate({ ...base, items: [], failedNodes: [planner], coverage: { plannedTasks: 0, reviewedTasks: 0 } });
      expect(r.runStatus).toBe("failed");
    });

    test("failed when tasks were planned and no reviewer returned", () => {
      const r = aggregate({ ...base, items: [], failedNodes: [reviewer], coverage: { plannedTasks: 1, reviewedTasks: 0 } });
      expect(r.runStatus).toBe("failed");
    });

    test("failed when the only plan items were refused", () => {
      const r = aggregate({ ...base, items: [], failedNodes: [refusedItem], coverage: { plannedTasks: 0, reviewedTasks: 0 } });
      expect(r.runStatus).toBe("failed");
    });

    test("success, not failed, when the planner selected nothing", () => {
      const r = aggregate({ ...base, items: [], failedNodes: [], coverage: { plannedTasks: 0, reviewedTasks: 0 } });
      expect(r.runStatus).toBe("success");
    });

    test("partial when one reviewer returned and another node failed; coverage is carried into the report", () => {
      const r = aggregate({ ...base, items, failedNodes: [reviewer], coverage: { plannedTasks: 2, reviewedTasks: 1 } });
      expect(r.runStatus).toBe("partial");
      expect(r.coverage).toEqual({ plannedTasks: 2, reviewedTasks: 1 });
    });

    test("why a run failed is one function, and the status rule reads it (T4-M3)", async () => {
      const { failureReason } = await import("../../src/domain/agents/aggregate.ts");
      const gap = { nodeId: "diff:0#0", type: "diff", concern: null, file: "a.ts", reason: "repeats path" } as const;
      const shapes: Array<[AggregateInput["failedNodes"], AggregateInput["coverage"], string | null]> = [
        [[planner], { plannedTasks: 0, reviewedTasks: 0 }, "boom"],
        [[reviewer, reviewer], { plannedTasks: 2, reviewedTasks: 0 }, "no reviewer succeeded (2 of 2 failed)"],
        [[refusedItem], { plannedTasks: 0, reviewedTasks: 0 }, "every plan item was refused"],
        [[gap], { plannedTasks: 0, reviewedTasks: 0 }, "no hunk could be reviewed (see Coverage gaps)"],
        [[], { plannedTasks: 0, reviewedTasks: 0 }, null],
        [[reviewer], { plannedTasks: 2, reviewedTasks: 1 }, null],
        [[gap], { plannedTasks: 1, reviewedTasks: 1 }, null],
      ];
      for (const [failedNodes, coverage, reason] of shapes) {
        expect({ coverage, reason: failureReason(failedNodes, coverage) }).toEqual({ coverage, reason });
        const status = aggregate({ ...base, items: [], failedNodes, coverage }).runStatus;
        expect({ coverage, failed: status === "failed" }).toEqual({ coverage, failed: reason !== null });
      }
    });
  });

  test("the produced report validates against the ReviewReport schema", async () => {
    const { ReviewReport } = await import("../../src/domain/schemas/report.ts");
    const report = aggregate({ ...base, items, failedNodes: [] });
    expect(ReviewReport.safeParse(report).success).toBe(true);
  });
});

describe("who votes: every verdict at the location except refuted (A2-I6)", () => {
  const base: Omit<AggregateInput, "items"> = {
    runId: "run-votes",
    diffSummary: { files: 1, hunks: 1 },
    failedNodes: [],
    coverage: { plannedTasks: 2, reviewedTasks: 2 },
    cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
    latencyMs: 1,
    tiering: {},
    cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
  };
  const X = { ...f("X", "correctness", 10, 10, "medium"), title: "Off by one" };
  const Y = { ...f("Y", "security", 10, 10, "medium"), title: "Injection" };
  const rows: Array<[string, VerifierVerdict, number, "keep-rule" | null]> = [
    ["upheld at or above the threshold", v("Y", "upheld", 0.9), 2, null],
    ["upheld below the threshold", v("Y", "upheld", 0.3), 2, null],
    ["unverified (verifier failed)", v("Y", "upheld", 0, true), 2, null],
    ["refuted", v("Y", "refuted", 0.95), 1, "keep-rule"],
  ];
  for (const [label, yVerdict, votes, droppedBy] of rows) {
    test(`medium X upheld, Y of another concern on the same line ${label}: X has ${votes} vote(s)`, () => {
      const report = aggregate({ ...base, items: [{ finding: X, verdict: v("X", "upheld", 0.9) }, { finding: Y, verdict: yVerdict }] });
      const x = [...report.findings, ...report.droppedFindings].find((g) => g.id === "X")!;
      expect(x.reviewerVotes).toBe(votes);
      expect(x.droppedBy).toBe(droppedBy);
    });
  }

  test("a refuted finding still counts its own concern, so the report stays valid", async () => {
    const { ReviewReport } = await import("../../src/domain/schemas/report.ts");
    const report = aggregate({ ...base, items: [{ finding: Y, verdict: v("Y", "refuted", 0.95) }] });
    expect(report.droppedFindings.map((g) => [g.id, g.reviewerVotes, g.droppedBy])).toEqual([["Y", 1, "refuted"]]);
    expect(ReviewReport.safeParse(report).success).toBe(true);
  });

  test("the predicate: unverified votes whatever its outcome says, refuted does not, upheld does", () => {
    expect(countsAsVote(v("Y", "refuted", 0, true))).toBe(true);
    expect(countsAsVote(v("Y", "refuted", 0.95))).toBe(false);
    expect(countsAsVote(v("Y", "upheld", 0.3))).toBe(true);
  });
});
