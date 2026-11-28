import type { ReviewReport } from "../domain/schemas/report.ts";
import type { DropReason, VerifiedFinding } from "../domain/schemas/verdict.ts";
import { sameIssue } from "../domain/agents/same-issue.ts";

const SEVERITY_EMOJI: Record<string, string> = {
  critical: "🔴",
  high: "🟠",
  medium: "🟡",
  low: "🔵",
  info: "⚪",
};

const DROP_SECTIONS: ReadonlyArray<readonly [DropReason, string]> = [
  ["refuted", "Refuted by the verifier"],
  ["low-confidence", "Upheld below the confidence threshold"],
  ["keep-rule", "Upheld, below the keep rule"],
];

function loc(f: VerifiedFinding): string {
  return f.lineStart === f.lineEnd ? `${f.file}:${f.lineStart}` : `${f.file}:${f.lineStart}–${f.lineEnd}`;
}

/**
 * Group kept findings that describe the same issue from different concerns
 * (e.g. security and correctness both flag one SQL injection). The pipeline
 * keeps them separate on purpose, since each concern counts as a vote; the
 * report shows them once so a reader isn't handed the same bug twice.
 * A finding joins a group only when it is the same issue as every member.
 * Input order is preserved, so the first finding of a group leads it.
 */
export function groupSameIssue(findings: readonly VerifiedFinding[]): VerifiedFinding[][] {
  const groups: VerifiedFinding[][] = [];
  for (const f of findings) {
    const g = groups.find((grp) => grp.every((o) => sameIssue(o, f)));
    if (g) g.push(f);
    else groups.push([f]);
  }
  return groups;
}

function renderGroup(group: VerifiedFinding[]): string {
  const f = group[0]!;
  const emoji = SEVERITY_EMOJI[f.severity] ?? "•";
  const concerns = [...new Set(group.map((g) => g.concern))].join(" + ");
  const best = group.reduce((a, b) => (b.verdict.verifierConfidence > a.verdict.verifierConfidence ? b : a));
  // Any unverified member marks the group, with the count; a verified twin's verdict is not shown as if it covered it.
  const unverified = group.filter((g) => g.verdict.unverified).length;
  const flags =
    unverified > 0
      ? `⚠️ ${group.length > 1 ? `${unverified} of ${group.length} ` : ""}unverified (verifier failed)`
      : `verifier ${best.verdict.outcome} (${best.verdict.verifierConfidence.toFixed(2)})`;
  const parts = [`### ${emoji} ${f.severity} — ${loc(f)} · ${concerns}`, "", `**${f.title}**`, "", f.rationale];
  if (f.suggestedFix) parts.push("", `_Suggested fix:_ ${f.suggestedFix}`);
  const merged = group.length > 1 ? ` · reported by ${group.length} reviewers, shown once` : "";
  parts.push("", `_Kept by ${f.keptBy.join(", ")} · ${f.reviewerVotes} vote(s) · ${flags}${merged}_`);
  return parts.join("\n");
}

/** Why a failed run reviewed nothing, read from the failed nodes and the coverage. */
function failureReason(report: ReviewReport): string {
  const planner = report.failedNodes.find((n) => n.type === "planner");
  if (planner) return planner.reason;
  const { plannedTasks } = report.coverage;
  if (plannedTasks > 0) {
    const failed = report.failedNodes.filter((n) => n.type === "reviewer").length;
    return `no reviewer succeeded (${failed} of ${plannedTasks} failed)`;
  }
  if (report.failedNodes.some((n) => n.type === "plan-item")) return "every plan item was refused";
  return "no hunk could be reviewed (see Coverage gaps)";
}

/** Render a review report as human-facing Markdown. Pure. */
export function renderReportMarkdown(report: ReviewReport): string {
  const failed = report.runStatus === "failed";
  const reason = failed ? failureReason(report) : "";
  const reviewed =
    failed && report.coverage.plannedTasks === 0
      ? reason
      : `Reviewed ${report.coverage.reviewedTasks} of ${report.coverage.plannedTasks} planned tasks`;
  const out: string[] = [];
  out.push(`# Code review — run \`${report.runId}\``, "");
  out.push(`**Status:** ${report.runStatus} · **Files:** ${report.diffSummary.files} · **Hunks:** ${report.diffSummary.hunks} · ${reviewed}`);
  out.push(
    `**Cost:** ~$${report.cost.usd.toFixed(4)} (${report.cost.inputTokens} in / ${report.cost.outputTokens} out tokens) · **Latency:** ${report.latencyMs}ms`,
    "",
  );

  const groups = groupSameIssue(report.findings);
  const count =
    groups.length === report.findings.length
      ? `${report.findings.length} kept`
      : `${groups.length} issues, from ${report.findings.length} kept findings`;
  out.push(`## Findings (${count})`);
  if (failed) out.push("", "_Nothing was reviewed._", "", `Reason: ${reason}`);
  else if (report.coverage.plannedTasks === 0) out.push("", "_The planner selected nothing for review._");
  else if (report.findings.length === 0) out.push("", "_No findings survived verification._");
  for (const g of groups) out.push("", renderGroup(g));

  for (const [reason, heading] of DROP_SECTIONS) {
    const dropped = report.droppedFindings.filter((f) => f.droppedBy === reason);
    if (dropped.length === 0) continue;
    out.push("", `## ${heading} (${dropped.length})`, "");
    for (const f of dropped) {
      out.push(`- ${loc(f)} · ${f.concern} — “${f.title}” — ${f.verdict.outcome} (${f.verdict.verifierConfidence.toFixed(2)}): ${f.verdict.reasoning}`);
    }
  }

  if (report.failedNodes.length > 0) {
    out.push("", `## Coverage gaps (${report.failedNodes.length})`, "");
    for (const n of report.failedNodes) {
      out.push(`- ${n.type}${n.concern ? ` (${n.concern})` : ""}${n.file ? ` on ${n.file}` : ""} — ${n.reason}`);
    }
  }

  const tiers = Object.entries(report.tiering)
    .map(([role, model]) => `${role}: ${model}`)
    .join(" · ");
  if (tiers) out.push("", "## Models", "", tiers);

  return `${out.join("\n")}\n`;
}
