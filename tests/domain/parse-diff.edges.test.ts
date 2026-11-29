import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";

describe("parseDiff — file statuses", () => {
  test("added file: oldPath null, all lines added", () => {
    const raw = [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "index 0000000..abcdef0",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const x = 1;",
      "+export const y = 2;",
    ].join("\n");
    const file = parseDiff(raw).files[0]!;
    expect(file.status).toBe("added");
    expect(file.oldPath).toBeNull();
    expect(file.newPath).toBe("src/new.ts");
    expect(file.hunks[0]!.lines.map((l) => [l.kind, l.oldLineNo, l.newLineNo])).toEqual([
      ["add", null, 1],
      ["add", null, 2],
    ]);
  });

  test("deleted file: newPath null, all lines removed", () => {
    const raw = [
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "index abcdef0..0000000",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-export const x = 1;",
      "-export const y = 2;",
    ].join("\n");
    const file = parseDiff(raw).files[0]!;
    expect(file.status).toBe("deleted");
    expect(file.oldPath).toBe("src/old.ts");
    expect(file.newPath).toBeNull();
    expect(file.hunks[0]!.lines.map((l) => l.oldLineNo)).toEqual([1, 2]);
  });

  test("pure rename: both paths set, no hunks", () => {
    const raw = [
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 100%",
      "rename from src/a.ts",
      "rename to src/b.ts",
    ].join("\n");
    const file = parseDiff(raw).files[0]!;
    expect(file.status).toBe("renamed");
    expect(file.oldPath).toBe("src/a.ts");
    expect(file.newPath).toBe("src/b.ts");
    expect(file.hunks).toHaveLength(0);
  });

  test("binary file: flagged, paths recovered from the diff --git line", () => {
    const raw = [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n");
    const file = parseDiff(raw).files[0]!;
    expect(file.binary).toBe(true);
    expect(file.hunks).toHaveLength(0);
    expect(file.oldPath).toBe("assets/logo.png");
    expect(file.newPath).toBe("assets/logo.png");
  });
});

describe("parseDiff — structure", () => {
  test("two files in one diff are split", () => {
    const raw = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1,1 +1,1 @@",
      "-const b = 1;",
      "+const b = 2;",
    ].join("\n");
    const diff = parseDiff(raw);
    expect(diff.files.map((f) => f.newPath)).toEqual(["a.ts", "b.ts"]);
  });

  test("second hunk in a file resumes line numbering from its own header", () => {
    const raw = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 1;",
      "+const b = 2;",
      "@@ -10,2 +10,3 @@",
      " const j = 9;",
      "+const k = 10;",
      " const l = 11;",
    ].join("\n");
    const hunks = parseDiff(raw).files[0]!.hunks;
    expect(hunks).toHaveLength(2);
    expect(hunks[1]!.lines.map((l) => [l.content, l.oldLineNo, l.newLineNo])).toEqual([
      ["const j = 9;", 10, 10],
      ["const k = 10;", null, 11],
      ["const l = 11;", 11, 12],
    ]);
  });

  test("omitted hunk counts default to 1", () => {
    const raw = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -5 +5 @@",
      "-x",
      "+y",
    ].join("\n");
    const hunk = parseDiff(raw).files[0]!.hunks[0]!;
    expect([hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines]).toEqual([5, 1, 5, 1]);
  });

  test("surrounding context lines are preserved (the -U20 review window)", () => {
    const raw = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,4 +1,4 @@",
      " const before2 = 1;",
      " const before1 = 2;",
      "-const target = 3;",
      "+const target = 4;",
      " const after1 = 5;",
    ].join("\n");
    const lines = parseDiff(raw).files[0]!.hunks[0]!.lines;
    expect(lines.filter((l) => l.kind === "context").map((l) => l.content)).toEqual([
      "const before2 = 1;",
      "const before1 = 2;",
      "const after1 = 5;",
    ]);
  });
});

describe("parseDiff: a million unread lines in one section (sweep D1, I-4)", () => {
  const head = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n";
  const hunk = "@@ -1 +1 @@\n-a\n+b\n";
  const junk = "junk line\n".repeat(1_000_000);

  test("after the section's last hunk: every line is listed outside every hunk, with no throw", () => {
    const diff = parseDiff(head + hunk + junk);
    expect({ outside: diff.unplaced.length, first: diff.unplaced[0], last: diff.unplaced.at(-1), inSection: diff.files[0]!.unplaced.length }).toEqual({ outside: 1_000_000, first: 7, last: 1_000_006, inSection: 0 });
  });

  test("between the section's header and its first hunk: every line is listed in the section, with no throw", () => {
    const diff = parseDiff(head + junk + hunk);
    expect({ outside: diff.unplaced.length, inSection: diff.files[0]!.unplaced.length, first: diff.files[0]!.unplaced[0], hunks: diff.files[0]!.hunks.length }).toEqual({ outside: 0, inSection: 1_000_000, first: 4, hunks: 1 });
  });
});

