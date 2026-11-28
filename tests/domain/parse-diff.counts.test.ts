import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";

const L = (...l: string[]): string => `${l.join("\n")}\n`;
const head = (path: string) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];

describe("parseDiff: header counts and blank context lines", () => {
  test("an empty line inside open counts is an empty context line (diff.suppressBlankEmpty)", () => {
    const hunks = parseDiff(readFileSync("tests/fixtures/blank.diff", "utf8")).files[0]!.hunks;
    expect(hunks).toHaveLength(1);
    const h = hunks[0]!;
    expect(h.lines).toHaveLength(8);
    expect(h.lines[3]).toEqual({ kind: "context", content: "", oldLineNo: 3, newLineNo: 3 });
    expect(h.lines.some((l) => l.kind === "add" && l.content.includes("user.token") && l.newLineNo === 5)).toBe(true);
    expect(h.matchesHeader).toBe(true);
  });

  test("the same empty line in a CRLF diff is an empty context line", () => {
    const h = parseDiff(readFileSync("tests/fixtures/blank.diff", "utf8").replace(/\n/g, "\r\n")).files[0]!.hunks[0]!;
    expect(h.lines).toHaveLength(8);
    expect(h.lines[3]).toEqual({ kind: "context", content: "", oldLineNo: 3, newLineNo: 3 });
    expect(h.matchesHeader).toBe(true);
  });

  test("an empty line is context only while both counts are open", () => {
    const usedUp = parseDiff(L(...head("a.ts"), "@@ -1,2 +1,2 @@", " a", "-b", "+B", "", " stray")).files[0]!.hunks[0]!;
    expect(usedUp.lines.map((l) => l.content)).toEqual(["a", "b", "B"]);
    expect(usedUp.matchesHeader).toBe(true);
    const oldClosed = parseDiff(L(...head("n.ts"), "@@ -0,0 +1,3 @@", "+a", "", "+b")).files[0]!.hunks[0]!;
    expect(oldClosed.lines.map((l) => l.content)).toEqual(["a"]);
    expect(oldClosed.matchesHeader).toBe(false);
  });

  test("a hunk whose body equals its header counts has matchesHeader true", () => {
    const h = parseDiff(L(...head("app.ts"), "@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 1;", "+const b = 2;")).files[0]!.hunks[0]!;
    expect(h.matchesHeader).toBe(true);
  });

  test("a hunk whose body ends short of its header counts has matchesHeader false", () => {
    const h = parseDiff(L(...head("t.ts"), "@@ -1,50 +1,50 @@", " a", "-b", "+B")).files[0]!.hunks[0]!;
    expect(h.lines).toHaveLength(3);
    expect(h.matchesHeader).toBe(false);
  });

  test("a hunk whose body runs past its header counts has matchesHeader false", () => {
    const h = parseDiff(L(...head("o.ts"), "@@ -1,2 +1,2 @@", " a", "-b", "+B", "+extra()")).files[0]!.hunks[0]!;
    expect(h.lines).toHaveLength(4);
    expect(h.matchesHeader).toBe(false);
  });

  test("the empty string after a final newline is not a line", () => {
    // Cut just before a final -/+ pair: without the drop, the "" after the final newline would close the counts as context.
    const cut = parseDiff(L(...head("c.ts"), "@@ -1,3 +1,3 @@", " a", " b")).files[0]!.hunks[0]!;
    expect(cut.lines.map((l) => l.content)).toEqual(["a", "b"]);
    expect(cut.matchesHeader).toBe(false);
    // Only that one "" goes: an empty context line that ends the file is still read.
    const emptyLast = parseDiff(L(...head("c.ts"), "@@ -1,3 +1,3 @@", " a", " b", "")).files[0]!.hunks[0]!;
    expect(emptyLast.lines.map((l) => l.content)).toEqual(["a", "b", ""]);
    expect(emptyLast.matchesHeader).toBe(true);
    expect(parseDiff("").files).toEqual([]);
  });
});
