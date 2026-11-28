import type { Diff, DiffFile, Hunk } from "./diff.types.ts";

/** A hunk a reviewer can be given, under the identity the planner is shown: `(file, hunkIndex)`. */
export interface ReviewableHunk {
  readonly file: string;
  readonly hunkIndex: number;
  readonly hunk: Hunk;
}

/**
 * A parsed hunk no reviewer is given, named by its section (1-based) and its index in that section; or a binary
 * section with no hunk (index 0); or text outside every section that was not read (section 0).
 */
export interface DiffGap {
  readonly section: number;
  readonly hunkIndex: number;
  readonly file: string | null;
  readonly reason: string;
}

// A hunk whose body does not match its header counts (Hunk.matchesHeader) is still reviewed as parsed here.
function refusal(f: DiffFile, file: string | null, repeated: boolean): string | null {
  if (f.unplaced.length > 0) return `${f.unplaced.length} line(s) not in the form git prints, first at input line ${f.unplaced[0]}`;
  if (file === null) return "no path (both sides /dev/null)";
  if (repeated) return `repeats path ${file} of an earlier section`;
  if (f.binary) return "binary section";
  return null;
}

/**
 * The ONE enumeration of reviewable hunks: the planner's prompt and known set, the reviewer and
 * verifier lookup and the CLI guard all read it. A path belongs to the first section that carries
 * hunks; a later section on that path is refused, because every reader downstream (dedupe, votes,
 * the report's `file:line`) locates a finding by file and line, which cannot tell two versions of
 * one file apart. So `(file, hunkIndex)` is unique and `hunkIndex` is the index in its section.
 * Every other hunk comes back as a gap: a section with a line not in the form git prints, no path,
 * a repeated path, or binary. A binary section with no hunk is one gap, index 0.
 * Lines outside every hunk that look like a hunk header but were not read as one, that hold U+0000, that hold
 * lone-CR text with a piece that starts with `diff --git` or looks like a hunk header, or that are not text git
 * prints there by default, are one gap, section 0,
 * and `diff --git` lines that hold a lone carriage return are one more, section 0 at the next index.
 */
export function reviewableHunks(diff: Diff): { shown: ReviewableHunk[]; gaps: DiffGap[] } {
  const shown: ReviewableHunk[] = [];
  const gaps: DiffGap[] = [];
  const claimed = new Set<string>();
  const out = diff.unplaced;
  if (out.length > 0) gaps.push({ section: 0, hunkIndex: 0, file: null, reason: `${out.length} line(s) outside every hunk were not read (not text git prints there by default, or text shaped like a diff or hunk header), first at input line ${out[0]}: not reviewed` });
  const cr = diff.loneCr;
  if (cr.length > 0) gaps.push({ section: 0, hunkIndex: gaps.length, file: null, reason: `${cr.length} line(s) start a section whose lines end in a lone carriage return, which is not read as a line end, first at input line ${cr[0]}: not reviewed` });
  diff.files.forEach((f, s) => {
    if (f.hunks.length === 0) {
      // A binary section with no hunk is named: `.gitattributes` `binary` or `-diff` makes a code file look like this.
      if (f.binary) gaps.push({ section: s + 1, hunkIndex: 0, file: f.newPath ?? f.oldPath, reason: `binary file (section ${s + 1}): not reviewed` });
      return; // nothing to review, and no claim on the path
    }
    const file = f.newPath ?? f.oldPath;
    const repeated = file !== null && claimed.has(file);
    if (file !== null) claimed.add(file);
    const why = refusal(f, file, repeated);
    f.hunks.forEach((hunk, hunkIndex) => {
      if (why === null) shown.push({ file: file!, hunkIndex, hunk });
      else gaps.push({ section: s + 1, hunkIndex, file, reason: `${why} (section ${s + 1}, hunk ${hunkIndex}): not reviewed` });
    });
  });
  return { shown, gaps };
}

/** The hunk the planner showed under `(path, hunkIndex)`, or undefined when it showed none. */
export function hunkByIndex(diff: Diff, path: string, hunkIndex: number): Hunk | undefined {
  return reviewableHunks(diff).shown.find((h) => h.file === path && h.hunkIndex === hunkIndex)?.hunk;
}
