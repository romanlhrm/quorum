import { describe, expect, test } from "bun:test";
import { PRICING, usdFor } from "../../src/domain/agents/pricing.ts";

describe("usdFor", () => {
  test("usdFor returns 0 for an unknown model", () => {
    expect(usdFor("no-such-model", 1_000_000, 1_000_000)).toBe(0);
  });

  test("a known model is priced from its per-million rates", () => {
    expect(usdFor("claude-sonnet-4-6", 1_000_000, 1_000_000)).toBe(PRICING["claude-sonnet-4-6"]!.inputPerMTok + PRICING["claude-sonnet-4-6"]!.outputPerMTok);
  });
});
