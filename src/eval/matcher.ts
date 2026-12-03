import type { Concern } from "../domain/schemas/common.ts";
import { sameIssue } from "../domain/agents/same-issue.ts";
import type { PlantedDefect, TruthManifest } from "../domain/schemas/eval.ts";

/** The minimum a finding must expose to be matched against ground truth. */
export interface FindingLike {
  readonly file: string;
  readonly concern: Concern;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly title: string;
}

export interface MatchResult<F extends FindingLike> {
  readonly matched: Array<{ defect: PlantedDefect; finding: F }>;
  readonly missed: PlantedDefect[];
  readonly falsePositives: F[];
  /** Unmatched findings that report an issue already matched or already reported once: not counted again. */
  readonly duplicates: F[];
}

function matchesDefect(f: FindingLike, d: PlantedDefect, tolerance: number): boolean {
  return (
    f.file === d.file &&
    f.concern === d.concern &&
    f.lineStart - tolerance <= d.lineEnd &&
    d.lineStart <= f.lineEnd + tolerance
  );
}

/**
 * Match findings against ground truth: a defect matches a finding of the same
 * file + concern whose line range is within ±tolerance (defect TYPE is
 * informational, not required). Greedy one-to-one — a finding can satisfy at
 * most one defect. In a clean case there are no defects, so no finding matches.
 * An unmatched finding that is the same issue as a matched finding, or as an
 * earlier unmatched one, is a duplicate rather than a false positive.
 */
export function matchFindings<F extends FindingLike>(findings: F[], truth: TruthManifest, tolerance: number): MatchResult<F> {
  const used = new Set<F>();
  const matched: Array<{ defect: PlantedDefect; finding: F }> = [];
  const missed: PlantedDefect[] = [];

  for (const defect of truth.kind === "defect" ? truth.defects : []) {
    const finding = findings.find((f) => !used.has(f) && matchesDefect(f, defect, tolerance));
    if (finding) {
      used.add(finding);
      matched.push({ defect, finding });
    } else {
      missed.push(defect);
    }
  }

  const unmatched = findings.filter((f) => !used.has(f));
  const falsePositives: F[] = [];
  const duplicates: F[] = [];
  unmatched.forEach((f, i) => {
    const repeat = matched.some((m) => sameIssue(m.finding, f)) || unmatched.slice(0, i).some((e) => sameIssue(e, f));
    (repeat ? duplicates : falsePositives).push(f);
  });

  return { matched, missed, falsePositives, duplicates };
}
