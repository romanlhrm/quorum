// The coverage seam through the two CLIs: a refused hunk reaches the printed report, never a silent success.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as evalMain } from "../../src/cli/eval.ts";
import type { LLMProvider } from "../../src/domain/ports/llm-provider.ts";

let dir: string;
let out: string;
let err: string;
let realOut: typeof process.stdout.write;
let realErr: typeof process.stderr.write;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quorum-cli-coverage-"));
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

/** Counts every call and throws, so a run that reaches a model shows up in the count. */
function never(): { provider: LLMProvider; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    provider: {
      async complete() {
        n += 1;
        throw new Error("no model call expected");
      },
    },
  };
}

describe("eval: coverage", () => {
  test("a hunkless eval case is failed with no provider call", async () => {
    const ds = join(dir, "ds");
    mkdirSync(ds);
    writeFileSync(join(ds, "rename.diff"), ["diff --git a/a.ts b/b.ts", "similarity index 100%", "rename from a.ts", "rename to b.ts", ""].join("\n"));
    writeFileSync(join(ds, "rename.truth.json"), JSON.stringify({ kind: "clean" }));
    const { provider, calls } = never();
    expect(await evalMain([], { DATASET_DIR: ds }, { provider })).toBe(1);
    expect(calls()).toBe(0);
    expect(out).toContain("| rename | 0 / 0 | failed |");
    expect(err).toContain("rename (failed)");
  });
});
