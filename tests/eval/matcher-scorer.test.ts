import { describe, expect, test } from "bun:test";
import { matchFindings, type FindingLike } from "../../src/eval/matcher.ts";
import { aggregateScores, scoreCase } from "../../src/eval/scorer.ts";
import type { Concern } from "../../src/domain/schemas/common.ts";
import type { PlantedDefect, TruthManifest } from "../../src/domain/schemas/eval.ts";

function fl(concern: Concern, lineStart: number, lineEnd: number, file = "a.ts", title = `${concern} @${lineStart}#`): FindingLike {
  return { file, concern, lineStart, lineEnd, title };
}
function defect(concern: Concern, lineStart: number, lineEnd: number, file = "a.ts"): PlantedDefect {
  return { defectId: `${concern}-${lineStart}`, file, lineStart, lineEnd, type: "x", concern, severity: "high", note: "" };
}

describe("matchFindings", () => {
  const tolerance = 3;

  test("every finding of a distinct issue in a CLEAN case is a false positive", () => {
    const truth: TruthManifest = { kind: "clean" };
    const r = matchFindings([fl("security", 5, 5), fl("performance", 9, 9)], truth, tolerance);
    expect(r.matched).toHaveLength(0);
    expect(r.missed).toHaveLength(0);
    expect(r.falsePositives).toHaveLength(2);
  });

  test("a finding within tolerance and same concern matches the defect", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("correctness", 10, 10)] };
    const r = matchFindings([fl("correctness", 12, 12)], truth, tolerance); // 12 within 10±3
    expect(r.matched).toHaveLength(1);
    expect(r.missed).toHaveLength(0);
    expect(r.falsePositives).toHaveLength(0);
  });

  test("the tolerance reaches both ways: a finding 3 lines above the defect matches, 4 lines above does not (A2-M12 N12)", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("correctness", 10, 10)] };
    expect(matchFindings([fl("correctness", 7, 7)], truth, tolerance).matched).toHaveLength(1);
    expect(matchFindings([fl("correctness", 6, 6)], truth, tolerance).matched).toHaveLength(0);
    expect(matchFindings([fl("correctness", 13, 13)], truth, tolerance).matched).toHaveLength(1);
    expect(matchFindings([fl("correctness", 14, 14)], truth, tolerance).matched).toHaveLength(0);
  });

  test("a right-location finding with the WRONG concern does not match", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("correctness", 10, 10)] };
    const r = matchFindings([fl("performance", 10, 10)], truth, tolerance);
    expect(r.matched).toHaveLength(0);
    expect(r.missed).toHaveLength(1); // defect unmatched
    expect(r.falsePositives).toHaveLength(1); // the off-concern finding
  });

  test("a far-away finding is a false positive and the defect is missed", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("security", 10, 10)] };
    const r = matchFindings([fl("security", 50, 50)], truth, tolerance);
    expect(r.matched).toHaveLength(0);
    expect(r.missed).toHaveLength(1);
    expect(r.falsePositives).toHaveLength(1);
  });

  test("one finding cannot match two defects (greedy one-to-one)", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("correctness", 10, 10), defect("correctness", 11, 11)] };
    const r = matchFindings([fl("correctness", 10, 11)], truth, tolerance);
    expect(r.matched).toHaveLength(1);
    expect(r.missed).toHaveLength(1);
  });

  test("a defect in another file is not matched", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("correctness", 10, 10, "a.ts")] };
    const r = matchFindings([fl("correctness", 10, 10, "b.ts")], truth, tolerance);
    expect(r.matched).toHaveLength(0);
    expect(r.missed).toHaveLength(1);
    expect(r.falsePositives).toHaveLength(1);
  });

  describe("duplicates", () => {
    const injection: TruthManifest = { kind: "defect", defects: [defect("security", 10, 10)] };
    const bySecurity = fl("security", 10, 10, "a.ts", "SQL injection");
    const byCorrectness = fl("correctness", 10, 10, "a.ts", "SQL injection");

    for (const [order, findings] of [
      ["matched finding first", [bySecurity, byCorrectness]],
      ["matched finding second", [byCorrectness, bySecurity]],
    ] as const) {
      test(`the same injection reported by two lenses is one true positive and one duplicate (${order})`, () => {
        const r = matchFindings([...findings], injection, tolerance);
        expect(r.matched.map((m) => m.finding)).toEqual([bySecurity]);
        expect(r.falsePositives).toEqual([]);
        expect(r.duplicates).toEqual([byCorrectness]);
        const s = scoreCase(r, 1);
        expect([s.tp, s.fp, s.dup, s.findings]).toEqual([1, 0, 1, 1]);
        expect(s.precision).toBe(1);
      });
    }

    test("two defects on one line, each matched by a same-titled finding, are two true positives and no duplicate", () => {
      const truth: TruthManifest = { kind: "defect", defects: [defect("security", 10, 10), defect("correctness", 10, 10)] };
      const r = matchFindings([bySecurity, byCorrectness], truth, tolerance);
      expect(r.matched).toHaveLength(2);
      expect(r.duplicates).toEqual([]);
      const s = scoreCase(r, 2);
      expect([s.tp, s.fp, s.dup]).toEqual([2, 0, 0]);
    });

    test("an unmatched finding with another title at the matched location is a false positive, not a duplicate", () => {
      const other = fl("correctness", 10, 10, "a.ts", "Missing null check");
      const r = matchFindings([bySecurity, other], injection, tolerance);
      expect(r.falsePositives).toEqual([other]);
      expect(r.duplicates).toEqual([]);
    });

    test("a clean case where two lenses report the same false positive is one false positive and one duplicate", () => {
      const r = matchFindings([bySecurity, byCorrectness], { kind: "clean" }, tolerance);
      expect(r.falsePositives).toEqual([bySecurity]);
      expect(r.duplicates).toEqual([byCorrectness]);
      const s = scoreCase(r, 0);
      expect([s.tp, s.fp, s.dup, s.findings]).toEqual([0, 1, 1, 1]);
    });

    for (const [order, titles] of [
      ["punctuation title first", ["???", "Slow loop"]],
      ["punctuation title second", ["Slow loop", "???"]],
    ] as const) {
      test(`a title that normalises to nothing is never a duplicate of a finding on the same line (${order})`, () => {
        const findings = [fl("security", 5, 5, "a.ts", titles[0]), fl("correctness", 5, 5, "a.ts", titles[1])];
        const s = scoreCase(matchFindings(findings, { kind: "clean" }, tolerance), 0);
        expect([s.fp, s.dup]).toEqual([2, 0]);
      });
    }

    test("an unmatched finding titled like a matched one but on other lines of the same file is not a duplicate", () => {
      const far = fl("correctness", 60, 60, "a.ts", "SQL injection");
      const r = matchFindings([bySecurity, far], injection, tolerance);
      const s = scoreCase(r, 1);
      expect([s.tp, s.fp, s.dup]).toEqual([1, 1, 0]);
    });

    test("a same-titled finding within the tolerance of a matched one, but not overlapping it, is a false positive (README Limitations)", () => {
      // The defect is on line 10. The first finding (line 7) matches it within the tolerance; the second (line 10) does not overlap the first.
      const near = fl("security", 7, 7, "a.ts", "SQL injection");
      const twin = fl("correctness", 10, 10, "a.ts", "SQL injection");
      const r = matchFindings([near, twin], injection, tolerance);
      expect(r.matched.map((m) => m.finding)).toEqual([near]);
      expect([r.falsePositives, r.duplicates]).toEqual([[twin], []]);
    });

    test("a repeat of an earlier unmatched finding in a defect case is a duplicate", () => {
      const r = matchFindings([fl("performance", 50, 50, "a.ts", "Slow loop"), fl("security", 50, 50, "a.ts", "Slow loop")], injection, tolerance);
      expect(r.falsePositives).toHaveLength(1);
      expect(r.duplicates).toHaveLength(1);
      expect(r.missed).toHaveLength(1);
    });

    // A2-I5: the duplicate rule reads the shared sameIssue, which has no prefix rule and does not fold punctuation (B5).
    for (const [rule, titles] of [
      ["a prefix title (not a duplicate)", ["SQL injection", "SQL injection via the id parameter"]],
      ["a title that differs only in punctuation (not a duplicate)", ["SQL-injection!", "sql injection"]],
      ["titles that differ only in non-ASCII letters (not a duplicate)", ["Hard-coded '密码' in source", "Hard-coded '用户' in source"]],
    ] as const) {
      test(`a clean case, two lenses on one line, ${rule}`, () => {
        const findings = [fl("security", 5, 5, "a.ts", titles[0]), fl("correctness", 5, 5, "a.ts", titles[1])];
        const s = scoreCase(matchFindings(findings, { kind: "clean" }, tolerance), 0);
        expect([s.fp, s.dup]).toEqual(rule.endsWith("(not a duplicate)") ? [2, 0] : [1, 1]);
      });
    }

    test("a clean case, two lenses on one line, titles that differ by one word: two false positives, no duplicate (B5, class S)", () => {
      const findings = [fl("security", 5, 5, "a.ts", "SQL injection"), fl("correctness", 5, 5, "a.ts", "SQL injection here")];
      const s = scoreCase(matchFindings(findings, { kind: "clean" }, tolerance), 0);
      expect([s.fp, s.dup]).toEqual([2, 0]);
    });

    test("a clean case, one title from three lenses on lines 10-12, 12-14 and 14-16: one false positive and two duplicates (README Limitations, C3-N5)", () => {
      const findings = [fl("security", 10, 12, "a.ts", "SQL injection"), fl("correctness", 12, 14, "a.ts", "SQL injection"), fl("performance", 14, 16, "a.ts", "SQL injection")];
      const s = scoreCase(matchFindings(findings, { kind: "clean" }, tolerance), 0);
      expect([s.fp, s.dup]).toEqual([1, 2]);
    });

    test("a clean case, two lenses on one line, titles that differ only in case: one false positive, one duplicate (B5, class S)", () => {
      const findings = [fl("security", 5, 5, "a.ts", "SQL Injection"), fl("correctness", 5, 5, "a.ts", "sql injection")];
      const s = scoreCase(matchFindings(findings, { kind: "clean" }, tolerance), 0);
      expect([s.fp, s.dup]).toEqual([1, 1]);
    });
  });
});

