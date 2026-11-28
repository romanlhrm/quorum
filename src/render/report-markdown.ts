import type { ReviewReport } from "../domain/schemas/report.ts";
import type { DropReason, VerifiedFinding } from "../domain/schemas/verdict.ts";
import { sameIssue } from "../domain/agents/same-issue.ts";
import { failureReason } from "../domain/agents/aggregate.ts";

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

/** Control characters (C0, DEL, C1), the Unicode line and paragraph separators, and the bidirectional controls. */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}\u{061c}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]+/gu;

/** Untrusted text kept on one line: each run of control characters becomes one space, so no line break and no terminal escape is printed. */
export function oneLine(text: string): string {
  return text.replace(CONTROL, " ");
}

/** The index of the next run of exactly n backticks at or after `from`, or -1. */
function closingRun(s: string, from: number, n: number): number {
  for (let j = from; j < s.length; ) {
    let k = j;
    while (s[k] === "`") k++;
    if (k - j === n) return j;
    j = k > j ? k : j + 1;
  }
  return -1;
}

/**
 * Untrusted text (from a model answer or the diff) spliced into one line of the report. Outside code spans a backslash
 * goes before every "<" (no HTML tag or comment), every "[" (no link, image or link definition), every "&" (no character
 * reference, which a renderer would turn into a control or text-direction character), before each backtick of
 * a run that closes no code span (no fence, no
 * span reaching into the next field), and before each character of `more`. A matched backtick pair (a code span) and an
 * existing backslash escape are kept as written, so ordinary text prints unchanged. A backslash that only whitespace
 * follows is doubled, so it cannot escape the marker that closes the field.
 */
function inline(text: string, more = ""): string {
  const s = oneLine(text);
  let out = "";
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === "\\" && /[!-\/:-@[-`{-~]/.test(s[i + 1] ?? "")) {
      out += s.slice(i, i + 2);
      i += 2;
    } else if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const close = closingRun(s, i + n, n);
      out += close === -1 ? "\\`".repeat(n) : s.slice(i, close + n);
      i = close === -1 ? i + n : close + n;
    } else {
      const trailing = c === "\\" && s.slice(i + 1).trim() === "";
      out += c === "<" || c === "[" || c === "&" || more.includes(c) || trailing ? `\\${c}` : c;
      i++;
    }
  }
  return out;
}

/** As `inline`, for text that starts a line: leading spaces dropped, and a leading heading, quote, list, rule or fence marker escaped. */
function lineStart(text: string): string {
  return inline(text).replace(/^ +/, "").replace(/^(\d{1,9})([.)])/, "$1\\$2").replace(/^[#>+\-*_~]/, "\\$&");
}

function loc(f: VerifiedFinding): string {
  const file = lineStart(f.file); // it opens each drop line's list item
  return f.lineStart === f.lineEnd ? `${file}:${f.lineStart}` : `${file}:${f.lineStart}–${f.lineEnd}`;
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
  const parts = [`### ${emoji} ${f.severity} · ${loc(f)} · ${concerns}`, "", `**${inline(f.title, "*").trim() || "(no title)"}**`, "", lineStart(f.rationale)];
  if (f.suggestedFix) parts.push("", `_Suggested fix:_ ${inline(f.suggestedFix)}`);
  const merged = group.length > 1 ? ` · reported by ${group.length} reviewers, shown once` : "";
  parts.push("", `_Kept by ${f.keptBy.join(", ")} · ${f.reviewerVotes} vote(s) · ${flags}${merged}_`);
  return parts.join("\n");
}

/** Render a review report as human-facing Markdown. Pure. */
export function renderReportMarkdown(report: ReviewReport): string {
  const failed = report.runStatus === "failed";
  const reason = failed ? inline(failureReason(report.failedNodes, report.coverage) ?? "", "*_") : "";
  const reviewed =
    failed && report.coverage.plannedTasks === 0
      ? reason
      : `Reviewed ${report.coverage.reviewedTasks} of ${report.coverage.plannedTasks} planned tasks`;
  const out: string[] = [];
  out.push(`# Code review · run \`${report.runId}\``, "");
  out.push(`**Status:** ${report.runStatus} · **Files:** ${report.diffSummary.files} · **Hunks:** ${report.diffSummary.hunks} · ${reviewed}`);
  out.push(
    `**Cost:** ~$${report.cost.usd.toFixed(4)} (${report.cost.inputTokens} in / ${report.cost.outputTokens} out tokens) · **Latency:** ${report.latencyMs}ms`,
    "",
  );

  const groups = groupSameIssue(report.findings);
  const count =
    groups.length === report.findings.length
      ? `${report.findings.length} kept`
      : `${groups.length} ${groups.length === 1 ? "issue" : "issues"}, from ${report.findings.length} kept findings`;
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
      out.push(`- ${loc(f)} · ${f.concern}: “${inline(f.title)}”: ${f.verdict.outcome} (${f.verdict.verifierConfidence.toFixed(2)}): ${inline(f.verdict.reasoning)}`);
    }
  }

  if (report.failedNodes.length > 0) {
    out.push("", `## Coverage gaps (${report.failedNodes.length})`, "");
    for (const n of report.failedNodes) {
      out.push(`- ${n.type}${n.concern ? ` (${n.concern})` : ""}${n.file ? ` on ${inline(n.file)}` : ""} · ${inline(n.reason, "*_")}`);
    }
  }

  const tiers = Object.entries(report.tiering)
    .map(([role, model]) => `${role}: ${inline(model, "*_")}`)
    .join(" · ");
  if (tiers) out.push("", "## Models", "", tiers);

  return `${out.join("\n")}\n`;
}
