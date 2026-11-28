import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { FixtureSchema } from "../../src/adapters/llm/fixture-store.ts";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { requestHash } from "../../src/adapters/llm/request-hash.ts";
import { resolveRequest } from "../../src/adapters/llm/resolve.ts";
import { FatalProviderError, type LlmRequest } from "../../src/domain/ports/llm-provider.ts";

const schema = z.object({ ok: z.boolean() }).strict();
const req: LlmRequest = { role: "reviewer", system: "S", user: "U", maxTokens: 1024 };

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "quorum-fixtures-"));
  dirs.push(d);
  return d;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function writeFixture(dir: string, raw: string): void {
  const { hash, resolved } = resolveRequest(req, schema);
  const fixture = {
    request: resolved,
    response: {
      raw,
      usage: { inputTokens: 11, outputTokens: 7 },
      model: "claude-sonnet-4-6",
      stopReason: "tool_use",
      latencyMs: 42,
      recordedAt: "2026-06-18T00:00:00.000Z",
    },
  };
  writeFileSync(join(dir, `${hash}.json`), JSON.stringify(fixture));
}

describe("ReplayProvider", () => {
  test("returns the parsed, validated result for a present fixture", async () => {
    const dir = tmp();
    writeFixture(dir, JSON.stringify({ ok: true }));
    const provider = new ReplayProvider(dir);
    const res = await provider.complete(req, schema);
    expect(res.parsed).toEqual({ ok: true });
    expect(res.providerMode).toBe("replay");
    expect(res.model).toBe("claude-sonnet-4-6");
    expect(res.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
    expect(res.latencyMs).toBe(42);
    expect(res.attempts).toBe(1);
  });

  test("THROWS on a cache miss — never falls through to the network", async () => {
    const provider = new ReplayProvider(tmp()); // empty dir
    await expect(provider.complete(req, schema)).rejects.toThrow(/replay (miss|cache)/i);
  });

  test("throws on a corrupt (schema-invalid) fixture rather than returning garbage", async () => {
    const dir = tmp();
    writeFixture(dir, JSON.stringify({ ok: "not-a-boolean" }));
    const provider = new ReplayProvider(dir);
    await expect(provider.complete(req, schema)).rejects.toBeInstanceOf(FatalProviderError);
  });

  test("every committed fixture passes the strict Fixture schema", () => {
    const files = readdirSync("fixtures/llm").filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const r = FixtureSchema.safeParse(JSON.parse(readFileSync(join("fixtures/llm", f), "utf8")));
      expect(r.success, f).toBe(true);
    }
  });

  test("ReplayProvider throws FatalProviderError for a missing fixture, a truncated fixture file, a non-JSON raw, and a raw that fails the schema", async () => {
    const { hash } = resolveRequest(req, schema);
    const cases: Array<[string, (dir: string) => void]> = [
      ["missing fixture", () => {}],
      ["truncated fixture file", (dir) => writeFileSync(join(dir, `${hash}.json`), '{"request": {"role"')],
      ["non-JSON raw", (dir) => writeFixture(dir, "this is not json")],
      ["raw that fails the schema", (dir) => writeFixture(dir, JSON.stringify({ ok: "nope" }))],
    ];
    const without = (field: "usage" | "model") => (dir: string) => {
      writeFixture(dir, JSON.stringify({ ok: true }));
      const path = join(dir, `${hash}.json`);
      const f = JSON.parse(readFileSync(path, "utf8"));
      delete f.response[field];
      writeFileSync(path, JSON.stringify(f));
    };
    cases.push(["a fixture whose response lacks usage", without("usage")]);
    cases.push(["a fixture whose response lacks model", without("model")]);
    for (const [label, arrange] of cases) {
      const dir = tmp();
      arrange(dir);
      const err = await new ReplayProvider(dir).complete(req, schema).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, label).toBeInstanceOf(FatalProviderError);
      expect((err as Error).message, label).toContain(hash);
    }
  });
});

