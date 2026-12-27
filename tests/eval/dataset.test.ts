import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { counterClock } from "../../src/adapters/system-clock.ts";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { loadCases as loadDatasetCases } from "../../src/cli/eval.ts";
import { DEFAULT_KEEP } from "../../src/config.ts";
import { runEval } from "../../src/eval/run-eval.ts";

const DIR = "eval/dataset";

const loadCases = () => loadDatasetCases(DIR); // the loader is the eval CLI's own

describe("eval with fixtures that do not match", () => {
  test("runEval rejects on an empty fixtures directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quorum-empty-fixtures-"));
    try {
      await expect(
        runEval(
          loadCases(),
          { provider: new ReplayProvider(dir), cfg: DEFAULT_KEEP, concurrency: 6, clock: counterClock() },
          3,
        ),
      ).rejects.toThrow(/replay miss/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("committed eval dataset replays offline", () => {
  test("the harness runs end-to-end on the committed fixtures with no key", async () => {
    const cases = loadCases();
    expect(cases.length).toBeGreaterThanOrEqual(5);

    const result = await runEval(
      cases,
      { provider: new ReplayProvider("fixtures/llm"), cfg: DEFAULT_KEEP, concurrency: 6, clock: counterClock() },
      3,
    );

    // Structural invariants that hold for ANY model output (the verifier only
    // ever REMOVES findings, so it can never add a false positive or a true
    // positive). The empirical precision gain is reported in the README, not
    // asserted here — that would be testing the model, not the harness.
    expect(result.withVerifier.fp).toBeLessThanOrEqual(result.withoutVerifier.fp);
    expect(result.withVerifier.tp).toBeLessThanOrEqual(result.withoutVerifier.tp);
    expect(result.withVerifier.recall).toBeLessThanOrEqual(result.withoutVerifier.recall + 1e-9);
    for (const s of [result.withVerifier, result.withoutVerifier]) {
      expect(s.recall).toBeGreaterThanOrEqual(0);
      expect(s.recall).toBeLessThanOrEqual(1);
      expect(s.precision).toBeGreaterThanOrEqual(0);
      expect(s.precision).toBeLessThanOrEqual(1);
    }
    expect(result.perCase).toHaveLength(cases.length);
  });
});
