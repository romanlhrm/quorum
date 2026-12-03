import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeProvider, resolveMode } from "../../src/adapters/llm/make-provider.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_KEEP } from "../../src/config.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import { runReview } from "../../src/domain/orchestrator.ts";

describe("resolveMode", () => {
  test("defaults to replay so a fresh clone runs offline", () => {
    expect(resolveMode({})).toBe("replay");
    expect(resolveMode({ PROVIDER: undefined })).toBe("replay");
  });

  test("accepts the three known modes, case-insensitively", () => {
    expect(resolveMode({ PROVIDER: "record" })).toBe("record");
    expect(resolveMode({ PROVIDER: "LIVE" })).toBe("live");
  });

  test("rejects an unknown mode loudly", () => {
    expect(() => resolveMode({ PROVIDER: "wat" })).toThrow(/unknown PROVIDER/i);
  });
});

describe("makeProvider", () => {
  test("the replay branch needs no API key (never constructs the SDK client)", () => {
    const provider = makeProvider({ mode: "replay", fixturesDir: "fixtures/llm" });
    expect(typeof provider.complete).toBe("function");
  });
});

describe("replay never constructs the SDK client (C7-O2)", () => {
  test("with an SDK whose client constructor throws, a replayed demo review succeeds; live mode, the control, does construct it", async () => {
    const real = { ...(await import("@anthropic-ai/sdk")) };
    let built = 0;
    mock.module("@anthropic-ai/sdk", () => ({
      ...real,
      default: class {
        constructor() {
          built += 1;
          throw new Error("the SDK client was constructed");
        }
      },
    }));
    try {
      const provider = makeProvider({ mode: "replay", fixturesDir: "fixtures/llm" });
      let t = 0;
      const { report } = await runReview(parseDiff(readFileSync("examples/demo.diff", "utf8")), { provider, cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, runId: "no-client", clock: { now: () => (t += 1) } });
      expect({ status: report.runStatus, built }).toEqual({ status: "success", built: 0 });
      expect(() => makeProvider({ mode: "live", fixturesDir: "fixtures/llm" })).toThrow("the SDK client was constructed");
      expect(built).toBe(1);
    } finally {
      mock.module("@anthropic-ai/sdk", () => real);
    }
  });
});
