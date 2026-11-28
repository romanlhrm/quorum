import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { runEval, type EvalCase } from "../../src/eval/run-eval.ts";
import { renderEvalTable } from "../../src/render/eval-table.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import type { Clock } from "../../src/domain/ports/clock.ts";
import type { LLMProvider, LlmRequest, LlmResult } from "../../src/domain/ports/llm-provider.ts";

const diff = parseDiff(
  [
    "diff --git a/f.ts b/f.ts",
    "--- a/f.ts",
    "+++ b/f.ts",
    "@@ -1,2 +1,4 @@",
    " function f(x) {",
    "+  const y = x.value;",
    "+  const z = compute();",
    " }",
  ].join("\n"),
);

// Reviewer flags a REAL defect (line 2) and a false positive (line 3).
// The verifier refutes only the false positive.
function provider(): LLMProvider {
  return {
    async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
      let parsed: unknown;
      if (req.role === "planner") {
        parsed = { items: [{ file: "f.ts", hunkIndex: 0, concerns: ["correctness"], reason: "logic" }] };
      } else if (req.role === "reviewer") {
        parsed = {
          findings: [
            { lineStart: 2, lineEnd: 2, severity: "high", title: "Real null deref", rationale: "x may be null", suggestedFix: null, confidence: 0.9 },
            { lineStart: 3, lineEnd: 3, severity: "high", title: "FALSE-POSITIVE", rationale: "looks odd", suggestedFix: null, confidence: 0.6 },
          ],
        };
      } else {
        const refute = req.user.includes("FALSE-POSITIVE");
        parsed = { outcome: refute ? "refuted" : "upheld", confidence: 0.9, reasoning: "judged" };
      }
      return {
        parsed: schema.parse(parsed),
        raw: JSON.stringify(parsed),
        usage: { inputTokens: 10, outputTokens: 5 },
        latencyMs: 1,
        model: "m",
        stopReason: "end_turn",
        attempts: 1,
        providerMode: "replay",
      };
    },
  };
}

// One high-severity finding that the verifier upholds at 0.65: kept at a 0.6 threshold, dropped at 0.75.
function sweepProvider(): LLMProvider {
  return {
    async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
      let parsed: unknown;
      if (req.role === "planner") {
        parsed = { items: [{ file: "f.ts", hunkIndex: 0, concerns: ["correctness"], reason: "logic" }] };
      } else if (req.role === "reviewer") {
        parsed = { findings: [{ lineStart: 2, lineEnd: 2, severity: "high", title: "Real null deref", rationale: "x may be null", suggestedFix: null, confidence: 0.9 }] };
      } else {
        parsed = { outcome: "upheld", confidence: 0.65, reasoning: "judged" };
      }
      return {
        parsed: schema.parse(parsed),
        raw: JSON.stringify(parsed),
        usage: { inputTokens: 10, outputTokens: 5 },
        latencyMs: 1,
        model: "m",
        stopReason: "end_turn",
        attempts: 1,
        providerMode: "replay",
      };
    },
  };
}

// Three findings: one upheld, one refuted, and one whose verifier call throws (kept unverified).
function mixedProvider(): LLMProvider {
  const base = provider();
  return {
    async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
      if (req.role === "reviewer") {
        const parsed = {
          findings: [
            { lineStart: 1, lineEnd: 1, severity: "high", title: "VERIFIER-DIES", rationale: "r", suggestedFix: null, confidence: 0.7 },
            { lineStart: 2, lineEnd: 2, severity: "high", title: "Real null deref", rationale: "x may be null", suggestedFix: null, confidence: 0.9 },
            { lineStart: 3, lineEnd: 3, severity: "high", title: "FALSE-POSITIVE", rationale: "looks odd", suggestedFix: null, confidence: 0.6 },
          ],
        };
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 10, outputTokens: 5 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      }
      if (req.role === "verifier" && req.user.includes("VERIFIER-DIES")) throw new Error("verifier unavailable");
      return base.complete(req, schema);
    },
  };
}

function clock(): Clock {
  let t = 0;
  return { now: () => (t += 1) };
}

const cases: EvalCase[] = [
  {
    name: "null-deref",
    diff,
    truth: { kind: "defect", defects: [{ defectId: "d1", file: "f.ts", lineStart: 2, lineEnd: 2, type: "null-deref", concern: "correctness", severity: "high", note: "" }] },
  },
];

