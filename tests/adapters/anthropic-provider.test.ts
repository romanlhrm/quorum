import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { AnthropicProvider } from "../../src/adapters/llm/anthropic-provider.ts";
import type { AnthropicCreateParams, AnthropicMessage, MessageCreator } from "../../src/adapters/llm/anthropic-provider.ts";
import { resolveRequest } from "../../src/adapters/llm/resolve.ts";
import type { Clock } from "../../src/domain/ports/clock.ts";
import type { LlmRequest } from "../../src/domain/ports/llm-provider.ts";
import { ReviewerOutput } from "../../src/domain/schemas/finding.ts";
import { PlannerOutput } from "../../src/domain/schemas/review-plan.ts";
import { VerifierOutput } from "../../src/domain/schemas/verdict.ts";

const schema = z.object({ answer: z.number() }).strict();
const req: LlmRequest = { role: "planner", system: "S", user: "U", maxTokens: 2048 };

/** Clock that advances 100ms each read. */
function fakeClock(): Clock {
  let t = 1000;
  return {
    now() {
      const v = t;
      t += 100;
      return v;
    },
  };
}

function msg(text: string, stop: string | null = "end_turn"): AnthropicMessage {
  return {
    content: [{ type: "text", text }],
    usage: { input_tokens: 50, output_tokens: 12 },
    model: "claude-opus-4-8",
    stop_reason: stop,
  };
}

