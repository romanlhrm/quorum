import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as reviewMain } from "../../src/cli/review.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import { reviewableHunks } from "../../src/domain/diff/hunk-lookup.ts";
import { renderHunkWindow } from "../../src/domain/diff/render-hunk.ts";
import type { LLMProvider } from "../../src/domain/ports/llm-provider.ts";

// Round B14, part b: the runs behind the README's parser sentences. Each input is real git (or GNU diff) output, or a
// hand-edited diff said so in its name, built in test source; a sentence's pin in tests/docs/readme.test.ts quotes it.

let dir: string;
let out: string;
let err: string;
let realOut: typeof process.stdout.write;
let realErr: typeof process.stderr.write;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quorum-readme-parser-"));
  out = "";
  err = "";
  realOut = process.stdout.write;
  realErr = process.stderr.write;
  process.stdout.write = ((s: string | Uint8Array) => ((out += String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => ((err += String(s)), true)) as typeof process.stderr.write;
});

afterEach(() => {
  process.stdout.write = realOut;
  process.stderr.write = realErr;
  rmSync(dir, { recursive: true, force: true });
});

/** The planner plans the first `plan` blocks it is shown (all by default) for security; each reviewer flags `lineAt` of its window's first new line; verifiers uphold. */
const scripted = (plan = Infinity, lineAt = (l: number) => l): LLMProvider => ({
  async complete(req, schema) {
    const blocks = [...req.user.matchAll(/^### file="(.*)" hunkIndex=(\d+)$/gm)].map((m) => ({ file: m[1]!, hunkIndex: Number(m[2]), concerns: ["security"], reason: "x" })).slice(0, plan);
    const line = Number(/^\s*(\d+) [+ ] /m.exec(req.user)?.[1] ?? 1);
    const parsed =
      req.role === "planner"
        ? { items: blocks }
        : req.role === "reviewer"
          ? { findings: [{ lineStart: lineAt(line), lineEnd: lineAt(line), severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] }
          : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
    return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
  },
});
const plansEveryShownHunk = scripted();

/** Run the review entry point on diff text under a scripted provider: the exit code, the status, the counts and the gap lines. */
async function run(text: string, provider: LLMProvider = plansEveryShownHunk) {
  out = "";
  err = "";
  const path = join(dir, "in.diff");
  writeFileSync(path, text);
  const code = await reviewMain([path], {}, { provider });
  const tracePath = /trace written to (\S+)/.exec(err)?.[1];
  if (tracePath !== undefined) rmSync(tracePath, { force: true });
  const gaps = out.split("\n").filter((l) => l.endsWith(": not reviewed"));
  return {
    code,
    status: /\*\*Status:\*\* (\w+)/.exec(out)?.[1],
    hunks: Number(/\*\*Hunks:\*\* (\d+)/.exec(out)?.[1]),
    outside: gaps.flatMap((g) => /(\d+) line\(s\) outside every hunk, first at input line (\d+)/.exec(g)?.slice(1).map(Number) ?? []),
    gaps,
  };
}

const HEAD = "diff --git a/x.ts b/x.ts\nindex 1111111..2222222 100644\n--- a/x.ts\n+++ b/x.ts\n";

describe("README: a gap's count can be too low (round B14, I-B12-2 + I-B12-3)", () => {
  // GNU `diff -u old.sql new.sql` of a file that loses a `--` line and a `- ` line (real output, the two timestamps replaced).
  const gnuDiffU =
    "--- old.sql\t2026-01-01 00:00:00.000000000 +0000\n+++ new.sql\t2026-01-01 00:00:00.000000000 +0000\n@@ -1,4 +1,2 @@\n select 1;\n---\n-- \n select 2;\n";
  test("GNU diff -u of a file that loses `--` and `- ` lines: failed, exit 1, no hunk; 3 lines counted (the two file lines and `@@`), the removed `---` and `-- ` lines not among them", async () => {
    expect(await run(gnuDiffU)).toEqual({ code: 1, status: "failed", hunks: 0, outside: [3, 1], gaps: ["- diff · 3 line(s) outside every hunk, first at input line 1: not reviewed"] });
  });

  // `git diff` of two SQL files, hunk headers whose function text holds a lone carriage return (real git output; the
  // `--- old note` and `+++ more` lines and the bare `---` are removed or added lines that print like separators).
  const loneCrOnly =
    "diff --git a/only.sql b/only.sql\nindex ed993ed..4e424f5 100644\n--- a/only.sql\n+++ b/only.sql\n@@ -5,9 +5,9 @@ CREATE FUNCTION f()\rBEGIN\n   select a3;\n   select a4;\n   select a5;\n--- old note\n---\n-+ plus text\n+-- new note\n+-\n+++ more\n   select 9;\n   select b0;\n   select b1;\n";
  const loneCrSecond =
    "diff --git a/two.sql b/two.sql\nindex 0e46f7a..2389944 100644\n--- a/two.sql\n+++ b/two.sql\n@@ -1,4 +1,4 @@\n-  select first;\n+  select FIRST;\n   select c0;\n   select c1;\n   select c2;\n@@ -14,8 +14,7 @@ CREATE FUNCTION g()\rBEGIN\n   select d3;\n   select d4;\n   select d5;\n---\n-- \n+x\n   select 8;\n   select e0;\n   select e1;\n";
  test("a lone CR in a hunk header's function text, one hunk: failed, exit 1, nothing reviewed; 4 lines counted, the `--- old note` and `+++ more` lines and the bare `---` not among them", async () => {
    expect(await run(loneCrOnly)).toEqual({ code: 1, status: "failed", hunks: 0, outside: [4, 5], gaps: ["- diff · 4 line(s) outside every hunk, first at input line 5: not reviewed"] });
  });
  test("a lone CR in the second hunk's header: partial, exit 0, the first hunk reviewed; 2 lines counted (the header and `+x`), the bare `---` and `-- ` not among them", async () => {
    expect(await run(loneCrSecond)).toEqual({ code: 0, status: "partial", hunks: 1, outside: [2, 11], gaps: ["- diff · 2 line(s) outside every hunk, first at input line 11: not reviewed"] });
  });

  // Hand-edited (not git output): a blank line after the counts, then `---`, `-- `, `+d`, `-e`.
  test("a hand-edited hunk with `---`, `-- `, `+d`, `-e` behind a blank line after its counts: partial, 2 lines counted (`+d`, `-e`), the two separator-like lines not", async () => {
    const r = await run(HEAD + "@@ -1 +1 @@\n-a\n+b\n\n---\n-- \n+d\n-e\n");
    expect(r).toEqual({ code: 0, status: "partial", hunks: 1, outside: [2, 11], gaps: ["- diff · 2 line(s) outside every hunk, first at input line 11: not reviewed"] });
  });
  test("past a hunk's counts, `--- x` and `+++ y` are counted: the exception is for a section whose first hunk header was not read", async () => {
    const r = await run(HEAD + "@@ -1 +1 @@\n-a\n+b\n\n--- x\n+++ y\n+d\n");
    expect({ status: r.status, outside: r.outside }).toEqual({ status: "partial", outside: [3, 9] });
  });
});

describe("README: what a real output pays for the lines outside every hunk (round B14, C13-I-3, I-B12-1, I-B12-7)", () => {
  // The cost sentence says real git output CAN pay, then two sentences true by construction: the outside gap takes no
  // hunk out of the review, and a run that lists one is never `success`. Each file below is a real git output.
  const costs = [
    "format-patch-series", // a format-patch mail whose body holds a line that is not indented
    "git-log-p-format-B", // git log -p --format=%B
    "git-diff-submodule-log", // --submodule=log
    "git-diff-submodule-diff", // --submodule=diff
    "git-diff-config-submodule-log", // the config diff.submodule=log
    "git-show-annotated-tag", // git show of an annotated tag (I-B12-1): its message is not indented
    "git-log-p-numstat", // an option that adds text at column 0 (I-B12-7)
  ];
  for (const name of costs) {
    test(`${name}: an outside gap, the same hunks shown with it ignored, every shown hunk planned and reviewed, status partial`, async () => {
      const text = readFileSync(`tests/fixtures/git/${name}.diff`, "utf8");
      const d = parseDiff(text);
      const key = (s: Array<{ file: string; hunkIndex: number }>) => s.map((h) => `${h.file}#${h.hunkIndex}`);
      const shown = key(reviewableHunks(d).shown);
      expect(d.unplaced.length).toBeGreaterThan(0);
      expect(shown.length).toBeGreaterThan(0);
      expect(key(reviewableHunks({ ...d, unplaced: [] }).shown)).toEqual(shown);
      const r = await run(text);
      expect({ code: r.code, status: r.status, planned: /Reviewed (\d+) of (\d+) planned tasks/.exec(out)?.slice(1).map(Number), outsideGaps: r.outside.length / 2 }).toEqual({ code: 0, status: "partial", planned: [shown.length, shown.length], outsideGaps: 1 });
    });
  }
  test("a format-patch series whose message holds a hunk header at column 0 pays no outside gap: the sentence says can, and its cost is another one (a hunk read from the message)", () => {
    const d = parseDiff(readFileSync("tests/fixtures/git/format-patch-series-message-hunk-header.diff", "utf8"));
    expect(d.unplaced).toEqual([]);
  });
  test("every committed real git output: a run that lists an outside gap is never success, and the gap takes no shown hunk out", async () => {
    const dirName = "tests/fixtures/git";
    const files = new Bun.Glob("*.diff").scanSync(dirName);
    let checked = 0;
    for (const f of [...files].sort()) {
      const d = parseDiff(readFileSync(`${dirName}/${f}`, "utf8"));
      if (d.unplaced.length === 0) continue;
      const shown = reviewableHunks(d).shown.map((h) => `${h.file}#${h.hunkIndex}`);
      expect({ f, same: reviewableHunks({ ...d, unplaced: [] }).shown.map((h) => `${h.file}#${h.hunkIndex}`) }).toEqual({ f, same: shown });
      const r = await run(readFileSync(`${dirName}/${f}`, "utf8"));
      expect({ f, notSuccess: r.status !== "success" }).toEqual({ f, notSuccess: true });
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(20);
  });
});

describe("README: a column-0 hunk header that is a message's first line, and an indicator set to a space (round B14, I-B12-4, I-B12-5)", () => {
  // `git log -p --format=%B` over two commits; the older commit's message is `@@ -1,2 +1,2 @@`, a blank line, then prose.
  const prose =
    "Change b\n\n\ndiff --git a/b.ts b/b.ts\nindex b85663f..2021030 100644\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-export const b = 1;\n+export const b = 2;\n@@ -1,2 +1,2 @@\n\nSome prose after the header line.\n\n\ndiff --git a/q.ts b/q.ts\nindex 6fe3e3e..1e0d9e5 100644\n--- a/q.ts\n+++ b/q.ts\n@@ -1 +1 @@\n-export const q = 1;\n+export const q = 2;\n";
  test("the message lines after it are prose: the whole section is listed and not reviewed (b.ts, both hunks), the other section is reviewed, partial", async () => {
    const r = await run(prose);
    expect({ code: r.code, status: r.status, planned: /Reviewed (\d+) of (\d+) planned tasks/.exec(out)?.slice(1).map(Number), gaps: r.gaps }).toEqual({
      code: 0,
      status: "partial",
      planned: [1, 1],
      gaps: [
        "- diff · 1 line(s) outside every hunk, first at input line 1: not reviewed",
        "- diff on b.ts · 2 line(s) not in the form git prints, first at input line 11 (section 1, hunk 0): not reviewed",
        "- diff on b.ts · 2 line(s) not in the form git prints, first at input line 11 (section 1, hunk 1): not reviewed",
      ],
    });
  });

  // `git show --format= --output-indicator-new=' '` of a commit that only adds lines: every line of the hunk starts with a space.
  const addOnly = "diff --git a/add.ts b/add.ts\nindex cc798ff..eaffb8e 100644\n--- a/add.ts\n+++ b/add.ts\n@@ -1 +1,3 @@\n export const a = 1;\n export const a2 = 2;\n export const a3 = 3;\n";
  test("an add-only hunk with every line read as context is left with no changed line: its section is listed and the run is failed, exit 1", async () => {
    const r = await run(addOnly);
    expect({ code: r.code, status: r.status, gaps: r.gaps }).toEqual({ code: 1, status: "failed", gaps: ["- diff on add.ts · 1 line(s) not in the form git prints, first at input line 5 (section 1, hunk 0): not reviewed"] });
  });
});

describe("README: what ends a hunk that stops short of its counts (round B14, D1-m-5)", () => {
  const SECOND_SECTION = "diff --git a/y.ts b/y.ts\nindex 1111111..2222222 100644\n--- a/y.ts\n+++ b/y.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const short = HEAD + "@@ -1,3 +1,3 @@\n-a\n+b\n"; // a hunk whose header counts 3 lines and holds 2
  test("a hunk header ends it: no gap, success, both hunks reviewed", async () => {
    const r = await run(short + "@@ -9 +9 @@\n-c\n+d\n");
    expect({ code: r.code, status: r.status, planned: /Reviewed (\d+) of (\d+) planned tasks/.exec(out)?.slice(1).map(Number), gaps: r.gaps }).toEqual({ code: 0, status: "success", planned: [2, 2], gaps: [] });
  });
  test("a `diff --git` line ends it: no gap, success, both sections reviewed", async () => {
    const r = await run(short + SECOND_SECTION);
    expect({ code: r.code, status: r.status, planned: /Reviewed (\d+) of (\d+) planned tasks/.exec(out)?.slice(1).map(Number), gaps: r.gaps }).toEqual({ code: 0, status: "success", planned: [2, 2], gaps: [] });
  });
  test("any other line that is not a diff line ends it and lists the whole section: nothing reviewed here, failed, exit 1", async () => {
    const r = await run(short + "junk\n");
    expect({ code: r.code, status: r.status, gaps: r.gaps }).toEqual({ code: 1, status: "failed", gaps: ["- diff on x.ts · 1 line(s) not in the form git prints, first at input line 8 (section 1, hunk 0): not reviewed"] });
  });
});

describe("README: a finding that cites only lines outside its hunk (round B14, D1-m-4)", () => {
  // The same run as the "every finding rejected as outside its hunk" test in tests/cli/review.test.ts, read through the report.
  const text = "diff --git a/partial.ts b/partial.ts\n--- a/partial.ts\n+++ b/partial.ts\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 1;\n+const b = 2;\n";
  test("line 900 of a 2-line hunk: rejected, listed under Coverage gaps as `finding rejected`, the run is partial and exits 0", async () => {
    const r = await run(text, scripted(Infinity, () => 900));
    expect({ code: r.code, status: r.status, section: out.includes("## Coverage gaps (1)"), line: out.split("\n").filter((l) => l.includes("finding rejected")) }).toEqual({
      code: 0,
      status: "partial",
      section: true,
      line: ['- finding (security) on partial.ts · finding rejected: "t" cites lines 900-900, outside hunk 0'],
    });
  });
  test("a deleted file's hunk has no new line: its finding is rejected, listed as `finding rejected`, and the run is partial; the modified file beside it is reported (C14d-m-6)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-deleted-file.diff", "utf8"));
    expect({ code: r.code, status: r.status, printed: printedLocations(), line: out.split("\n").filter((l) => l.includes("finding rejected")) }).toEqual({
      code: 0,
      status: "partial",
      printed: ["keep.ts:1"],
      line: ['- finding (security) on gone.ts · finding rejected: "t" cites lines 1-1, outside hunk 0'],
    });
  });
  test("a finding that starts in the hunk and runs past it is cut to the hunk, not rejected: success", async () => {
    const provider = scripted();
    const spanning: LLMProvider = { complete: (req, schema) => (req.role === "reviewer" ? provider.complete({ ...req, role: "reviewer" }, schema).then((r) => ({ ...r, parsed: schema.parse({ findings: [{ lineStart: 1, lineEnd: 900, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] }) })) : provider.complete(req, schema)) };
    const r = await run(text, spanning);
    expect({ code: r.code, status: r.status, rejected: out.includes("finding rejected") }).toEqual({ code: 0, status: "success", rejected: false });
  });
});

/** The locations (`file:line`) of the findings the last run printed. */
const printedLocations = (): string[] => out.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.split(" · ")[1]!);

describe("README: a path git prints in quotes (round B14, D1-m-2)", () => {
  test("`git log -p --numstat` of a file named with a non-ASCII letter: the finding prints on git's quoted path, quotes and `b/` prefix included", async () => {
    await run(readFileSync("tests/fixtures/git/git-log-p-numstat.diff", "utf8"));
    expect(printedLocations()).toContain('"b/caf\\303\\251.ts":1');
  });
});

describe("README: a planner that leaves out one hunk of several (round B14, D1-m-1)", () => {
  const twoHunks = HEAD + "@@ -1 +1 @@\n-a\n+b\n@@ -20 +20 @@\n-c\n+d\n";
  test("it plans one of two: success, exit 0; the status line shows 2 hunks and 1 planned task; the report names no gap and not the hunk left out", async () => {
    const r = await run(twoHunks, scripted(1));
    expect({ code: r.code, status: r.status, line: out.split("\n").find((l) => l.startsWith("**Status:**")), gaps: out.includes("Coverage gaps"), printed: printedLocations() }).toEqual({
      code: 0,
      status: "success",
      line: "**Status:** success · **Files:** 1 · **Hunks:** 2 · Reviewed 1 of 1 planned tasks",
      gaps: false,
      printed: ["x.ts:1"],
    });
    expect(out).not.toMatch(/\b20\b/);
  });
  test("two concerns on one of two hunks: each concern is a task, so the status line reads 2 of 2 planned tasks while the second hunk has none (C14d-m-3)", async () => {
    const base = scripted();
    const twoConcernsOnFirst: LLMProvider = {
      complete: (req, schema) => {
        if (req.role !== "planner") return base.complete(req, schema);
        const parsed = { items: [{ file: "x.ts", hunkIndex: 0, concerns: ["security", "correctness"], reason: "x" }] };
        return Promise.resolve({ parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" });
      },
    };
    const r = await run(twoHunks, twoConcernsOnFirst);
    expect({ code: r.code, status: r.status, line: out.split("\n").find((l) => l.startsWith("**Status:**")), gaps: out.includes("Coverage gaps"), printed: [...new Set(printedLocations())] }).toEqual({
      code: 0,
      status: "success",
      line: "**Status:** success · **Files:** 1 · **Hunks:** 2 · Reviewed 2 of 2 planned tasks",
      gaps: false,
      printed: ["x.ts:1"],
    });
    expect(out).not.toMatch(/\b20\b/);
  });
});

describe("README: the options of git diff the parser reads, and the limit with no prefixes (round B14, D1-m-3)", () => {
  // Each flag is named for the committed real git output made with it. A section the parser cannot read, or a hunk it
  // refuses, would show as a gap other than a binary section (a repeated path comes from the several sections of one file).
  const flags: Array<[string, string]> = [
    ["-U<n>", "git-diff-U0"],
    ["-W", "git-diff-function-context"],
    ["-w", "git-diff-ignore-all-space"],
    ["-b", "git-diff-ignore-space-change-blank-lines"],
    ["-B", "git-diff-B-rewrite"],
    ["-C", "git-diff-copy-break"],
    ["--stat", "git-diff-stat-p"],
    ["--binary", "git-diff-binary"],
  ];
  for (const [flag, name] of flags) {
    test(`git diff ${flag} (${name}): every line placed, no section or hunk refused but a binary one`, () => {
      const d = parseDiff(readFileSync(`tests/fixtures/git/${name}.diff`, "utf8"));
      const { shown, gaps } = reviewableHunks(d);
      expect({ unplaced: d.unplaced, shown: shown.length > 0, gaps: gaps.filter((g) => !g.reason.startsWith("binary file ")) }).toEqual({ unplaced: [], shown: true, gaps: [] });
    });
  }
  test("git diff -R: the changed file is reviewed on its path and a binary section is listed with no path", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-R-binary.diff", "utf8"));
    expect({ code: r.code, status: r.status, printed: printedLocations(), gaps: r.gaps }).toEqual({ code: 0, status: "partial", printed: ["f.ts:1"], gaps: ["- diff · binary file (section 2): not reviewed"] });
  });
  test("git diff -R: a renamed binary is listed with its path, beside the binary that is not a rename and has none (C14d-I-1)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-R-binary-rename.diff", "utf8"));
    expect({ code: r.code, status: r.status, printed: printedLocations(), gaps: r.gaps }).toEqual({ code: 0, status: "partial", printed: ["f.ts:1"], gaps: ["- diff on old.bin · binary file (section 2): not reviewed"] });
  });
  test("git diff --stat alone prints no hunk: exit 1, no report, one line on stderr; with -p it is read (C14d-m-2)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-stat-only.diff", "utf8"));
    expect({ code: r.code, out, err }).toEqual({ code: 1, out: "", err: "no reviewable hunk found in the input\n" });
  });
  test("git diff <blob> <blob> and git diff --no-index: default-format output, read: success, the finding on the path git printed", async () => {
    for (const [name, printed] of [["git-diff-two-blobs-x-and-a-x", "a/x.ts:1"], ["git-diff-no-index-dir1-dir2", "dir2/f.ts:1"]] as const) {
      const r = await run(readFileSync(`tests/fixtures/git/${name}.diff`, "utf8"));
      expect({ name, code: r.code, status: r.status, printed: printedLocations() }).toEqual({ name, code: 0, status: "success", printed: [printed] });
    }
  });
  test("with no prefixes (git diff --no-prefix, or the config diff.noprefix): a file under a top-level a/ folder is reported without it, and a second section on that shorter path is listed as a repeat and not reviewed", async () => {
    let r = await run(readFileSync("tests/fixtures/git/git-diff-no-prefix-top-level-a.diff", "utf8"));
    expect({ status: r.status, printed: printedLocations() }).toEqual({ status: "success", printed: ["x.ts:1"] });
    r = await run(readFileSync("tests/fixtures/git/git-diff-no-prefix-top-level-a-and-root.diff", "utf8"));
    expect({ status: r.status, printed: printedLocations(), gaps: r.gaps }).toEqual({ status: "partial", printed: ["x.ts:1"], gaps: ["- diff on x.ts · repeats path x.ts of an earlier section (section 2, hunk 0): not reviewed"] });
  });
  test("with no prefixes, a/x.ts, b/x.ts and x.ts all come out as x.ts: each later section is listed as a repeat (C14d-m-1)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-no-prefix-three-x.diff", "utf8"));
    expect({ status: r.status, printed: printedLocations(), gaps: r.gaps }).toEqual({
      status: "partial",
      printed: ["x.ts:1"],
      gaps: ["- diff on x.ts · repeats path x.ts of an earlier section (section 2, hunk 0): not reviewed", "- diff on x.ts · repeats path x.ts of an earlier section (section 3, hunk 0): not reviewed"],
    });
  });
  test("with the default flags, a binary file renamed from r.bin to a/r.bin is listed as r.bin: the folder is lost (C14d-m-1)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-binary-rename-into-a.diff", "utf8"));
    expect({ code: r.code, status: r.status, gaps: r.gaps }).toEqual({ code: 1, status: "failed", gaps: ["- diff on r.bin · binary file (section 1): not reviewed"] });
  });
  test("a path git prints in quotes (default flags): the modified file keeps `b/`, the deleted file keeps `a/`, a binary section is listed with no path, and a renamed binary with its quoted path, its folder `a/` kept (C14d-I-2, C14d-m-1)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-quoted-paths.diff", "utf8"));
    // The deleted file's hunk has no new line, so its finding is rejected (see the finding-rejected sentence): its path shows on that gap.
    expect({ code: r.code, status: r.status, printed: printedLocations(), rejected: out.split("\n").filter((l) => l.includes("finding rejected")), gaps: r.gaps }).toEqual({
      code: 0,
      status: "partial",
      printed: ['"b/caf\\303\\251.ts":1'],
      rejected: ['- finding (security) on "a/caf\\303\\251rm.ts" · finding rejected: "t" cites lines 1-1, outside hunk 0'],
      gaps: ['- diff on "a/caf\\303\\251u.bin" · binary file (section 1): not reviewed', "- diff · binary file (section 2): not reviewed", '- diff on "caf\\303\\251t.bin" · binary file (section 5): not reviewed'],
    });
  });
  test("with diff.mnemonicPrefix, git prints i/ and w/ and the path is reported with the prefix: w/x.ts (C14-O-5)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-mnemonic-prefix.diff", "utf8"));
    expect({ code: r.code, status: r.status, printed: printedLocations() }).toEqual({ code: 0, status: "success", printed: ["w/x.ts:1"] });
  });
  test("a binary whose unquoted name holds a space, default flags: listed with no path, the text file beside it reviewed (B15 part d, C15d-O-1)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-binary-name-with-space.diff", "utf8"));
    expect({ code: r.code, status: r.status, printed: printedLocations(), gaps: r.gaps }).toEqual({ code: 0, status: "partial", printed: ["x.ts:1"], gaps: ["- diff · binary file (section 1): not reviewed"] });
  });
  test("with diff.mnemonicPrefix (git diff HEAD): a binary that is not a rename is listed with no path, a binary rename without the prefix w/, the text file with w/ (B15 part d, C15d-N-I-1)", async () => {
    const r = await run(readFileSync("tests/fixtures/git/git-diff-mnemonic-prefix-binary.diff", "utf8"));
    expect({ code: r.code, status: r.status, printed: printedLocations(), gaps: r.gaps }).toEqual({
      code: 0,
      status: "partial",
      printed: ["w/x.ts:1"],
      gaps: ["- diff · binary file (section 1): not reviewed", "- diff on rb2.bin · binary file (section 2): not reviewed"],
    });
  });
});

