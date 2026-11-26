import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as evalMain } from "../../src/cli/eval.ts";
import { main as reviewMain } from "../../src/cli/review.ts";
import { FatalProviderError, type LLMProvider } from "../../src/domain/ports/llm-provider.ts";

let dir: string;
let out: string;
let err: string;
let realOut: typeof process.stdout.write;
let realErr: typeof process.stderr.write;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quorum-cli-fixtures-"));
  out = "";
  err = "";
  realOut = process.stdout.write;
  realErr = process.stderr.write;
  process.stdout.write = ((s: string | Uint8Array) => ((out += String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => ((err += String(s)), true)) as typeof process.stderr.write;
});

afterEach(() => {
  process.stdout.write = realOut;
  process.stderr.write = realErr;
  rmSync(dir, { recursive: true, force: true });
});

describe("CLI exit code 3 on a fixture error", () => {
  test("review main() returns 3 and writes nothing to stdout when FIXTURES_DIR is empty", async () => {
    const code = await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir });
    expect(code).toBe(3);
    expect(out).toBe("");
    expect(err).toMatch(/replay miss/);
    expect(err).toContain("PROVIDER=live");
  });

  test("review main() uses deps.provider when given", async () => {
    const provider: LLMProvider = {
      async complete() {
        throw new FatalProviderError("injected provider was used");
      },
    };
    const code = await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir }, { provider });
    expect(code).toBe(3);
    expect(err).toContain("injected provider was used");
  });

  test("review main() returns 3 when a committed fixture copy lacks response.usage, and 0 for the untouched copy", async () => {
    cpSync("fixtures/llm", dir, { recursive: true });
    expect(await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir })).toBe(0);
    out = "";
    err = "";
    for (const f of readdirSync(dir)) {
      const path = join(dir, f);
      const fx = JSON.parse(readFileSync(path, "utf8"));
      if (String(fx.request.system).includes("verifier")) {
        delete fx.response.usage;
        writeFileSync(path, JSON.stringify(fx));
      }
    }
    const code = await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir });
    expect(code).toBe(3);
    expect(out).toBe("");
    expect(err).toMatch(/wrong shape/);
  });

  test("eval main() returns 3 and writes nothing to stdout when FIXTURES_DIR is empty", async () => {
    const code = await evalMain([], { FIXTURES_DIR: dir });
    expect(code).toBe(3);
    expect(out).toBe("");
    expect(err).toMatch(/replay miss/);
    expect(err).toContain("PROVIDER=live");
  });
});
