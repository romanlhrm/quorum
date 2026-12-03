import type { Severity } from "../schemas/common.ts";
import type { RawFinding } from "../schemas/finding.ts";
import type { Cost, Coverage, DiffSummary, FailedNode, ReviewReport, RunStatus } from "../schemas/report.ts";
import type { VerifiedFinding, VerifierVerdict } from "../schemas/verdict.ts";
import { decideKeep, type KeepConfig } from "./decide-keep.ts";
import { sameConcernOverlap, sameLocation } from "./same-issue.ts";

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

function rank(s: Severity): number {
  return SEVERITY_ORDER[s] ?? SEVERITY_ORDER.info;
}

function moreSevere(a: Severity, b: Severity): Severity {
  return rank(a) <= rank(b) ? a : b;
}

/**
 * Merge findings of the same concern on overlapping lines, whatever their titles.
 * Each finding merges into the first earlier survivor it overlaps. The survivor
 * keeps its id, title and hunk, and takes the widest range, the highest severity,
 * the rationales joined unless equal, the max confidence and the first fix. A
 * survivor is not compared again after it widens, so two survivors can still
 * overlap. Different concerns on the same lines stay separate.
 */
export function dedupeWithinConcern(findings: RawFinding[]): RawFinding[] {
  const out: RawFinding[] = [];
  for (const finding of findings) {
    const idx = out.findIndex((o) => sameConcernOverlap(o, finding));
    if (idx === -1) {
      out.push(finding);
      continue;
    }
    const existing = out[idx]!;
    out[idx] = {
      ...existing,
      lineStart: Math.min(existing.lineStart, finding.lineStart),
      lineEnd: Math.max(existing.lineEnd, finding.lineEnd),
      severity: moreSevere(existing.severity, finding.severity),
      rationale: existing.rationale === finding.rationale ? existing.rationale : `${existing.rationale}\n${finding.rationale}`,
      reviewerConfidence: Math.max(existing.reviewerConfidence, finding.reviewerConfidence),
      suggestedFix: existing.suggestedFix ?? finding.suggestedFix,
    };
  }
  return out;
}

/** Who votes: any finding at the location unless the verifier refuted it. An unverified finding (the verifier failed) votes. */
export function countsAsVote(verdict: VerifierVerdict): boolean {
  return verdict.unverified || verdict.outcome !== "refuted";
}

/** How many DISTINCT review concerns flag a region overlapping this finding. A finding always counts its own concern. */
export function countVotes(finding: RawFinding, all: RawFinding[]): number {
  const concerns = new Set<string>([finding.concern]);
  for (const other of all) {
    if (sameLocation(finding, other)) concerns.add(other.concern);
  }
  return concerns.size;
}

export interface AggregateInput {
  readonly runId: string;
  readonly diffSummary: DiffSummary;
  readonly items: ReadonlyArray<{ finding: RawFinding; verdict: VerifierVerdict }>;
  readonly failedNodes: FailedNode[];
  readonly coverage: Coverage;
  readonly cost: Cost;
  readonly latencyMs: number;
  readonly tiering: Record<string, string>;
  readonly cfg: KeepConfig;
}

function bySeverityThenLocation(a: VerifiedFinding, b: VerifiedFinding): number {
  const s = rank(a.severity) - rank(b.severity);
  if (s !== 0) return s;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  return a.lineStart - b.lineStart;
}

/**
 * Why nothing was reviewed, or null when something was: the one definition, read by the status rule and the report.
 * Nothing was reviewed when the planner failed, or tasks (or refused plan items or diff gaps) existed and no reviewer returned.
 */
export function failureReason(failedNodes: readonly FailedNode[], coverage: Coverage): string | null {
  const planner = failedNodes.find((n) => n.type === "planner");
  if (planner) return planner.reason;
  const refusedItems = failedNodes.filter((n) => n.type === "plan-item" || n.type === "diff").length;
  if (coverage.plannedTasks + refusedItems === 0 || coverage.reviewedTasks > 0) return null;
  if (coverage.plannedTasks > 0) {
    const failed = failedNodes.filter((n) => n.type === "reviewer").length;
    return `no reviewer succeeded (${failed} of ${coverage.plannedTasks} failed)`;
  }
  if (failedNodes.some((n) => n.type === "plan-item")) return "every plan item was refused";
  return "nothing was reviewed (see Coverage gaps)";
}

/**
 * Pure: turn verified findings into the final report. Computes each finding's
 * cross-concern vote count, applies the keep decision, splits kept vs dropped
 * (dropped retained for transparency), and derives the run status: failed when
 * the planner failed or tasks (or refused plan items or diff gaps) existed and no reviewer
 * returned, partial if any node failed, success otherwise. A planner that
 * selected nothing is success only when no coverage gap exists. Never calls a model.
 */
export function aggregate(input: AggregateInput): ReviewReport {
  const voters = input.items.filter((i) => countsAsVote(i.verdict)).map((i) => i.finding);
  const kept: VerifiedFinding[] = [];
  const dropped: VerifiedFinding[] = [];

  for (const { finding, verdict } of input.items) {
    const reviewerVotes = countVotes(finding, voters);
    const decision = decideKeep(verdict, finding, reviewerVotes, input.cfg);
    const verified: VerifiedFinding = { ...finding, verdict, keptBy: decision.keptBy, droppedBy: decision.droppedBy, reviewerVotes };
    (decision.keep ? kept : dropped).push(verified);
  }

  kept.sort(bySeverityThenLocation);
  dropped.sort(bySeverityThenLocation);

  const nothingReviewed = failureReason(input.failedNodes, input.coverage) !== null;
  const runStatus: RunStatus = nothingReviewed ? "failed" : input.failedNodes.length > 0 ? "partial" : "success";

  return {
    runId: input.runId,
    runStatus,
    diffSummary: input.diffSummary,
    findings: kept,
    droppedFindings: dropped,
    failedNodes: input.failedNodes,
    coverage: input.coverage,
    cost: input.cost,
    latencyMs: input.latencyMs,
    tiering: input.tiering,
  };
}
