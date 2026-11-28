import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { loadCases as loadDatasetCases, MATCH_TOLERANCE } from "../../src/cli/eval.ts";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { resolveRequest } from "../../src/adapters/llm/resolve.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_KEEP } from "../../src/config.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import { runReview } from "../../src/domain/orchestrator.ts";
import type { Clock } from "../../src/domain/ports/clock.ts";
import type { LLMProvider } from "../../src/domain/ports/llm-provider.ts";
import { runEval, type EvalResult } from "../../src/eval/run-eval.ts";

const DIR = "eval/dataset";
const BASELINE = "eval/baseline.json";
const FIXTURES = "fixtures/llm";
const loadCases = () => loadDatasetCases(DIR); // the loader and the tolerance are the eval CLI's own

function counterClock(): Clock {
  let t = 0;
  return { now: () => (t += 1) };
}

/** A baseline file that is missing is an error, never a pass. */
function readBaseline(): EvalResult {
  if (!existsSync(BASELINE)) {
    throw new Error(`${BASELINE} is missing; run \`bun run eval --write-baseline\` to create it`);
  }
  return JSON.parse(readFileSync(BASELINE, "utf8")) as EvalResult;
}

/** Records the hash of every request the replay provider served. */
function tracking(inner: LLMProvider, seen: Set<string>): LLMProvider {
  return {
    async complete(req, schema) {
      const result = await inner.complete(req, schema);
      seen.add(resolveRequest(req, schema).hash);
      return result;
    },
  };
}

describe("eval baseline", () => {
  test("the replayed eval deep-equals eval/baseline.json", async () => {
    const baseline = readBaseline();
    const result = await runEval(
      loadCases(),
      { provider: new ReplayProvider(FIXTURES), cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, clock: counterClock() },
      MATCH_TOLERANCE,
    );
    expect(JSON.parse(JSON.stringify(result))).toEqual(baseline);
  });

  test("every case in the baseline has runStatus success", () => {
    const baseline = readBaseline();
    expect(baseline.perCase).toHaveLength(loadCases().length);
    expect(baseline.perCase.length).toBeGreaterThan(0);
    for (const c of baseline.perCase) expect({ name: c.name, runStatus: c.runStatus }).toEqual({ name: c.name, runStatus: "success" });
  });

  test("every file in fixtures/llm is read by the eval or the demo review", async () => {
    const seen = new Set<string>();
    const provider = tracking(new ReplayProvider(FIXTURES), seen);
    await runEval(
      loadCases(),
      { provider, cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, clock: counterClock() },
      MATCH_TOLERANCE,
    );
    await runReview(parseDiff(readFileSync("examples/demo.diff", "utf8")), {
      provider,
      cfg: DEFAULT_KEEP,
      concurrency: DEFAULT_CONCURRENCY,
      runId: "baseline-test",
      clock: counterClock(),
    });
    const orphans = readdirSync(FIXTURES).filter((f) => ![...seen].some((h) => f === `${h}.json`));
    expect(orphans).toEqual([]);
  });
});
