import { describe, expect, test } from "bun:test";
import { decideKeep, type KeepConfig } from "../../src/domain/agents/decide-keep.ts";
import type { RawFinding } from "../../src/domain/schemas/finding.ts";
import type { VerifierVerdict } from "../../src/domain/schemas/verdict.ts";

const cfg: KeepConfig = { confidenceThreshold: 0.6, voteFloor: 2 };

function finding(severity: RawFinding["severity"]): RawFinding {
  return {
    id: "f1",
    concern: "correctness",
    file: "a.ts",
    lineStart: 10,
    lineEnd: 12,
    severity,
    title: "t",
    rationale: "r",
    suggestedFix: null,
    reviewerConfidence: 0.7,
    hunkIndex: 0,
  };
}

function verdict(outcome: VerifierVerdict["outcome"], confidence: number, unverified = false): VerifierVerdict {
  return { findingId: "f1", outcome, verifierConfidence: confidence, reasoning: "x", unverified };
}

describe("decideKeep", () => {
  test("verifier-failure fallback keeps the finding flagged unverified", () => {
    const d = decideKeep(verdict("refuted", 0, true), finding("low"), 1, cfg);
    expect(d.keep).toBe(true);
    expect(d.keptBy).toEqual(["unverified-fallback"]);
  });

  test("a refuted finding is dropped", () => {
    expect(decideKeep(verdict("refuted", 0.9), finding("high"), 5, cfg).keep).toBe(false);
  });

  test("an upheld finding below the confidence threshold is dropped", () => {
    expect(decideKeep(verdict("upheld", 0.5), finding("high"), 5, cfg).keep).toBe(false);
  });

  test("upheld + confident + enough votes is kept and records why", () => {
    const d = decideKeep(verdict("upheld", 0.8), finding("medium"), 2, cfg);
    expect(d.keep).toBe(true);
    expect(d.keptBy).toContain("verifier");
    expect(d.keptBy).toContain("votes>=2");
  });

  test("upheld + confident + a single high-severity vote is kept on severity", () => {
    const d = decideKeep(verdict("upheld", 0.8), finding("critical"), 1, cfg);
    expect(d.keep).toBe(true);
    expect(d.keptBy).toContain("high-severity");
  });

  test("upheld + confident but a single low-severity vote is dropped as noise", () => {
    const d = decideKeep(verdict("upheld", 0.8), finding("medium"), 1, cfg);
    expect(d.keep).toBe(false);
    expect(d.keptBy).toEqual([]);
  });

  test("a refuted finding is dropped by the verifier", () => {
    expect(decideKeep(verdict("refuted", 0.9), finding("high"), 5, cfg).droppedBy).toBe("refuted");
  });

  test("a refuted finding below the threshold is dropped as refuted, not for low confidence (A2-I10)", () => {
    const d = decideKeep(verdict("refuted", 0.3), finding("high"), 5, cfg);
    expect(d.keep).toBe(false);
    expect(d.droppedBy).toBe("refuted");
  });

  test("an upheld finding below the threshold is dropped for low confidence", () => {
    expect(decideKeep(verdict("upheld", 0.5), finding("high"), 5, cfg).droppedBy).toBe("low-confidence");
  });

  test("an upheld, confident, single-vote, non-high finding is dropped by the keep rule", () => {
    const d = decideKeep(verdict("upheld", 0.8), finding("medium"), 1, cfg);
    expect(d.keep).toBe(false);
    expect(d.droppedBy).toBe("keep-rule");
  });

  test("a kept finding has no drop reason, and neither does an unverified one", () => {
    expect(decideKeep(verdict("upheld", 0.8), finding("critical"), 1, cfg).droppedBy).toBeNull();
    expect(decideKeep(verdict("refuted", 0, true), finding("low"), 1, cfg).droppedBy).toBeNull();
  });

  test("confidence equal to the threshold is kept", () => {
    const d = decideKeep(verdict("upheld", 0.6), finding("high"), 1, cfg);
    expect(d.keep).toBe(true);
    expect(d.droppedBy).toBeNull();
  });
});

describe("survives the verifier step: one predicate beside DropReason (T5-M3)", () => {
  test("kept and dropped by the keep rule survive; refuted and low-confidence do not", async () => {
    const { survivesVerifier } = await import("../../src/domain/schemas/verdict.ts");
    expect([null, "keep-rule", "refuted", "low-confidence"].map((r) => survivesVerifier(r as never))).toEqual([true, true, false, false]);
  });
});
