import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { plan } from "../../src/domain/agents/planner.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import type { LLMProvider, LlmRequest, LlmResult } from "../../src/domain/ports/llm-provider.ts";

/** Answers every call with `parsed` and counts the calls. */
function counting(parsed: unknown): { provider: LLMProvider; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    provider: {
      async complete<T>(_req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
        n += 1;
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    },
  };
}

const twoHunks = parseDiff(
  ["diff --git a/app.ts b/app.ts", "--- a/app.ts", "+++ b/app.ts", "@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 1;", "+const b = 2;", "@@ -10,2 +10,3 @@", " const j = 9;", "+const k = 10;", " const l = 11;", ""].join("\n"),
);

describe("planner: one task per (hunk, concern)", () => {
  test("a repeated plan item or concern is planned once", async () => {
    const { provider } = counting({
      items: [
        { file: "app.ts", hunkIndex: 0, concerns: ["security", "security"], reason: "x" },
        { file: "app.ts", hunkIndex: 0, concerns: ["security", "correctness"], reason: "y" },
        { file: "app.ts", hunkIndex: 1, concerns: ["security"], reason: "z" },
      ],
    });
    const { tasks, refused } = await plan(twoHunks, provider);
    expect(tasks.map((t) => t.id)).toEqual(["t:app.ts#0:security", "t:app.ts#0:correctness", "t:app.ts#1:security"]);
    expect(refused).toEqual([]);
  });

  test("a diff with no reviewable hunk makes no planner call", async () => {
    const hunkless = parseDiff(
      ["diff --git a/a.ts b/b.ts", "similarity index 100%", "rename from a.ts", "rename to b.ts", "diff --git a/img.png b/img.png", "Binary files a/img.png and b/img.png differ", ""].join("\n"),
    );
    const { provider, calls } = counting({ items: [{ file: "b.ts", hunkIndex: 0, concerns: ["security"], reason: "x" }] });
    expect(await plan(hunkless, provider)).toEqual({ tasks: [], refused: [] });
    expect(calls()).toBe(0);
  });
});