describe("ReplayProvider: a fixture must describe the request it is filed under", () => {
  /** Write a valid fixture for `req` under req's hash, edited by `edit` first. Returns the hash. */
  function writeEdited(dir: string, edit: (f: any) => void): string {
    writeFixture(dir, JSON.stringify({ ok: true }));
    const { hash } = resolveRequest(req, schema);
    const path = join(dir, `${hash}.json`);
    const f = JSON.parse(readFileSync(path, "utf8"));
    edit(f);
    writeFileSync(path, JSON.stringify(f));
    return hash;
  }
  async function failure(dir: string): Promise<unknown> {
    return new ReplayProvider(dir).complete(req, schema).then(
      () => null,
      (e: unknown) => e,
    );
  }

  test("a fixture recorded for another request, copied under this request's hash, is fatal and names both hashes", async () => {
    const dir = tmp();
    const other = resolveRequest({ ...req, user: "another prompt" }, schema);
    const hash = writeEdited(dir, (f) => (f.request = other.resolved));
    expect(other.hash).not.toBe(hash);
    const err = await failure(dir);
    expect(err).toBeInstanceOf(FatalProviderError);
    expect((err as Error).message).toContain(`${hash}.json`);
    expect((err as Error).message).toContain(`was recorded for another request (${other.hash})`);
  });

  test("an empty request block is fatal as the wrong shape", async () => {
    const dir = tmp();
    const hash = writeEdited(dir, (f) => (f.request = {}));
    const err = await failure(dir);
    expect(err).toBeInstanceOf(FatalProviderError);
    expect((err as Error).message).toContain(`${hash}.json`);
    expect((err as Error).message).toContain("wrong shape");
  });

  test("a request block with a key beyond the six hashed fields is fatal as the wrong shape", async () => {
    const dir = tmp();
    writeEdited(dir, (f) => (f.request.extra = 1));
    const err = await failure(dir);
    expect(err).toBeInstanceOf(FatalProviderError);
    expect((err as Error).message).toContain("wrong shape");
  });

  test("an extra key at the top level, in response, or in usage is fatal", async () => {
    const cases: Array<[string, (f: any) => void]> = [
      ["top level", (f) => (f.extra = 1)],
      ["response", (f) => (f.response.extra = 1)],
      ["usage", (f) => (f.response.usage.extra = 1)],
    ];
    for (const [label, edit] of cases) {
      const dir = tmp();
      writeEdited(dir, edit);
      const err = await failure(dir);
      expect(err, label).toBeInstanceOf(FatalProviderError);
      expect((err as Error).message, label).toContain("wrong shape");
    }
  });

  test("a negative or fractional token count is fatal", async () => {
    const cases: Array<[string, (f: any) => void]> = [
      ["negative inputTokens", (f) => (f.response.usage.inputTokens = -1)],
      ["fractional inputTokens", (f) => (f.response.usage.inputTokens = 1.5)],
      ["negative outputTokens", (f) => (f.response.usage.outputTokens = -1)],
      ["fractional outputTokens", (f) => (f.response.usage.outputTokens = 1.5)],
    ];
    for (const [label, edit] of cases) {
      const dir = tmp();
      writeEdited(dir, edit);
      const err = await failure(dir);
      expect(err, label).toBeInstanceOf(FatalProviderError);
      expect((err as Error).message, label).toContain("wrong shape");
    }
  });

  test("a negative latencyMs is fatal", async () => {
    const dir = tmp();
    writeEdited(dir, (f) => (f.response.latencyMs = -5));
    const err = await failure(dir);
    expect(err).toBeInstanceOf(FatalProviderError);
    expect((err as Error).message).toContain("wrong shape");
  });

  test("every committed fixture's request hashes to its own file name", () => {
    const files = readdirSync("fixtures/llm").filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const fixture = FixtureSchema.parse(JSON.parse(readFileSync(join("fixtures/llm", f), "utf8")));
      expect(`${requestHash(fixture.request)}.json`, f).toBe(f);
    }
  });
});
