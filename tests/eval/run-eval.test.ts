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

  test("a case name prints through oneLine: text-direction, line-separator and C1 characters never reach the table (C9-O-2)", () => {
    const score = { defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall: 1, precision: 1, falsePositiveRate: 0 };
    const bad = [0x202e, 0x2028, 0x85]; // U+202E, U+2028 and a C1 control, built by code so the source holds no raw one
    const [rlo, ls, c1] = bad.map((c) => String.fromCharCode(c));
    const table = renderEvalTable({
      verdicts: { upheld: 1, refuted: 0, unverified: 0 },
      withoutVerifier: score,
      verifierOnly: score,
      withVerifier: score,
      sensitivity: [],
      perCase: [{ name: `a${rlo}b${ls}c${c1}d`, kept: 1, total: 1, runStatus: "success" }],
    });
    expect(table).toContain("| a b c d | 1 / 1 | success |");
    for (const c of bad) expect(table.includes(String.fromCharCode(c)), `U+${c.toString(16)} is gone`).toBe(false);
  });

  test("a | or a \\ in a case name is escaped, so its per-case row keeps three cells (N-2)", () => {
    const score = { defects: 1, findings: 1, tp: 1, fp: 0, missed: 0, dup: 0, recall: 1, precision: 1, falsePositiveRate: 0 };
    const table = renderEvalTable({
      verdicts: { upheld: 1, refuted: 0, unverified: 0 },
      withoutVerifier: score,
      verifierOnly: score,
      withVerifier: score,
      sensitivity: [],
      perCase: [
        { name: "g|h", kept: 1, total: 1, runStatus: "success" },
        { name: "a | 1 / 1 | success", kept: 0, total: 1, runStatus: "partial" },
        { name: "k\\|l", kept: 1, total: 1, runStatus: "success" },
        // C13-I-2, M-2: raw HTML tags, a link, an image, emphasis, character references, a code span holding a pipe; `-` and `.` stay.
        { name: "x<td>1 / 1<td>success<tr><td>y", kept: 0, total: 1, runStatus: "partial" },
        { name: "[x](y)", kept: 1, total: 1, runStatus: "success" },
        { name: "![i](http://h/p.png)", kept: 1, total: 1, runStatus: "success" },
        { name: "**s**", kept: 1, total: 1, runStatus: "success" },
        { name: "_e_", kept: 1, total: 1, runStatus: "success" },
        { name: "&#124;", kept: 1, total: 1, runStatus: "success" },
        { name: "&#x202e;", kept: 1, total: 1, runStatus: "success" },
        { name: "`c|d`", kept: 1, total: 1, runStatus: "success" },
        { name: "v1.2_final-case", kept: 1, total: 1, runStatus: "success" },
      ],
    });
    const rows = table.slice(table.indexOf("| case | kept / found | run |")).split("\n").slice(2, -1);
    expect(rows).toEqual([
      "| g\\|h | 1 / 1 | success |",
      "| a \\| 1 \\/ 1 \\| success | 0 / 1 | partial |",
      "| k\\\\\\|l | 1 / 1 | success |",
      "| x\\<td\\>1 \\/ 1\\<td\\>success\\<tr\\>\\<td\\>y | 0 / 1 | partial |",
      "| \\[x\\]\\(y\\) | 1 / 1 | success |",
      "| \\!\\[i\\]\\(http\\:\\/\\/h\\/p.png\\) | 1 / 1 | success |",
      "| \\*\\*s\\*\\* | 1 / 1 | success |",
      "| \\_e\\_ | 1 / 1 | success |",
      "| \\&\\#124\\; | 1 / 1 | success |",
      "| \\&\\#x202e\\; | 1 / 1 | success |",
      "| \\`c\\|d\\` | 1 / 1 | success |",
      "| v1.2\\_final-case | 1 / 1 | success |",
    ]);
  });
});

