import type { Diff, DiffFile, DiffLine, FileStatus, Hunk } from "./diff.types.ts";

const FILE_HEADER = /^diff --git /;
const GIT_PATHS = /^diff --git a\/(\S+) b\/(\S+)$/;
// The trailing text is the function line git copies in, which may hold U+2028 or U+2029; a lone CR there is no header.
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\r]*)$/;
// The git extended header lines the header loop below does not act on.
const GIT_HEADER = /^(?:old mode|new mode|index|similarity index|dissimilarity index|copy from|copy to) /;
// A hunk header of any format (unified, combined, context), behind indentation, `> ` quoting, a graph or colour codes.
const HUNK_LIKE = /^(?:[\s>|]|\u001b\[[\d;]*m)*(?:@@+ -|\*{3} \d+(?:,\d+)? \*{4})/;
// The patch body git prints after `GIT binary patch`: `literal N`, `delta N`, and base85 lines.
const BINARY_BODY = /^(?:(?:literal|delta) \d+|[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]+)$/;
// The text git itself prints outside file sections in its default formats (git log -p, git show, git format-patch):
// an indented line (a message, a diffstat, a continuation), a commit or tag header, a mail header, the `---` and
// `-- ` separators, a version line, and a one-line commit header.
const BETWEEN = /^(?:[ \t]|commit [0-9a-f]{7,}|Merge: |Author: |AuthorDate: |Commit: |CommitDate: |Date: |tag |Tagger: |Notes|Reflog|From [0-9a-f]{40} |From: |Subject: |To: |Cc: |Message-I[dD]: |In-Reply-To: |References: |MIME-Version: |Content-|X-|---$|-- $|\d+\.\d+[.\w]*(?: \(Apple Git-[\d.]+\))?$|[0-9a-f]{7,40} )/;

/**
 * The one test for text outside every hunk: the line holds U+0000 (text that is not UTF-8, such as UTF-16 appended
 * by a shell redirect), looks like a hunk header, or, cut at each carriage return the trailing-CR strip left
 * (lone-CR text), a piece of it starts with `diff --git` or looks like a hunk header. Past those, a non-blank line
 * is unread unless it is text git itself prints there (`BETWEEN`).
 */
function unreadShape(line: string): boolean {
  if (line.includes("\u0000") || line.split("\r").some((piece) => FILE_HEADER.test(piece) || HUNK_LIKE.test(piece))) return true;
  return line.trim() !== "" && !BETWEEN.test(line);
}

/**
 * The prefixes git printed around one path on a `diff --git` line: `a/P b/P`, or `b/P a/P` with `-R`.
 * Null when the line does not show them. With `--no-prefix` it shows them only for a rename or copy from `a/P` to
 * `b/P`, whose paths the rename or copy lines give.
 */
function gitPrefixes(line: string): { old: "a/" | "b/"; new: "a/" | "b/" } | null {
  const rest = line.slice("diff --git ".length);
  const p = rest.slice(2, 2 + (rest.length - 5) / 2);
  if (p === "") return null;
  if (rest === `a/${p} b/${p}`) return { old: "a/", new: "b/" };
  if (rest === `b/${p} a/${p}`) return { old: "b/", new: "a/" };
  return null;
}

/** A `---` or `+++` path: `/dev/null` is null; the side's prefix is dropped only when git printed prefixes. */
function sidePath(raw: string, prefix: "a/" | "b/" | null): string | null {
  const path = raw.trim();
  if (path === "/dev/null") return null;
  return prefix !== null && path.startsWith(prefix) ? path.slice(2) : path;
}

/**
 * Parse a single unified `git diff` string into the bounded Diff model.
 * Pure: no fs, no working tree, no network.
 */
export function parseDiff(raw: string): Diff {
  const lines = raw.replace(/^\uFEFF/, "").split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.at(-1) === "") lines.pop(); // the "" after a final newline is not a line of the diff
  const files: DiffFile[] = [];
  const unplaced: number[] = [];
  const loneCr: number[] = [];

  let i = 0;
  while (i < lines.length) {
    if (!FILE_HEADER.test(lines[i]!)) {
      if (unreadShape(lines[i]!)) unplaced.push(i + 1);
      i++;
      continue;
    }
    // A CR left after the trailing-CR strip: this section's lines end in a lone CR, so all of it is this one line.
    if (lines[i]!.includes("\r")) loneCr.push(i + 1);
    const { file, next, outside } = parseFile(lines, i);
    files.push(file);
    for (const n of outside) unplaced.push(n);
    i = next;
  }

  return { files, unplaced, loneCr };
}