describe("AnthropicProvider", () => {
  test("returns the parsed result and maps usage/model/stopReason", async () => {
    const create: MessageCreator = async () => msg(JSON.stringify({ answer: 4 }));
    const provider = new AnthropicProvider(create, fakeClock());
    const res = await provider.complete(req, schema);
    expect(res.parsed).toEqual({ answer: 4 });
    expect(res.usage).toEqual({ inputTokens: 50, outputTokens: 12 });
    expect(res.model).toBe("claude-opus-4-8");
    expect(res.stopReason).toBe("end_turn");
    expect(res.providerMode).toBe("live");
    expect(res.attempts).toBe(1);
    expect(res.latencyMs).toBe(100);
  });

  test("sends the tier model + effort and the derived json_schema, never temperature", async () => {
    let seen: AnthropicCreateParams | undefined;
    const create: MessageCreator = async (p) => {
      seen = p;
      return msg(JSON.stringify({ answer: 1 }));
    };
    await new AnthropicProvider(create, fakeClock()).complete(req, schema);
    expect(seen!.model).toBe("claude-opus-4-8"); // planner tier
    expect(seen!.output_config.effort).toBe("high");
    expect(seen!.output_config.format.type).toBe("json_schema");
    expect(seen!.output_config.format.schema["type"]).toBe("object");
    expect(seen!.messages).toEqual([{ role: "user", content: "U" }]);
    expect(JSON.stringify(seen)).not.toContain("temperature");
  });

  test("the first request it sends equals, field by field, the resolved request the fixtures are keyed on (BI3-B1)", async () => {
    let seen: AnthropicCreateParams | undefined;
    const create: MessageCreator = async (p) => {
      seen ??= p;
      return msg(JSON.stringify({ answer: 1 }));
    };
    await new AnthropicProvider(create, fakeClock()).complete(req, schema);
    const { resolved } = resolveRequest(req, schema);
    expect(seen!.model).toBe(resolved.model);
    expect(seen!.output_config.effort).toBe(resolved.effort);
    expect(seen!.max_tokens).toBe(resolved.maxTokens);
    expect(seen!.system).toBe(resolved.system);
    expect(seen!.messages).toEqual([{ role: "user", content: resolved.user }]);
    expect(seen!.output_config.format.schema).toEqual(resolved.schemaJson);
    expect(Object.keys(resolved.schemaJson)).toContain("required");
  });

  // C14d-I-3: the same comparison once per role, with the role's real schema and texts that have whitespace at both ends.
  const perRole: Array<[LlmRequest["role"], z.ZodType, unknown]> = [
    ["planner", PlannerOutput, { items: [] }],
    ["reviewer", ReviewerOutput, { findings: [] }],
    ["verifier", VerifierOutput, { outcome: "upheld", confidence: 0.5, reasoning: "r" }],
  ];
  for (const [role, roleSchema, answer] of perRole) {
    test(`the first ${role} request it sends equals, field by field, the resolved request, with its real schema and whitespace at the edges of the texts (C14d-I-3)`, async () => {
      const roleReq: LlmRequest = { role, system: " S\n", user: " U\n", maxTokens: 777 };
      let seen: AnthropicCreateParams | undefined;
      const create: MessageCreator = async (p) => {
        seen ??= p;
        return msg(JSON.stringify(answer));
      };
      await new AnthropicProvider(create, fakeClock()).complete(roleReq, roleSchema);
      const { resolved } = resolveRequest(roleReq, roleSchema);
      expect(seen!.model).toBe(resolved.model);
      expect(seen!.output_config.effort).toBe(resolved.effort);
      expect(seen!.max_tokens).toBe(resolved.maxTokens);
      expect(seen!.system).toBe(" S\n");
      expect(seen!.system).toBe(resolved.system);
      expect(seen!.messages).toEqual([{ role: "user", content: " U\n" }]);
      expect(seen!.messages).toEqual([{ role: "user", content: resolved.user }]);
      expect(seen!.output_config.format.schema).toEqual(resolved.schemaJson);
      if (role !== "verifier") expect(JSON.stringify(resolved.schemaJson).split('"required"').length - 1).toBeGreaterThan(1); // a nested object with its own `required` (the verifier's schema is flat)
    });
  }

  test("retries on schema-invalid output, feeding the error back, then succeeds", async () => {
    const outs = [JSON.stringify({ answer: "not-a-number" }), JSON.stringify({ answer: 7 })];
    let i = 0;
    const seen: string[] = [];
    const create: MessageCreator = async (p) => {
      seen.push(p.messages[0]!.content);
      return msg(outs[i++]!);
    };
    const res = await new AnthropicProvider(create, fakeClock()).complete(req, schema);
    expect(res.parsed).toEqual({ answer: 7 });
    expect(res.attempts).toBe(2);
    expect(seen[1]).toContain("invalid"); // the retry prompt carries the validation error
  });

  // [input, output] tokens of each call; every answer but the last fails the schema.
  for (const sizes of [[[50, 12]], [[50, 12], [90, 7]], [[50, 12], [90, 7], [200, 31]]] as const) {
    test(`usage is the sum over every call (${sizes.length})`, async () => {
      let i = 0;
      const create: MessageCreator = async () => {
        const [input_tokens, output_tokens] = sizes[i++]!;
        const answer = i === sizes.length ? 7 : "bad";
        return { ...msg(JSON.stringify({ answer })), usage: { input_tokens, output_tokens } };
      };
      const res = await new AnthropicProvider(create, fakeClock()).complete(req, schema);
      expect(res.attempts).toBe(sizes.length);
      expect(res.usage).toEqual({
        inputTokens: sizes.reduce((sum, [input]) => sum + input, 0),
        outputTokens: sizes.reduce((sum, [, output]) => sum + output, 0),
      });
    });
  }

  test("a refusal stop_reason fails immediately and is not retried", async () => {
    let calls = 0;
    const create: MessageCreator = async () => {
      calls++;
      return msg("", "refusal");
    };
    await expect(new AnthropicProvider(create, fakeClock()).complete(req, schema)).rejects.toThrow(/refus/i);
    expect(calls).toBe(1);
  });

  test("fails after exhausting schema retries", async () => {
    let calls = 0;
    const create: MessageCreator = async () => {
      calls++;
      return msg(JSON.stringify({ answer: "bad" }));
    };
    await expect(
      new AnthropicProvider(create, fakeClock(), { maxSchemaRetries: 2 }).complete(req, schema),
    ).rejects.toThrow(/schema/i);
    expect(calls).toBe(3); // 1 + 2 retries
  });
});