describe("defect matching is greedy, in the order the findings are listed (D2-I1, README Limitations)", () => {
  // Two security defects in m.ts at lines 10 and 14. One security reviewer returns x at 12 and y at 8 (tolerance 3).
  const defects = [10, 14].map((l, i) => ({ defectId: `d${i}`, file: "m.ts", lineStart: l, lineEnd: l, type: "t", concern: "security" as const, severity: "high" as const, note: "" }));
  const m = parseDiff(`diff --git a/m.ts b/m.ts\nindex 1111111..2222222 100644\n--- a/m.ts\n+++ b/m.ts\n@@ -0,0 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `+line ${i + 1}`).join("\n")}\n`);
  const scripted = (severityOfX: string): LLMProvider => ({
    async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
      const out =
        req.role === "planner"
          ? { items: [{ file: "m.ts", hunkIndex: 0, concerns: ["security"], reason: "r" }] }
          : req.role === "reviewer"
            ? { findings: [{ lineStart: 12, lineEnd: 12, severity: severityOfX, title: "x", rationale: "because", suggestedFix: null, confidence: 0.9 }, { lineStart: 8, lineEnd: 8, severity: "high", title: "y", rationale: "because", suggestedFix: null, confidence: 0.9 }] }
            : { outcome: "upheld", confidence: 0.9, reasoning: "rsn" };
      return { parsed: schema.parse(out), raw: JSON.stringify(out), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
    },
  });
  const score = async (severityOfX: string) => {
    let t = 0;
    const r = await runEval([{ name: "two", diff: m, truth: { kind: "defect", defects } }], { provider: scripted(severityOfX), cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 2, clock: { now: () => (t += 1) } }, 3);
    const s = r.withoutVerifier;
    return { tp: s.tp, fp: s.fp, missed: s.missed };
  };

  test("x critical, so listed first: the defect at 10 takes x, and y at 8 is out of reach of 14 (TP 1, FP 1, missed 1)", async () => {
    expect(await score("critical")).toEqual({ tp: 1, fp: 1, missed: 1 });
  });

  test("x medium, so listed after y: the defect at 10 takes y, and the one at 14 takes x (TP 2, FP 0, missed 0)", async () => {
    expect(await score("medium")).toEqual({ tp: 2, fp: 0, missed: 0 });
  });

  test("x critical but refuted: the row lists the kept findings first, then the dropped, so y takes the defect at 10 and x the one at 14 (TP 2, FP 0, missed 0; C9-I-1)", async () => {
    const base = scripted("critical");
    const refutesX: LLMProvider = {
      async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
        if (req.role !== "verifier" || !req.user.includes("title: x\n")) return base.complete(req, schema);
        const out = { outcome: "refuted", confidence: 0.9, reasoning: "rsn" };
        return { parsed: schema.parse(out), raw: JSON.stringify(out), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    let t = 0;
    const r = await runEval([{ name: "two", diff: m, truth: { kind: "defect", defects } }], { provider: refutesX, cfg: { confidenceThreshold: 0.6, voteFloor: 2 }, concurrency: 2, clock: { now: () => (t += 1) } }, 3);
    expect(r.verdicts).toEqual({ upheld: 1, refuted: 1, unverified: 0 });
    const s = r.withoutVerifier;
    expect({ tp: s.tp, fp: s.fp, missed: s.missed }).toEqual({ tp: 2, fp: 0, missed: 0 });
  });

  // Round B13, N-1: the verifier and sweep rows (the reviewer's P3, P1 and P4). Each finding: concern, line, severity, title, verdict.
  type F = { concern: string; line: number; severity: string; title: string; outcome: string; conf: number };
  const byFinding = (fs: F[]): LLMProvider => {
    const concerns = [...new Set(fs.map((f) => f.concern))];
    return {
      async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
        let out: unknown;
        if (req.role === "planner") out = { items: [{ file: "m.ts", hunkIndex: 0, concerns, reason: "r" }] };
        else if (req.role === "reviewer") {
          const c = concerns.find((k) => req.user.includes(`Report ${k} issues`))!;
          out = { findings: fs.filter((f) => f.concern === c).map((f) => ({ lineStart: f.line, lineEnd: f.line, severity: f.severity, title: f.title, rationale: "because", suggestedFix: null, confidence: 0.9 })) };
        } else {
          const f = fs.find((g) => req.user.includes(`title: ${g.title}\n`))!;
          out = { outcome: f.outcome, confidence: f.conf, reasoning: "rsn" };
        }
        return { parsed: schema.parse(out), raw: JSON.stringify(out), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
  };
  const evalOf = async (fs: F[], threshold = 0.6) => {
    let t = 0;
    return runEval([{ name: "two", diff: m, truth: { kind: "defect", defects } }], { provider: byFinding(fs), cfg: { confidenceThreshold: threshold, voteFloor: 2 }, concurrency: 2, clock: { now: () => (t += 1) } }, 3);
  };
  const s3 = (s: { tp: number; fp: number; missed: number }) => ({ tp: s.tp, fp: s.fp, missed: s.missed });

  test("the verifier row lists the kept findings first, then the keep rule's drops: y kept by two votes takes the defect at 10 and x, dropped by the keep rule, the one at 14 (TP 2, FP 1, missed 0; N-1, P3)", async () => {
    const r = await evalOf([
      { concern: "security", line: 12, severity: "medium", title: "x", outcome: "upheld", conf: 0.9 },
      { concern: "security", line: 8, severity: "low", title: "y", outcome: "upheld", conf: 0.9 },
      { concern: "correctness", line: 8, severity: "low", title: "z", outcome: "upheld", conf: 0.9 },
    ]);
    expect(s3(r.verifierOnly)).toEqual({ tp: 2, fp: 1, missed: 0 });
  });

  test("a sweep row lists its kept findings most severe first: x critical comes before y, so the defect at 10 takes x (TP 1, FP 1, missed 1; N-1, P1)", async () => {
    const r = await evalOf([
      { concern: "security", line: 8, severity: "high", title: "y", outcome: "upheld", conf: 0.95 },
      { concern: "security", line: 12, severity: "critical", title: "x", outcome: "upheld", conf: 0.95 },
    ]);
    expect({ threshold: r.sensitivity[0]!.threshold, ...s3(r.sensitivity[0]!.score) }).toEqual({ threshold: 0.6, tp: 1, fp: 1, missed: 1 });
  });

  test("a sweep row lists the run's kept findings first, then those it drops: with a run threshold of 0.9, x critical upheld at 0.8 comes after y, so at 0.6 and 0.75 y takes the defect at 10 and x the one at 14 (TP 2, FP 0, missed 0; N-1, P4)", async () => {
    const r = await evalOf([
      { concern: "security", line: 12, severity: "critical", title: "x", outcome: "upheld", conf: 0.8 },
      { concern: "security", line: 8, severity: "high", title: "y", outcome: "upheld", conf: 0.95 },
    ], 0.9);
    expect(r.sensitivity.slice(0, 2).map((s) => ({ threshold: s.threshold, ...s3(s.score) }))).toEqual([{ threshold: 0.6, tp: 2, fp: 0, missed: 0 }, { threshold: 0.75, tp: 2, fp: 0, missed: 0 }]);
  });
});