function parseFile(lines: string[], start: number): { file: DiffFile; next: number; outside: number[] } {
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let status: FileStatus = "modified";
  let binary = false;
  let binaryBody = false; // after a `GIT binary patch` line, until a line that is not of its body
  const hunks: Hunk[] = [];
  const unplaced: number[] = [];
  // Lines read as nothing since the last header or hunk line: inside this section when a hunk
  // header follows them, else text between sections (a commit header, a mail, a trailer).
  let pending: number[] = [];

  // Seed paths from the `diff --git a/X b/Y` line (the only source for binary
  // files, which carry no ---/+++). Assumes unquoted, space-free paths; the
  // ---/+++ and rename lines below override with the authoritative value
  // (e.g. /dev/null for an add/delete).
  const prefixes = gitPrefixes(lines[start]!);
  let named = false; // a rename or copy line gave the paths: git never prefixes those
  const gitPaths = GIT_PATHS.exec(lines[start]!);
  if (gitPaths) {
    oldPath = gitPaths[1]!;
    newPath = gitPaths[2]!;
  }

  let i = start + 1; // skip the `diff --git` line itself
  // Header section: everything up to the first hunk or the next file.
  while (i < lines.length) {
    const line = lines[i]!;
    if (FILE_HEADER.test(line) || HUNK_HEADER.test(line)) break;

    if (line.startsWith("new file mode")) status = "added";
    else if (line.startsWith("deleted file mode")) status = "deleted";
    else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      if (line.startsWith("rename")) status = "renamed";
      oldPath = line.slice(line.indexOf(" from ") + 6).trim();
      named = true;
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      if (line.startsWith("rename")) status = "renamed";
      newPath = line.slice(line.indexOf(" to ") + 4).trim();
      named = true;
    } else if (line.startsWith("--- ")) {
      const p = sidePath(line.slice(4), prefixes?.old ?? null);
      if (!named || p === null) oldPath = p;
    } else if (line.startsWith("+++ ")) {
      const p = sidePath(line.slice(4), prefixes?.new ?? null);
      if (!named || p === null) newPath = p;
    }
    else if (/^Binary files .* and .* differ$/s.test(line)) binary = true;
    else if (line === "GIT binary patch") binary = binaryBody = true;
    else if (binaryBody && (line.trim() === "" || BINARY_BODY.test(line))) binaryBody = true;
    else if (line.trim() !== "" && !GIT_HEADER.test(line)) {
      binaryBody = false;
      pending.push(i + 1);
    }
    // Lone-CR text that starts with a header line is read as nothing too, after the header is read from it.
    if (line.includes("\r") && pending.at(-1) !== i + 1) pending.push(i + 1);

    i++;
  }

  // Hunk section.
  while (i < lines.length) {
    const line = lines[i]!;
    if (FILE_HEADER.test(line)) break;
    const m = HUNK_HEADER.exec(line);
    if (!m) {
      if (line.trim() !== "") pending.push(i + 1);
      i++;
      continue;
    }
    for (const n of pending) unplaced.push(n);
    pending = [];
    const { hunk, next, cut } = parseHunk(lines, i, m);
    hunks.push(hunk);
    // Git never prints a text hunk with no + and no - line (a word diff of an indented block reads as one): refuse.
    if (!hunk.lines.some((l) => l.kind !== "context")) unplaced.push(i + 1);
    if (cut) unplaced.push(next + 1);
    i = cut ? next + 1 : next;
  }

  const outside = pending.filter((n) => unreadShape(lines[n - 1]!));
  return { file: { oldPath, newPath, status, binary, hunks, unplaced }, next: i, outside };
}

function parseHunk(lines: string[], start: number, header: RegExpExecArray): { hunk: Hunk; next: number; cut: boolean } {
  const oldStart = Number(header[1]);
  const oldLines = header[2] === undefined ? 1 : Number(header[2]);
  const newStart = Number(header[3]);
  const newLines = header[4] === undefined ? 1 : Number(header[4]);

  const body: DiffLine[] = [];
  let oldCursor = oldStart;
  let newCursor = newStart;
  let cut = false; // a line that is no diff line ended the body while a count was still open

  let i = start + 1;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (FILE_HEADER.test(line) || HUNK_HEADER.test(line)) break;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"

    // An empty line while both counts are open is an empty context line that lost its space
    // (diff.suppressBlankEmpty, an editor trimming trailing spaces), as `git apply` reads it.
    const open = oldCursor - oldStart < oldLines && newCursor - newStart < newLines;
    const marker = line === "" && open ? " " : line[0];
    const content = line.slice(1);
    if (marker === "+") {
      body.push({ kind: "add", content, oldLineNo: null, newLineNo: newCursor++ });
    } else if (marker === "-") {
      body.push({ kind: "del", content, oldLineNo: oldCursor++, newLineNo: null });
    } else if (marker === " ") {
      body.push({ kind: "context", content, oldLineNo: oldCursor++, newLineNo: newCursor++ });
    } else {
      cut = oldCursor - oldStart < oldLines || newCursor - newStart < newLines;
      break; // blank/non-diff line terminates the hunk body
    }
  }

  return {
    hunk: {
      header: header[0],
      oldStart,
      oldLines,
      newStart,
      newLines,
      lines: body,
      matchesHeader: oldCursor - oldStart === oldLines && newCursor - newStart === newLines,
    },
    next: i,
    cut,
  };
}