describe("README: the path a file with hunks is reported under, over every committed real git diff (round B15, part d)", () => {
  // The rule as the README states it, computed from the raw text by code that shares nothing with the parser.
  type Section = { head: string; minus: string | null; plus: string | null; hunks: number };
  function sectionsOf(raw: string): Section[] {
    const sections: Section[] = [];
    let cur: Section | null = null;
    let oldLeft = 0;
    let newLeft = 0;
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    for (const l of text.split("\n").map((x) => (x.endsWith("\r") ? x.slice(0, -1) : x))) {
      if (oldLeft > 0 || newLeft > 0) {
        if (l.startsWith("\\")) continue;
        if (l.startsWith("-")) { oldLeft--; continue; }
        if (l.startsWith("+")) { newLeft--; continue; }
        if (l.startsWith(" ") || l === "") { oldLeft--; newLeft--; continue; }
        oldLeft = newLeft = 0;
      }
      if (l.startsWith("diff --git ")) { cur = { head: l, minus: null, plus: null, hunks: 0 }; sections.push(cur); continue; }
      if (cur === null) continue;
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
      if (m) { cur.hunks++; oldLeft = m[1] === undefined ? 1 : Number(m[1]); newLeft = m[2] === undefined ? 1 : Number(m[2]); continue; }
      if (cur.hunks === 0) {
        if (l.startsWith("--- ")) cur.minus = l.slice(4);
        else if (l.startsWith("+++ ")) cur.plus = l.slice(4);
      }
    }
    return sections;
  }
  const side = (p: string | null): string | null => {
    if (p === null) return null;
    const t = p.trim();
    if (t === "/dev/null") return null;
    return t.startsWith("a/") || t.startsWith("b/") ? t.slice(2) : t;
  };
  const ruled = (s: Section): string | null => side(s.plus) ?? side(s.minus);

  test("each section with hunks is reported under the path on its +++ line (--- when +++ is /dev/null), trimmed, a leading a/ or b/ dropped unless quoted; each form occurs in the fixtures", () => {
    const seen = { quoted: 0, deleted: 0, otherPrefix: 0, noPrefix: 0, sections: 0 };
    const wrong: string[] = [];
    for (const name of readdirSync("tests/fixtures/git").filter((n) => n.endsWith(".diff"))) {
      const raw = readFileSync(`tests/fixtures/git/${name}`, "utf8");
      const d = parseDiff(raw);
      const secs = sectionsOf(raw);
      expect({ name, sections: d.files.length }).toEqual({ name, sections: secs.length });
      secs.forEach((s, i) => {
        const f = d.files[i]!;
        if (s.hunks === 0 || f.hunks.length === 0) return;
        seen.sections++;
        const want = ruled(s);
        if ((f.newPath ?? f.oldPath) !== want) wrong.push(`${name} section ${i + 1}: want ${JSON.stringify(want)} got ${JSON.stringify(f.newPath ?? f.oldPath)}`);
        const halves = /^diff --git (\S+) (\S+)$/.exec(s.head);
        if (want?.startsWith('"')) seen.quoted++;
        if (side(s.plus) === null) seen.deleted++;
        if (halves !== null && halves[1] === halves[2]) seen.noPrefix++;
        else if (want !== null && halves !== null && !/^"?[ab]\//.test(halves[1]!) && !/^"?[ab]\//.test(halves[2]!)) seen.otherPrefix++;
      });
    }
    expect(wrong).toEqual([]);
    expect(seen.sections).toBeGreaterThan(20);
    expect(seen.quoted).toBeGreaterThan(0);
    expect(seen.deleted).toBeGreaterThan(0);
    expect(seen.otherPrefix).toBeGreaterThan(0);
    expect(seen.noPrefix).toBeGreaterThan(0);
  });
});

describe("README: the review command applies the keep rule's threshold, 0.6 (F1-7)", () => {
  const upheldAt = (confidence: number): LLMProvider => {
    const base = scripted();
    return {
      complete: (req, schema) => {
        if (req.role !== "verifier") return base.complete(req, schema);
        const parsed = { outcome: "upheld", confidence, reasoning: "r" };
        return Promise.resolve({ parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" });
      },
    };
  };
  const oneHunk = HEAD + "@@ -1 +1 @@\n-a\n+b\n";
  test("a high finding upheld at 0.6 is kept, by `verifier, high-severity`; at 0.59 it is dropped and listed under the threshold heading, with no `_Kept by` line", async () => {
    await run(oneHunk, upheldAt(0.6));
    expect({ kept: out.split("\n").filter((l) => l.startsWith("_Kept by verifier, high-severity")).length, below: out.includes("Upheld below the confidence threshold") }).toEqual({ kept: 1, below: false });
    await run(oneHunk, upheldAt(0.59));
    expect({ keptBy: out.includes("_Kept by"), below: out.includes("Upheld below the confidence threshold") }).toEqual({ keptBy: false, below: true });
  });
});

describe("README: the trace record of a failed node (round B14, BI5-B3)", () => {
  test("a reviewer that throws: its record has status failed, no model, no token counts; the nodes that answered record both", async () => {
    let reviewers = 0;
    const base = scripted();
    const provider: LLMProvider = {
      complete(req, schema) {
        if (req.role === "reviewer" && reviewers++ === 0) throw new Error("down");
        if (req.role === "planner") {
          const parsed = { items: [{ file: "f.ts", hunkIndex: 0, concerns: ["security", "correctness"], reason: "x" }] };
          return Promise.resolve({ parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" });
        }
        return base.complete(req, schema);
      },
    };
    const path = join(dir, "in.diff");
    writeFileSync(path, "diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n@@ -0,0 +1,1 @@\n+const a = 1;\n");
    const code = await reviewMain([path], {}, { provider });
    const tracePath = /trace written to (\S+)/.exec(err)?.[1]!;
    const records = readFileSync(tracePath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; status: string; model: string | null; tokens: unknown });
    rmSync(tracePath, { force: true });
    expect(code).toBe(0);
    expect(records.filter((r) => r.type === "reviewer").map((r) => ({ status: r.status, model: r.model, tokens: r.tokens }))).toEqual([
      { status: "failed", model: null, tokens: null },
      { status: "success", model: "m", tokens: { input: 1, output: 1 } },
    ]);
    expect(records.filter((r) => r.type !== "reviewer" && r.type !== "aggregator").every((r) => r.model === "m" && r.tokens !== null)).toBe(true);
  });
});

describe("README: the `-- ` line that ends a format-patch mail is read as a removed line of the hunk it follows (round B16, B16-3)", () => {
  test("format-patch-nonascii-subject: the only hunk's last line is a removed line with content `- `; format-patch-no-body-binary: no file has a hunk and the gaps are the four binary ones", () => {
    expect(readFileSync("README.md", "utf8")).toContain("The `-- ` line that ends a `git format-patch` mail is such a line when it comes directly after a hunk's last line: it is then read as one more removed line of that hunk, not as a separator. With git's default signature, the hunk goes to the models with one line that is not in the change, and no gap is listed. `git format-patch --no-signature` prints no such line.");
    const d = parseDiff(readFileSync("tests/fixtures/git/format-patch-nonascii-subject.diff", "utf8"));
    expect(d.files.length).toBe(1);
    expect(d.files[0]!.hunks.length).toBe(1);
    const last = d.files[0]!.hunks[0]!.lines.at(-1)!;
    expect({ kind: last.kind, content: last.content }).toEqual({ kind: "del", content: "- " });
    const b = parseDiff(readFileSync("tests/fixtures/git/format-patch-no-body-binary.diff", "utf8"));
    expect(b.files.map((f) => f.hunks.length)).toEqual([0, 0, 0, 0]);
    expect(reviewableHunks(b).gaps.map((g) => g.reason)).toEqual([1, 2, 3, 4].map((n) => `binary file (section ${n}): not reviewed`));
  });

  test("the reviewer of that hunk is sent the line: its window ends with `   · - - `", () => {
    const d = parseDiff(readFileSync("tests/fixtures/git/format-patch-nonascii-subject.diff", "utf8"));
    const file = d.files[0]!;
    expect(renderHunkWindow(file.newPath ?? "", file.hunks[0]!).split("\n").at(-1)).toBe("   · - - ");
  });

  test("the planner's, the reviewer's and the verifier's request each hold the line `   · - - `, and the run lists no gap (F1-2)", async () => {
    const seen: Array<{ role: string; user: string }> = [];
    const recording: LLMProvider = { complete: (req, schema) => (seen.push({ role: req.role, user: req.user }), plansEveryShownHunk.complete(req, schema)) };
    const r = await run(readFileSync("tests/fixtures/git/format-patch-nonascii-subject.diff", "utf8"), recording);
    expect(r.gaps).toEqual([]);
    for (const role of ["planner", "reviewer", "verifier"]) {
      const asked = seen.filter((s) => s.role === role);
      expect({ role, asked: asked.length > 0, holds: asked.every((s) => s.user.split("\n").includes("   · - - ")) }).toEqual({ role, asked: true, holds: true });
    }
  });

  test("format-patch-no-signature: no line equals `-- `, one file, one hunk ending on an added line, header counts met, no gap", () => {
    const text = readFileSync("tests/fixtures/git/format-patch-no-signature.diff", "utf8");
    expect(text.split("\n").filter((l) => l === "-- ")).toEqual([]);
    const d = parseDiff(text);
    expect(d.files.length).toBe(1);
    expect(d.files[0]!.hunks.length).toBe(1);
    const h = d.files[0]!.hunks[0]!;
    const last = h.lines.at(-1)!;
    expect({ kind: last.kind, content: last.content }).toEqual({ kind: "add", content: "z" });
    expect(h.matchesHeader).toBe(true);
    expect(reviewableHunks(d).gaps).toEqual([]);
  });
});

describe("real git output whose lines outside every hunk are forms on the parser's list (round B14, D1-I-3)", () => {
  for (const name of ["git-log-p-notes", "format-patch-nonascii-subject", "git-show-annotated-tag-empty-message"]) {
    test(`${name}: success, one hunk, no gap, the finding on f.ts:1`, async () => {
      const r = await run(readFileSync(`tests/fixtures/git/${name}.diff`, "utf8"));
      expect({ code: r.code, status: r.status, hunks: r.hunks, gaps: r.gaps, printed: printedLocations() }).toEqual({ code: 0, status: "success", hunks: 1, gaps: [], printed: ["f.ts:1"] });
    });
  }
});
