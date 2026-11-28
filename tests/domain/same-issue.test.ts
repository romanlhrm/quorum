import { describe, expect, test } from "bun:test";
import { sameConcernOverlap, sameIssue, sameLocation, type IssueLike } from "../../src/domain/agents/same-issue.ts";
import type { Concern } from "../../src/domain/schemas/common.ts";
import type { RawFinding } from "../../src/domain/schemas/finding.ts";

function issue(title: string, lineStart: number, lineEnd: number, file = "a.ts"): IssueLike {
  return { file, lineStart, lineEnd, title };
}
function raw(concern: Concern, lineStart: number, lineEnd: number, file = "a.ts"): RawFinding {
  return { id: "x", concern, file, lineStart, lineEnd, severity: "medium", title: "t", rationale: "r", suggestedFix: null, reviewerConfidence: 0.8, hunkIndex: 0 };
}

describe("sameLocation", () => {
  test("true when same file and line ranges intersect", () => {
    expect(sameLocation(issue("a", 10, 12), issue("b", 11, 20))).toBe(true);
  });
  test("true when ranges touch at one line", () => {
    expect(sameLocation(issue("a", 10, 12), issue("b", 12, 20))).toBe(true);
    expect(sameLocation(issue("a", 12, 20), issue("b", 10, 12))).toBe(true);
  });
  test("false for disjoint ranges", () => {
    expect(sameLocation(issue("a", 10, 12), issue("b", 13, 20))).toBe(false);
  });
  test("false across different files", () => {
    expect(sameLocation(issue("a", 10, 12), issue("b", 10, 12, "b.ts"))).toBe(false);
  });
});

describe("sameConcernOverlap", () => {
  test("true for the same concern at a shared location", () => {
    expect(sameConcernOverlap(raw("correctness", 10, 12), raw("correctness", 12, 14))).toBe(true);
  });
  test("false for another concern at the same location", () => {
    expect(sameConcernOverlap(raw("correctness", 10, 12), raw("security", 10, 12))).toBe(false);
  });
  test("false for the same concern at a different location", () => {
    expect(sameConcernOverlap(raw("correctness", 10, 12), raw("correctness", 20, 22))).toBe(false);
  });
});

describe("sameIssue", () => {
  test("same location and same title", () => {
    expect(sameIssue(issue("SQL injection", 10, 12), issue("SQL injection", 11, 13))).toBe(true);
  });
  test("same title after case and punctuation are ignored", () => {
    expect(sameIssue(issue("SQL-injection!", 10, 12), issue("sql injection", 10, 12))).toBe(true);
  });
  test("same location and a prefix title, in either order", () => {
    expect(sameIssue(issue("SQL injection", 10, 12), issue("SQL injection via id parameter", 10, 12))).toBe(true);
    expect(sameIssue(issue("SQL injection via id parameter", 10, 12), issue("SQL injection", 10, 12))).toBe(true);
  });
  test("same location and different titles", () => {
    expect(sameIssue(issue("SQL injection", 10, 12), issue("Missing null check", 10, 12))).toBe(false);
  });
  test("same title on non-overlapping lines", () => {
    expect(sameIssue(issue("SQL injection", 10, 12), issue("SQL injection", 30, 32))).toBe(false);
  });
  test("a title that normalises to nothing is the same issue as no other, even at the same location", () => {
    expect(sameIssue(issue("???", 10, 12), issue("SQL injection", 10, 12))).toBe(false);
    expect(sameIssue(issue("SQL injection", 10, 12), issue("???", 10, 12))).toBe(false);
    expect(sameIssue(issue("", 10, 12), issue("SQL injection", 10, 12))).toBe(false);
    expect(sameIssue(issue("!!!", 10, 12), issue("...", 10, 12))).toBe(false);
  });
  test("same title in another file", () => {
    expect(sameIssue(issue("SQL injection", 10, 12), issue("SQL injection", 10, 12, "b.ts"))).toBe(false);
  });
});

describe("sameIssue compares titles in any script (A2-I12)", () => {
  test("titles that differ only in non-ASCII letters are not the same issue", () => {
    expect(sameIssue(issue("SQL注入", 3, 3), issue("SQL错误", 3, 3))).toBe(false);
    expect(sameIssue(issue("Inyección SQL", 3, 3), issue("Inyecci-n SQL", 3, 3))).toBe(false);
    expect(sameIssue(issue("Hard-coded '密码' in source", 3, 3), issue("Hard-coded '用户' in source", 3, 3))).toBe(false);
  });
  test("a run of punctuation and spaces folds to one space", () => {
    expect(sameIssue(issue("SQL - injection", 3, 3), issue("SQL injection", 3, 3))).toBe(true);
  });
  test("the same non-ASCII title, in another case, is the same issue", () => {
    expect(sameIssue(issue("Inyección SQL", 3, 3), issue("INYECCIÓN sql!", 3, 3))).toBe(true);
  });
  test("a combining vowel sign is part of the word, not a separator", () => {
    // U+0941 and U+093F are vowel signs (category Mc/Mn), not letters: dropping them would make these two words equal.
    expect(sameIssue(issue("कुम", 3, 3), issue("किम", 3, 3))).toBe(false);
  });
});

describe("the title prefix rule is not transitive (README Limitations)", () => {
  test("'SQL' matches 'SQL injection' and 'SQL error', which do not match each other", () => {
    const [a, b, c] = [issue("SQL", 3, 3), issue("SQL injection", 3, 3), issue("SQL error", 3, 3)] as const;
    expect([sameIssue(a, b), sameIssue(a, c), sameIssue(b, c)]).toEqual([true, true, false]);
  });
});