describe("parseDiff: paths in a repository with a top-level a/ folder (sweep D1, I-2)", () => {
  const paths = (name: string): string[] =>
    parseDiff(readFileSync(`tests/fixtures/git/${name}.diff`, "utf8")).files.map((f) => `${f.oldPath} -> ${f.newPath} [${f.status}]`);
  // Each row: a real git output of one throwaway repository with a top-level folder a/, and the paths git's own
  // `git diff --name-status -z` gives for the same commits and flags.
  const rows: Array<[string, string, string[]]> = [
    ["git diff -R (b/P a/P on the diff --git line): each side's prefix is dropped", "git-diff-R-top-level-a", ["a/x.ts -> a/x.ts [modified]", "x.ts -> x.ts [modified]"]],
    ["default git diff with a top-level a/ folder: a/ and b/ are dropped once", "git-diff-top-level-a", ["a/x.ts -> a/x.ts [modified]", "x.ts -> x.ts [modified]"]],
  ];
  for (const [name, fixture, want] of rows) test(name, () => expect(paths(fixture)).toEqual(want));

  // Known limit (README): a leading a/ or b/ is dropped from every path whatever the flags, so with --no-prefix (or
  // diff.noprefix) a file under a top-level folder a/ or b/ comes out without that folder. Git's own list for these
  // three outputs says a/x.ts; a/x.ts and x.ts; a/moved.ts renamed to b/moved.ts.
  test("known limit (README): --no-prefix, only a/x.ts changed: the section comes out as x.ts", () =>
    expect(paths("git-diff-no-prefix-top-level-a")).toEqual(["x.ts -> x.ts [modified]"]));
  test("known limit (README): --no-prefix, a/x.ts and x.ts changed: both sections come out as x.ts", () =>
    expect(paths("git-diff-no-prefix-top-level-a-and-root")).toEqual(["x.ts -> x.ts [modified]", "x.ts -> x.ts [modified]"]));
  test("known limit (README): --no-prefix -M, a/moved.ts renamed to b/moved.ts: both sides come out as moved.ts", () =>
    expect(paths("git-diff-no-prefix-M-rename-a-to-b")).toEqual(["moved.ts -> moved.ts [renamed]"]));

  // Hand-written: git prints no /dev/null side after a rename line; if one comes, that side is null (fail-closed).
  test("hand-written: after the rename lines, a --- /dev/null or +++ /dev/null line still turns that side to null", () => {
    const section = (old: string, neu: string): string =>
      ["diff --git a/o.ts b/n.ts", "similarity index 90%", "rename from o.ts", "rename to n.ts", `--- ${old}`, `+++ ${neu}`, "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
    const sides = (raw: string) => parseDiff(raw).files.map((f) => [f.oldPath, f.newPath]);
    expect([sides(section("/dev/null", "b/n.ts")), sides(section("a/o.ts", "/dev/null"))]).toEqual([[[null, "n.ts"]], [["o.ts", null]]]);
  });
});

describe("parseDiff: two different paths and no rename line, default prefixes (sweep D1, I-2, fallback)", () => {
  // Real git outputs of a throwaway repository: each diff --git line names two different paths, a/P and b/Q.
  const paths = (name: string) => parseDiff(readFileSync(`tests/fixtures/git/${name}.diff`, "utf8")).files.map((f) => [f.oldPath, f.newPath]);
  test("git diff HEAD:x.ts HEAD:a/x.ts (two blobs): x.ts and a/x.ts, with no a/ or b/ prefix left", () =>
    expect(paths("git-diff-two-blobs-x-and-a-x")).toEqual([["x.ts", "a/x.ts"]]));
  test("git diff --no-index dir1/f.ts dir2/f.ts: dir1/f.ts and dir2/f.ts, with no a/ or b/ prefix left", () =>
    expect(paths("git-diff-no-index-dir1-dir2")).toEqual([["dir1/f.ts", "dir2/f.ts"]]));
});
