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

/** Lower-case, each run of whitespace becomes one space, trim. Nothing else is removed or folded. */
function normTitle(t: string): string {
  return t.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The same issue seen twice: a shared location and equal titles after `normTitle`, holding a letter or digit in some script. */
export function sameIssue(a: IssueLike, b: IssueLike): boolean {
  if (!sameLocation(a, b)) return false;
  const ta = normTitle(a.title);
  const tb = normTitle(b.title);
  return ta === tb && /[\p{L}\p{N}]/u.test(ta);
}
