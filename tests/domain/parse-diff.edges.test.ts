import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
    let diff: ReturnType<typeof parseDiff> | undefined;
    expect(() => (diff = parseDiff(head + hunk + junk))).not.toThrow();
    expect({ outside: diff!.unplaced.length, first: diff!.unplaced[0], last: diff!.unplaced.at(-1), inSection: diff!.files[0]!.unplaced.length }).toEqual({ outside: 1_000_000, first: 7, last: 1_000_006, inSection: 0 });
  });

  test("between the section's header and its first hunk: every line is listed in the section, with no throw", () => {
    let diff: ReturnType<typeof parseDiff> | undefined;
    expect(() => (diff = parseDiff(head + junk + hunk))).not.toThrow();
    expect({ outside: diff!.unplaced.length, inSection: diff!.files[0]!.unplaced.length, first: diff!.files[0]!.unplaced[0], hunks: diff!.files[0]!.hunks.length }).toEqual({ outside: 0, inSection: 1_000_000, first: 4, hunks: 1 });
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

describe("parseDiff: one long line is read in linear time (re-review C14, M-5)", () => {
  const sec = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
  // A test timeout cannot stop a regex that runs for minutes, so the parse runs in a child process killed after 5 s.
  const child = [
    "const { parseDiff } = await import(process.env.PARSE_DIFF_URL);",
    "const raw = await Bun.stdin.text();",
    "const t = performance.now();",
    "const d = parseDiff(raw);",
    "const ms = performance.now() - t;",
    "console.log(JSON.stringify({ fast: ms < 2000, outside: d.unplaced, binary: d.files[0].binary, inSection: d.files[0].unplaced }));",
  ].join("\n");
  const timed = (raw: string): unknown => {
    const env = { ...process.env, PARSE_DIFF_URL: pathToFileURL(resolve("src/domain/diff/parse-diff.ts")).href };
    const r = spawnSync(process.execPath, ["-e", child], { input: raw, env, encoding: "utf8", timeout: 5000, maxBuffer: 1 << 20 });
    return r.status === 0 ? JSON.parse(r.stdout) : { killedOrFailed: r.signal ?? r.status, stderr: r.stderr.slice(0, 500) };
  };

  test("a version-like line, 1. and 200,000 digits and !, after the last hunk: parsed in under 2 seconds, listed outside every hunk", () => {
    expect(timed(sec + "1." + "1".repeat(200_000) + "!\n")).toEqual({ fast: true, outside: [7], binary: false, inSection: [] });
  }, 10_000);

  test("a header line, Binary files and 200,000 times ' and ', with no ' differ': parsed in under 2 seconds, no binary section", () => {
    expect(timed("diff --git a/x.ts b/x.ts\nBinary files " + " and ".repeat(200_000) + "\n@@ -1 +1 @@\n-a\n+b\n")).toEqual({ fast: true, outside: [], binary: false, inSection: [2] });
  }, 10_000);
});

describe("parseDiff: the binary marker and the version line accept the lines their old regexes accepted (re-review C14, M-5)", () => {
  // The forms before round B15, kept here as the oracle.
  const OLD_BINARY = /^Binary files .* and .* differ$/s;
  const OLD_BETWEEN = /^(?:[ \t]|commit [0-9a-f]{7,}|Merge: |Author: |AuthorDate: |Commit: |CommitDate: |Date: |tag |Tagger: |Notes|Reflog|From [0-9a-f]{40} |From: |Subject: |To: |Cc: |Message-I[dD]: |In-Reply-To: |References: |MIME-Version: |Content-|X-|---$|-- $|\d+\.\d+[.\w]*(?: \(Apple Git-[\d.]+\))?$|[0-9a-f]{7,40} )/;
  const sec = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
  // A seeded generator: 32-bit multiply (Math.imul keeps the low bits) and draws from the high bits.
  const seeded = (start: number) => {
    let seed = start;
    return (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 16) % n;
    };
  };

  test("binary marker: each accept and reject row, in a section header, marks the section binary exactly when the old regex matches one of its lines", () => {
    const rows: [string, string][] = [
      ["X and Y", "Binary files a/x.png and b/x.png differ"],
      ["X /dev/null", "Binary files /dev/null and b/x.png differ"],
      ["empty X", "Binary files  and b differ"],
      ["empty Y", "Binary files a and  differ"],
      ["empty X and Y", "Binary files  and  differ"],
      ["' and ' only overlapping the prefix", "Binary files and b differ"],
      ["' and ' only overlapping the suffix", "Binary files x and differ"],
      ["' and ' overlapping both", "Binary files and differ"],
      ["a second ' and '", "Binary files a and b and c differ"],
      ["' and ' inside X", "Binary files x and y.png and b/z.png differ"],
      ["a CR inside X", "Binary files a\rb and c differ"],
      ["a CR inside Y", "Binary files a and b\rc differ"],
      ["a newline inside X (two lines)", "Binary files a\nb and c differ"],
      ["a newline inside Y (two lines)", "Binary files a and b\nc differ"],
      ["no space after files", "Binary filesa and b differ"],
      ["no space before differ", "Binary files a and bdiffer"],
      ["no ' and '", "Binary files a b differ"],
      ["no ' differ'", "Binary files a and b"],
      ["text after differ", "Binary files a and b differ!"],
      ["text before Binary", " Binary files a and b differ"],
      ["lower case", "binary files a and b differ"],
      ["prefix only", "Binary files "],
      ["prefix and suffix only", "Binary files  differ"],
    ];
    const got = rows.map(([name, line]) => ({ name, binary: parseDiff(`diff --git a/x.ts b/x.ts\n${line}\n`).files[0]!.binary }));
    const want = rows.map(([name, line]) => ({ name, binary: line.split("\n").some((l) => OLD_BINARY.test(l)) }));
    expect(got).toEqual(want);
    // The table holds rows of both kinds.
    expect([want.filter((w) => w.binary).length, want.filter((w) => !w.binary).length]).toEqual([9, 14]);
  });

  test("version line: a fixed list and 100,000 seeded random digit-led lines after the last hunk are placed exactly when the old list matches", () => {
    // Digit-led lines with no CR, NUL or newline reach only BETWEEN's version and hex-header forms.
    const fixed = ["1", "1.", "1.1", "1..", "1.1.", "1.a", "1._", "1.1a", "1.1_x.2", "12.345.6", "2.39.3", "2.39.3 (Apple Git-146)", "1.1 (Apple Git-)", "1.1 (Apple Git-.)", "1. (Apple Git-1)", "1.1!", "1.1 ", "1.1  (Apple Git-1)", "1234567 x", "123456 x", "1.1(Apple Git-1)", "0.0"];
    const parts = ["1", "0", "9", ".", "_", "a", "f", "Z", " ", "(", ")", "-", "!", "Apple", " (Apple Git-", "1.", ".1", "Git-"];
    const rnd = seeded(20261129);
    const random: string[] = [];
    const digits = new Set<number>();
    const partsUsed = new Set<number>();
    while (random.length < 100_000) {
      const d = rnd(10);
      digits.add(d);
      let s = String(d);
      for (let k = rnd(9); k > 0; k--) {
        const p = rnd(parts.length);
        partsUsed.add(p);
        s += parts[p];
      }
      random.push(s);
    }
    // The generator reaches every leading digit and every part (a generator that loses its low bits would not).
    expect([digits.size, partsUsed.size]).toEqual([10, parts.length]);
    const lines = [...fixed, ...random];
    const placedNow = new Set(Array.from(lines.keys()));
    for (const n of parseDiff(sec + lines.join("\n") + "\n").unplaced) placedNow.delete(n - 7);
    const mismatches = lines.filter((l, i) => placedNow.has(i) !== OLD_BETWEEN.test(l));
    expect({ rows: lines.length, mismatches }).toEqual({ rows: 100_022, mismatches: [] });
    // Both kinds occur among the random lines, and the fixed list holds both.
    expect([random.some((l) => OLD_BETWEEN.test(l)), random.some((l) => !OLD_BETWEEN.test(l)), fixed.filter((l) => OLD_BETWEEN.test(l)).length]).toEqual([true, true, 10]);
  });

  test("binary marker: 100,000 seeded random lines built from several parts, each in its own section, mark it binary exactly when the old regex matches", () => {
    const heads = ["Binary files ", "Binary files", "Binary ", "binary files ", " Binary files ", "Binary files  "];
    const parts = ["a", "b/x.png", " ", "  ", "\r", " and ", "and", " differ", "differ", "!", "Binary files ", " and  differ", "/dev/null"];
    const rnd = seeded(20261130);
    const lines: string[] = [];
    const headsUsed = new Set<number>();
    const partsUsed = new Set<number>();
    while (lines.length < 100_000) {
      const h = rnd(heads.length);
      headsUsed.add(h);
      let s = heads[h]!;
      for (let k = 1 + rnd(7); k > 0; k--) {
        const p = rnd(parts.length);
        partsUsed.add(p);
        s += parts[p];
      }
      lines.push(s);
    }
    expect([headsUsed.size, partsUsed.size]).toEqual([heads.length, parts.length]);
    const files = parseDiff(lines.map((l) => `diff --git a/x.ts b/x.ts\n${l}\n`).join("")).files;
    expect(files.length).toBe(lines.length);
    // The parser drops one trailing CR from every line before any test (CRLF input), so the oracle reads the line the same way.
    const seen = (l: string) => (l.endsWith("\r") ? l.slice(0, -1) : l);
    const mismatches = lines.filter((l, i) => files[i]!.binary !== OLD_BINARY.test(seen(l)));
    expect(mismatches).toEqual([]);
    // The set is not all rejects: the old form accepted at least 50 of the lines.
    expect(lines.filter((l) => OLD_BINARY.test(seen(l))).length).toBeGreaterThanOrEqual(50);
  });
});
