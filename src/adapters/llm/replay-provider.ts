import type { z } from "zod";
import { FatalProviderError, type LLMProvider, type LlmRequest, type LlmResult } from "../../domain/ports/llm-provider.ts";
import { readFixture, type Fixture } from "./fixture-store.ts";
import { resolveRequest } from "./resolve.ts";

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Replays previously-recorded model responses from committed fixtures, keyed by
 * request content hash. It is a PURE READER: no Anthropic client, no fallback
 * provider. A cache miss throws a FatalProviderError because there is literally nothing else to call
 * — which is exactly why the whole test suite runs offline with no API key, and
 * why "never hits the network in CI" is a structural fact rather than a flag.
 */
export class ReplayProvider implements LLMProvider {
  constructor(private readonly fixturesDir: string) {}

  async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
    const { hash } = resolveRequest(req, schema);
    let fixture: Fixture | null;
    try {
      fixture = readFixture(this.fixturesDir, hash);
    } catch (e) {
      throw new FatalProviderError(`replay miss: fixture ${hash}.json for a "${req.role}" call is not valid JSON (${errMsg(e)})`);
    }
    if (fixture === null) {
      throw new FatalProviderError(
        `replay miss: no fixture ${hash}.json for a "${req.role}" call in ${this.fixturesDir}. ` +
          `Re-record with PROVIDER=record (needs ANTHROPIC_API_KEY).`,
      );
    }
    // A corrupt/stale fixture (raw no longer matches the schema) ends the run
    // here, surfacing the drift loudly instead of returning garbage.
    let parsed: T;
    try {
      parsed = schema.parse(JSON.parse(fixture.response.raw));
    } catch (e) {
      throw new FatalProviderError(`replay miss: fixture ${hash}.json for a "${req.role}" call does not match the current schema (${errMsg(e)})`);
    }
    return {
      parsed,
      raw: fixture.response.raw,
      usage: fixture.response.usage,
      latencyMs: fixture.response.latencyMs,
      model: fixture.response.model,
      stopReason: fixture.response.stopReason,
      attempts: 1,
      providerMode: "replay",
    };
  }
}
