import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FatalProviderError } from "../../domain/ports/llm-provider.ts";

/**
 * The recorded side of one LLM call. `request` is stored for human auditing
 * (open a fixture, read the exact prompt); the hash filename is the lookup key.
 * `request` holds exactly the six hashed fields, and the replay reader checks
 * that it hashes to the file name. After a schema retry it is still the first
 * prompt sent, while the stored answer is the last one, given to the retry prompt.
 * `model`, `stopReason` and `recordedAt` make the eval's provenance claim
 * honest ("recorded from <model> on <date>") — they live in the VALUE, never
 * the key (a timestamp in the key would break determinism).
 * The schema is the single definition: the types below are inferred from it.
 */
export const FixtureSchema = z
  .object({
    request: z
      .object({ model: z.string(), effort: z.string(), maxTokens: z.number(), system: z.string(), user: z.string(), schemaJson: z.record(z.string(), z.unknown()) })
      .strict(),
    response: z
      .object({
        raw: z.string(),
        usage: z.object({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0) }).strict(),
        model: z.string(),
        stopReason: z.string(),
        latencyMs: z.number().min(0),
        recordedAt: z.string(),
      })
      .strict(),
  })
  .strict();

export type Fixture = z.infer<typeof FixtureSchema>;
export type FixtureResponse = Fixture["response"];

export function fixturePath(dir: string, hash: string): string {
  return join(dir, `${hash}.json`);
}

export function readFixture(dir: string, hash: string): Fixture | null {
  const path = fixturePath(dir, hash);
  if (!existsSync(path)) return null;
  try {
    return FixtureSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new FatalProviderError(`replay miss: fixture ${hash}.json is unreadable, not valid JSON, or has the wrong shape (${why})`);
  }
}

export function writeFixture(dir: string, hash: string, fixture: Fixture): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(fixturePath(dir, hash), `${JSON.stringify(fixture, null, 2)}\n`);
}
