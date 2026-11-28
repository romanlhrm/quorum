import type { RawFinding } from "../schemas/finding.ts";

interface Range {
  readonly file: string;
  readonly lineStart: number;
  readonly lineEnd: number;
}

export interface IssueLike extends Range {
  readonly title: string;
}

/** Two findings share a location if they touch the same file and their line ranges intersect. */
export function sameLocation(a: Range, b: Range): boolean {
  return a.file === b.file && a.lineStart <= b.lineEnd && b.lineStart <= a.lineEnd;
}

/** Dedupe rule: same concern and a shared location. Its output feeds the verifier prompt, so it stays as it is. */
export function sameConcernOverlap(a: RawFinding, b: RawFinding): boolean {
  return a.concern === b.concern && sameLocation(a, b);
}

/** Lower-case; every run of characters that are not letters, combining marks or digits, in any script, becomes one space. */
function normTitle(t: string): string {
  return t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

/** The same issue seen twice: a shared location and the same title (equal, or one a prefix of the other). */
export function sameIssue(a: IssueLike, b: IssueLike): boolean {
  if (!sameLocation(a, b)) return false;
  const ta = normTitle(a.title);
  const tb = normTitle(b.title);
  return ta !== "" && tb !== "" && (ta === tb || ta.startsWith(tb) || tb.startsWith(ta));
}
