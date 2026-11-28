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
  test("a title that differs only in punctuation is not the same issue, though case is ignored", () => {
    expect(sameIssue(issue("SQL-injection!", 10, 12), issue("sql injection", 10, 12))).toBe(false);
  });
  test("same location and a prefix title, in either order, is not the same issue", () => {
    expect(sameIssue(issue("SQL injection", 10, 12), issue("SQL injection via id parameter", 10, 12))).toBe(false);
    expect(sameIssue(issue("SQL injection via id parameter", 10, 12), issue("SQL injection", 10, 12))).toBe(false);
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
  test("a run of punctuation and spaces does not fold to one space", () => {
    expect(sameIssue(issue("SQL - injection", 3, 3), issue("SQL injection", 3, 3))).toBe(false);
  });
  test("the same non-ASCII title, in another case, is the same issue", () => {
    expect(sameIssue(issue("Inyección SQL", 3, 3), issue("INYECCIÓN sql", 3, 3))).toBe(true);
  });
  test("the same non-ASCII title, in another case and with a trailing '!', is not the same issue", () => {
    expect(sameIssue(issue("Inyección SQL", 3, 3), issue("INYECCIÓN sql!", 3, 3))).toBe(false);
  });
  test("a combining vowel sign is part of the word, not a separator", () => {
    // U+0941 and U+093F are vowel signs (category Mc/Mn), not letters: dropping them would make these two words equal.
    expect(sameIssue(issue("कुम", 3, 3), issue("किम", 3, 3))).toBe(false);
  });
});

describe("sameIssue is the same title, ignoring only case and whitespace (B5, class S)", () => {
  const u = (...cps: number[]): string => String.fromCodePoint(...cps);
  test("a title with no letter or digit is the same issue as nothing, an identical title included (ledger line 107)", () => {
    for (const t of ["", "   ", "???", "!!!", u(0x2014)]) expect({ t, same: sameIssue(issue(t, 3, 3), issue(t, 3, 3)) }).toEqual({ t, same: false });
  });
  test("two different emoji with a variation selector are not the same issue, and one such emoji twice is not either (C3-N1)", () => {
    expect(sameIssue(issue(u(0x26a0, 0xfe0f), 3, 3), issue(u(0x274c, 0xfe0f), 3, 3))).toBe(false);
    expect(sameIssue(issue(u(0x26a0, 0xfe0f), 3, 3), issue(u(0x26a0, 0xfe0f), 3, 3))).toBe(false);
  });
  test("two different CJK titles are not the same issue (A2-I12)", () => {
    expect(sameIssue(issue(`SQL${u(0x6ce8, 0x5165)}`, 3, 3), issue(`SQL${u(0x9519, 0x8bef)}`, 3, 3))).toBe(false);
  });
  test("a case-only difference is the same issue", () => {
    expect(sameIssue(issue("SQL Injection", 3, 3), issue("sql injection", 3, 3))).toBe(true);
  });
  test("a whitespace-only difference is the same issue: a tab, doubled spaces, a no-break space, leading and trailing spaces", () => {
    for (const t of ["SQL\tinjection", "SQL  injection", `SQL${u(0xa0)}injection`, "  SQL injection  ", "\nSQL injection\t"]) {
      expect({ t, same: sameIssue(issue(t, 3, 3), issue("SQL injection", 3, 3)) }).toEqual({ t, same: true });
    }
  });
});

describe("whitespace is what JavaScript's \\s matches, the zero-width U+FEFF included (C7-O6, README Limitations)", () => {
  test("a U+FEFF between two words is one space; so is a U+FEFF beside a space", () => {
    for (const t of ["SQL\u{feff}injection", "SQL \u{feff}injection", "\u{feff}SQL injection"]) {
      expect({ t, same: sameIssue(issue(t, 3, 3), issue("SQL injection", 3, 3)) }).toEqual({ t, same: true });
    }
  });
});

describe("there is no title prefix rule (B5, class S)", () => {
  test("'SQL', 'SQL injection' and 'SQL error': none is the same issue as another", () => {
    const [a, b, c] = [issue("SQL", 3, 3), issue("SQL injection", 3, 3), issue("SQL error", 3, 3)] as const;
    expect([sameIssue(a, b), sameIssue(a, c), sameIssue(b, c)]).toEqual([false, false, false]);
  });
});