describe("scoreCase + aggregateScores", () => {
  test("recall and precision from a defect case", () => {
    const truth: TruthManifest = { kind: "defect", defects: [defect("correctness", 10, 10), defect("security", 20, 20)] };
    const findings = [fl("correctness", 10, 10), fl("performance", 99, 99)]; // 1 tp, 1 fp, 1 missed
    const s = scoreCase(matchFindings(findings, truth, 3), 2);
    expect(s.tp).toBe(1);
    expect(s.fp).toBe(1);
    expect(s.missed).toBe(1);
    expect(s.recall).toBeCloseTo(0.5);
    expect(s.precision).toBeCloseTo(0.5);
  });

  test("a clean case with no findings scores perfect precision and recall", () => {
    const s = scoreCase(matchFindings([], { kind: "clean" }, 3), 0);
    expect(s.recall).toBe(1);
    expect(s.precision).toBe(1);
    expect(s.fp).toBe(0);
  });

  test("aggregate pools counts across cases", () => {
    const a = scoreCase(matchFindings([fl("correctness", 10, 10)], { kind: "defect", defects: [defect("correctness", 10, 10)] }, 3), 1);
    const b = scoreCase(matchFindings([fl("security", 5, 5)], { kind: "clean" }, 3), 0);
    const agg = aggregateScores([a, b]);
    expect(agg.defects).toBe(1);
    expect(agg.tp).toBe(1);
    expect(agg.fp).toBe(1); // the clean case's lone finding
    expect(agg.recall).toBeCloseTo(1);
    expect(agg.falsePositiveRate).toBeCloseTo(0.5); // 1 fp / 2 findings
    expect(agg.dup).toBe(0);
  });

  test("the aggregate of cases with no defects has recall 1, and of cases with no findings has precision 1 (A2-M12 N15, N16)", () => {
    const quiet = scoreCase(matchFindings([], { kind: "clean" }, 3), 0);
    const agg = aggregateScores([quiet, quiet]);
    expect([agg.defects, agg.findings]).toEqual([0, 0]);
    expect([agg.recall, agg.precision, agg.falsePositiveRate]).toEqual([1, 1, 0]);
    // No defects but findings: recall stays 1, precision is 0.
    const noisy = aggregateScores([scoreCase(matchFindings([fl("security", 5, 5)], { kind: "clean" }, 3), 0)]);
    expect([noisy.recall, noisy.precision]).toEqual([1, 0]);
    // Defects but no findings: recall is 0, precision stays 1.
    const silent = aggregateScores([scoreCase(matchFindings([], { kind: "defect", defects: [defect("security", 5, 5)] }, 3), 1)]);
    expect([silent.recall, silent.precision]).toEqual([0, 1]);
  });

  test("aggregate sums duplicates and counts findings after they are removed", () => {
    const dupe = (): ReturnType<typeof scoreCase> =>
      scoreCase(matchFindings([fl("security", 5, 5, "a.ts", "X"), fl("correctness", 5, 5, "a.ts", "X")], { kind: "clean" }, 3), 0);
    const agg = aggregateScores([dupe(), dupe()]);
    expect(agg.dup).toBe(2);
    expect(agg.findings).toBe(2);
    expect(agg.fp).toBe(2);
  });
});
