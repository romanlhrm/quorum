import type { EvalResult } from "../eval/run-eval.ts";
import type { AggregateScore } from "../eval/scorer.ts";
import { oneLine } from "./report-markdown.ts";

/** A rate as the whole percent the table prints; the impact labels compare these same values. */
function whole(n: number): number {
  return Number((n * 100).toFixed(0));
}

function pct(n: number): string {
  return `${whole(n)}%`;
}

function row(label: string, s: AggregateScore): string {
  return `| ${label} | ${pct(s.recall)} | ${pct(s.precision)} | ${pct(s.falsePositiveRate)} | ${s.tp} | ${s.fp} | ${s.dup} | ${s.missed} |`;
}

/** Render the eval result as a Markdown scoreboard. Pure. */
export function renderEvalTable(r: EvalResult): string {
  const out: string[] = [];
  out.push("## Eval scoreboard", "");
  out.push("| config | recall | precision | FP-rate | TP | FP | dup | missed |");
  out.push("|---|---|---|---|---|---|---|---|");
  out.push(row("reviewers, after same-lens dedupe (no verifier)", r.withoutVerifier));
  out.push(row("+ isolated verifier", r.verifierOnly));
  out.push(row("+ keep rule (full pipeline)", r.withVerifier));
  out.push("");
  out.push(`Verifier verdicts: ${r.verdicts.upheld} upheld, ${r.verdicts.refuted} refuted, ${r.verdicts.unverified} unverified`);
  out.push("");
  const step = (from: AggregateScore, to: AggregateScore): string => {
    const dp = whole(to.precision) - whole(from.precision);
    const dr = whole(to.recall) - whole(from.recall);
    const pLabel = dp > 0 ? "gain" : dp < 0 ? "loss" : "no change";
    const rLabel = dr < 0 ? "cost" : dr > 0 ? "gain" : "no cost";
    return `precision ${pct(from.precision)} → ${pct(to.precision)} (${pLabel}), recall ${pct(from.recall)} → ${pct(to.recall)} (${rLabel})`;
  };
  out.push(
    `**Impact by step:** verifier: ${step(r.withoutVerifier, r.verifierOnly)}; ` +
      `then keep rule: ${step(r.verifierOnly, r.withVerifier)}.`,
  );
  out.push("");
  out.push("### Keep-threshold sensitivity", "");
  out.push("| threshold | recall | precision | FP-rate |");
  out.push("|---|---|---|---|");
  for (const s of r.sensitivity) {
    out.push(`| ${s.threshold} | ${pct(s.score.recall)} | ${pct(s.score.precision)} | ${pct(s.score.falsePositiveRate)} |`);
  }
  out.push("");
  out.push("### Per case", "");
  out.push("| case | kept / found | run |");
  out.push("|---|---|---|");
  for (const c of r.perCase) {
    // A case name is a file name, not Markdown, so every ASCII punctuation character in it but `-` and `.` gets a backslash and reads as itself.
    out.push(`| ${oneLine(c.name).replace(/[!-,\/:-@[-`{-~]/g, "\\$&")} | ${c.kept} / ${c.total} | ${c.runStatus} |`);
  }
  return `${out.join("\n")}\n`;
}
