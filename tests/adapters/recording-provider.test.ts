import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { RecordingProvider } from "../../src/adapters/llm/recording-provider.ts";
import { readFixture } from "../../src/adapters/llm/fixture-store.ts";
import { requestHash } from "../../src/adapters/llm/request-hash.ts";
import { resolveRequest } from "../../src/adapters/llm/resolve.ts";
import type { LLMProvider, LlmRequest, LlmResult } from "../../src/domain/ports/llm-provider.ts";

const schema = z.object({ answer: z.number() }).strict();
const req: LlmRequest = { role: "reviewer", system: "S", user: "U", maxTokens: 1024 };

let dir = "";
afterAll(() => dir && rmSync(dir, { recursive: true, force: true }));

const innerResult: LlmResult<unknown> = {
  parsed: { answer: 4 },
  raw: JSON.stringify({ answer: 4 }),
  usage: { inputTokens: 9, outputTokens: 3 },
  latencyMs: 250,
  model: "claude-sonnet-4-6",
  stopReason: "end_turn",
  attempts: 1,
  providerMode: "live",
};
const inner: LLMProvider = { complete: async () => innerResult as LlmResult<never> };

describe("RecordingProvider", () => {
  test("writes a hash-keyed fixture from the live result and tags the mode record", async () => {
    dir = mkdtempSync(join(tmpdir(), "quorum-rec-"));
    const provider = new RecordingProvider(inner, dir, () => "2026-06-18T12:00:00.000Z");
    const res = await provider.complete(req, schema);
    expect(res.providerMode).toBe("record");

    const { hash } = resolveRequest(req, schema);
    const fixture = readFixture(dir, hash);
    expect(fixture).not.toBeNull();
    expect(fixture!.response.raw).toBe(JSON.stringify({ answer: 4 }));
    expect(fixture!.response.model).toBe("claude-sonnet-4-6");
    expect(fixture!.response.stopReason).toBe("end_turn");
    expect(fixture!.response.recordedAt).toBe("2026-06-18T12:00:00.000Z");
    expect(fixture!.response.usage).toEqual({ inputTokens: 9, outputTokens: 3 });
  });

  test("the written fixture round-trips through the ReplayProvider", async () => {
    const { ReplayProvider } = await import("../../src/adapters/llm/replay-provider.ts");
    const res = await new ReplayProvider(dir).complete(req, schema);
    expect(res.parsed).toEqual({ answer: 4 });
    expect(res.providerMode).toBe("replay");
  });

  test("for every role, a fixture recorded around a fake inner provider hashes to its own name and is served by the ReplayProvider", async () => {
    const { ReplayProvider } = await import("../../src/adapters/llm/replay-provider.ts");
    const own = mkdtempSync(join(tmpdir(), "quorum-rec-trip-"));
    try {
      for (const role of ["planner", "reviewer", "verifier"] as const) {
        const r: LlmRequest = { role, system: `S ${role}\r\n`, user: `U ${role}`, maxTokens: 2048 };
        await new RecordingProvider(inner, own, () => "2026-06-18T12:00:00.000Z").complete(r, schema);
        const { hash } = resolveRequest(r, schema);
        const fixture = readFixture(own, hash);
        expect(fixture, role).not.toBeNull();
        expect(requestHash(fixture!.request), role).toBe(hash);
        const res = await new ReplayProvider(own).complete(r, schema);
        expect(res.parsed, role).toEqual({ answer: 4 });
        expect(res.usage, role).toEqual({ inputTokens: 9, outputTokens: 3 });
      }
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  test("a negative inner latency (the clock stepped back) is recorded as 0, and the fixture is served by the ReplayProvider (C2-N2)", async () => {
    const { ReplayProvider } = await import("../../src/adapters/llm/replay-provider.ts");
    const own = mkdtempSync(join(tmpdir(), "quorum-rec-neg-"));
    try {
      const stepped: LLMProvider = { complete: async () => ({ ...innerResult, latencyMs: -3 }) as LlmResult<never> };
      await new RecordingProvider(stepped, own, () => "2026-06-18T12:00:00.000Z").complete(req, schema);
      const { hash } = resolveRequest(req, schema);
      expect(JSON.parse(readFileSync(join(own, `${hash}.json`), "utf8")).response.latencyMs).toBe(0);
      const res = await new ReplayProvider(own).complete(req, schema);
      expect(res.parsed).toEqual({ answer: 4 });
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  for (const latencyMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
    test(`a non-finite inner latency (${latencyMs}) is recorded as 0, and the fixture is served by the ReplayProvider (C3-N7)`, async () => {
      const { ReplayProvider } = await import("../../src/adapters/llm/replay-provider.ts");
      const own = mkdtempSync(join(tmpdir(), "quorum-rec-nonfinite-"));
      try {
        const odd: LLMProvider = { complete: async () => ({ ...innerResult, latencyMs }) as LlmResult<never> };
        await new RecordingProvider(odd, own, () => "2026-06-18T12:00:00.000Z").complete(req, schema);
        const { hash } = resolveRequest(req, schema);
        expect(JSON.parse(readFileSync(join(own, `${hash}.json`), "utf8")).response.latencyMs).toBe(0);
        const res = await new ReplayProvider(own).complete(req, schema);
        expect(res.parsed).toEqual({ answer: 4 });
      } finally {
        rmSync(own, { recursive: true, force: true });
      }
    });
  }
});