describe("runEval", () => {
  test("the verifier raises precision without costing recall", async () => {
    const result = await runEval(cases, { provider: provider(), cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 4, clock: clock() }, 0);
    // verifier removes the false positive -> precision up, fp down
    expect(result.withVerifier.precision).toBeGreaterThan(result.withoutVerifier.precision);
    expect(result.withVerifier.fp).toBeLessThan(result.withoutVerifier.fp);
    // the real defect is still found either way -> no recall cost
    expect(result.withVerifier.recall).toBeCloseTo(result.withoutVerifier.recall);
    expect(result.withVerifier.recall).toBeCloseTo(1);
  });

  test("produces a sensitivity sweep across thresholds", async () => {
    const result = await runEval(cases, { provider: provider(), cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 4, clock: clock() }, 0);
    expect(result.sensitivity.map((s) => s.threshold)).toEqual([0.6, 0.75, 0.85, 0.95]);
  });

  test("the sweep uses its threshold", async () => {
    const result = await runEval(cases, { provider: sweepProvider(), cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 4, clock: clock() }, 0);
    const at = (t: number) => result.sensitivity.find((s) => s.threshold === t)!.score;
    expect(at(0.6).findings).toBe(1);
    expect(at(0.75).findings).toBe(0);
  });

  test("verdict counts match the provider's answers", async () => {
    const result = await runEval(cases, { provider: mixedProvider(), cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 4, clock: clock() }, 0);
    expect(result.verdicts).toEqual({ upheld: 1, refuted: 1, unverified: 1 });
  });

  test("the verifier-only row drops refuted and low-confidence findings but not the keep rule's", async () => {
    const result = await runEval(cases, { provider: provider(), cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 4, clock: clock() }, 0);
    expect(result.withoutVerifier.findings).toBe(2);
    expect(result.verifierOnly.findings).toBe(1);
  });

  test("renders a markdown scoreboard naming the verifier delta", () => {
    const table = renderEvalTable({
      verdicts: { upheld: 1, refuted: 1, unverified: 0 },
      verifierOnly: { defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall: 1, precision: 1, falsePositiveRate: 0 },
      withVerifier: { defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall: 1, precision: 1, falsePositiveRate: 0 },
      withoutVerifier: { defects: 1, findings: 2, tp: 1, fp: 1, missed: 0, dup: 0, recall: 1, precision: 0.5, falsePositiveRate: 0.5 },
      sensitivity: [{ threshold: 0.6, score: { defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall: 1, precision: 1, falsePositiveRate: 0 } }],
      perCase: [{ name: "null-deref", kept: 1, total: 2, runStatus: "success" }],
    });
    expect(table.toLowerCase()).toContain("verifier");
    expect(table.toLowerCase()).toContain("recall");
    expect(table).toContain("null-deref");
    expect(table).toContain("| TP | FP | dup | missed |");
    expect(table).toContain("Verifier verdicts: 1 upheld, 1 refuted, 0 unverified");
  });

  test("the impact label reads the rounded values the line prints: 43% to 43% is no change (A2-M13)", () => {
    const score = (precision: number, recall: number) => ({ defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall, precision, falsePositiveRate: 0 });
    const table = renderEvalTable({
      verdicts: { upheld: 1, refuted: 0, unverified: 0 },
      withoutVerifier: score(0.43, 0.996),
      verifierOnly: score(0.434, 0.999),
      withVerifier: score(0.434, 0.999),
      sensitivity: [],
      perCase: [],
    });
    expect(table).toContain("verifier: precision 43% → 43% (no change), recall 100% → 100% (no cost)");
  });

  test("a step that lowers precision reads (loss) and one that lowers recall reads (cost), and the gains read (gain) (A2-I11)", () => {
    const score = (precision: number, recall: number) => ({ defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall, precision, falsePositiveRate: 0 });
    const table = renderEvalTable({
      verdicts: { upheld: 1, refuted: 0, unverified: 0 },
      withoutVerifier: score(0.5, 0.5),
      verifierOnly: score(0.4, 0.4), // the verifier step loses both
      withVerifier: score(0.6, 0.6), // the keep rule step gains both
      sensitivity: [],
      perCase: [],
    });
    expect(table).toContain("verifier: precision 50% → 40% (loss), recall 50% → 40% (cost)");
    expect(table).toContain("then keep rule: precision 40% → 60% (gain), recall 40% → 60% (gain)");
  });
});
