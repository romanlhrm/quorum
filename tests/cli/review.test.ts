import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync,readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve } from "node:path";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { resolveRequest } from "../../src/adapters/llm/resolve.ts";
import { main as evalMain } from "../../src/cli/eval.ts";
import { main as reviewMain } from "../../src/cli/review.ts";
import { errorLabel } from "../../src/cli/internal-error.ts";
import { FatalProviderError, type LLMProvider } from "../../src/domain/ports/llm-provider.ts";
import { renderEvalTable } from "../../src/render/eval-table.ts";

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

  /** Copy the committed fixtures into `dir` and return the hashes of the verifier calls the demo makes. */
  async function demoVerifierHashes(): Promise<string[]> {
    cpSync("fixtures/llm", dir, { recursive: true });
    const hashes: string[] = [];
    const inner = new ReplayProvider(dir);
    const provider: LLMProvider = {
      async complete(req, schema) {
        if (req.role === "verifier") hashes.push(resolveRequest(req, schema).hash);
        return inner.complete(req, schema);
      },
    };
    expect(await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir }, { provider })).toBe(0);
    out = "";
    err = "";
    expect(hashes.length).toBeGreaterThan(1);
    return hashes;
  }

  test("review main() returns 3 when one demo verifier fixture is copied over another demo verifier hash", async () => {
    const [a, b] = await demoVerifierHashes();
    writeFileSync(join(dir, `${b}.json`), readFileSync(join(dir, `${a}.json`), "utf8"));
    expect(await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir })).toBe(3);
    expect(out).toBe("");
    expect(err).toContain(`fixture ${b}.json was recorded for another request (${a})`);
  });

  test("review main() returns 3 when a demo fixture name holds a directory, or an empty file", async () => {
    const [a, b] = await demoVerifierHashes();
    rmSync(join(dir, `${a}.json`));
    mkdirSync(join(dir, `${a}.json`));
    expect(await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir })).toBe(3);
    expect(out).toBe("");
    expect(err).toContain(`fixture ${a}.json is unreadable`);

    rmSync(join(dir, `${a}.json`), { recursive: true });
    cpSync(join("fixtures/llm", `${a}.json`), join(dir, `${a}.json`));
    writeFileSync(join(dir, `${b}.json`), "");
    err = "";
    expect(await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: dir })).toBe(3);
    expect(out).toBe("");
    expect(err).toContain(`fixture ${b}.json is unreadable`);
  });

  test("eval main() returns 3 and writes nothing to stdout when FIXTURES_DIR is empty", async () => {
    const code = await evalMain([], { FIXTURES_DIR: dir });
    expect(code).toBe(3);
    expect(out).toBe("");
    expect(err).toMatch(/replay miss/);
    expect(err).toContain("PROVIDER=live");
  });
});

/** A provider whose planner answers `items` and whose other roles are never reached, or one that throws a plain Error. */
function plannerOnly(items: unknown[]): LLMProvider {
  return {
    async complete(req, schema) {
      if (req.role !== "planner") throw new Error(`unexpected ${req.role} call`);
      const parsed = { items };
      return {
        parsed: schema.parse(parsed),
        raw: JSON.stringify(parsed),
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
        model: "m",
        stopReason: "end_turn",
        attempts: 1,
        providerMode: "replay",
      };
    },
  };
}

const plainFailure: LLMProvider = {
  async complete() {
    throw new Error("planner transport down");
  },
};

describe("CLI exit codes", () => {
  const writeDiff = (name: string, lines: string[]): string => {
    const path = join(dir, name);
    writeFileSync(path, lines.join("\n"));
    return path;
  };

  test("review main() returns 2 with a usage line when there is no argument", async () => {
    expect(await reviewMain([], {})).toBe(2);
    expect(err).toContain("usage");
  });

  test("review main() returns 2 for a diff file that does not exist", async () => {
    expect(await reviewMain([join(dir, "missing.diff")], {})).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("missing.diff");
  });

  test("review main() returns 2 for an unknown PROVIDER", async () => {
    expect(await reviewMain(["examples/demo.diff"], { PROVIDER: "bogus" })).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("bogus");
  });

  test("eval main() returns 2 for an unknown PROVIDER", async () => {
    expect(await evalMain([], { PROVIDER: "bogus" })).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("bogus");
  });

  test("review main() returns 1 for an empty diff", async () => {
    expect(await reviewMain([writeDiff("empty.diff", [""])], {})).toBe(1);
    expect(err).toContain("no reviewable hunk found in the input");
  });

  test("review main() returns 1 for a binary-only diff, which never reaches the planner", async () => {
    const path = writeDiff("binary.diff", [
      "diff --git a/img.png b/img.png",
      "index 1111111..2222222 100644",
      "Binary files a/img.png and b/img.png differ",
      "",
    ]);
    expect(await reviewMain([path], {}, { provider: plainFailure })).toBe(1);
    const tracePath = /trace written to (\S+)/.exec(err)?.[1];
    if (tracePath !== undefined) rmSync(tracePath, { force: true });
    expect(out).toContain("binary file (section 1): not reviewed");
    expect(out).not.toContain("planner transport down");
  });

  test("review main() returns 1 for a rename-only diff, and the message does not say the planner selected nothing", async () => {
    const path = writeDiff("rename.diff", [
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "",
    ]);
    expect(await reviewMain([path], {}, { provider: plainFailure })).toBe(1);
    expect(err).toContain("no reviewable hunk found in the input");
    expect(`${out}${err}`.toLowerCase()).not.toContain("selected nothing");
    expect(out).toBe("");
  });

  test("review main() returns 1 for a planner that throws a plain Error, and the report says nothing was reviewed", async () => {
    expect(await reviewMain(["examples/demo.diff"], {}, { provider: plainFailure })).toBe(1);
    expect(out).toContain("**Status:** failed");
    expect(out).toContain("Nothing was reviewed.");
    expect(out).toContain("planner transport down");
  });

  test("review main() returns 0 for a planner that selected nothing, and the report says so", async () => {
    expect(await reviewMain(["examples/demo.diff"], {}, { provider: plannerOnly([]) })).toBe(0);
    expect(out).toContain("**Status:** success");
    expect(out).toContain("The planner selected nothing for review.");
  });

  test("review main() returns 1 when the only plan item names a hunk that is not in the diff", async () => {
    const provider = plannerOnly([{ file: "src/users.ts", hunkIndex: 9, concerns: ["security"], reason: "x" }]);
    expect(await reviewMain(["examples/demo.diff"], {}, { provider })).toBe(1);
    expect(out).toContain("every plan item was refused");
  });

  test("review main() returns 0 for the committed demo diff replayed from the committed fixtures", async () => {
    expect(await reviewMain(["examples/demo.diff"], {})).toBe(0);
    expect(out).toContain("**Status:** success");
  });
});

describe("eval --write-baseline", () => {
  test("writes the result that produced the printed table, and only when asked", async () => {
    const path = join(dir, "baseline.json");
    expect(await evalMain([], { BASELINE_PATH: path })).toBe(0);
    expect(existsSync(path)).toBe(false);

    out = "";
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: path })).toBe(0);
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.perCase).toHaveLength(5);
    expect(renderEvalTable(written)).toBe(out);
  });

  test("a case name's text-direction, line-separator and C1 characters are written to the baseline as \\u escapes, and it parses to the same name (O-1)", async () => {
    const cps = [0x202e, 0x2028, 0x85]; // built by code so the source holds no raw one
    const [rlo, ls, c1] = cps.map((c) => String.fromCharCode(c));
    const name = `w${rlo}x${ls}y${c1}z`;
    const ds = join(dir, "o1-dataset");
    mkdirSync(ds);
    writeFileSync(join(ds, `${name}.diff`), "diff --git a/m.ts b/m.ts\nindex 1111111..2222222 100644\n--- a/m.ts\n+++ b/m.ts\n@@ -0,0 +1,3 @@\n+a\n+b\n+c\n");
    writeFileSync(join(ds, `${name}.truth.json`), JSON.stringify({ kind: "clean" }));
    const scripted: LLMProvider = {
      async complete(req, schema) {
        const o = req.role === "planner" ? { items: [{ file: "m.ts", hunkIndex: 0, concerns: ["security"], reason: "r" }] } : req.role === "reviewer" ? { findings: [] } : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
        return { parsed: schema.parse(o), raw: JSON.stringify(o), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    const path = join(dir, "o1-baseline.json");
    expect(await evalMain(["--write-baseline"], { DATASET_DIR: ds, BASELINE_PATH: path }, { provider: scripted })).toBe(0);
    const text = readFileSync(path, "utf8");
    for (const c of cps) expect(text.includes(String.fromCharCode(c)), `U+${c.toString(16)} is not raw`).toBe(false);
    const escaped = (c: number): string => `${"\\"}u${c.toString(16).padStart(4, "0")}`;
    expect(text).toContain(`"name": "w${escaped(0x202e)}x${escaped(0x2028)}y${escaped(0x85)}z"`);
    expect(JSON.parse(text).perCase.map((c: { name: string }) => c.name)).toEqual([name]);
  });

  test("writes nothing when the eval cannot replay", async () => {
    const path = join(dir, "baseline.json");
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: path, FIXTURES_DIR: join(dir, "none") })).toBe(3);
    expect(existsSync(path)).toBe(false);
  });
});

describe("CLI: the usage checks come first (exit 2)", () => {
  test("review main() returns 2 for an unknown PROVIDER even when the diff is empty", async () => {
    const path = join(dir, "empty.diff");
    writeFileSync(path, "");
    expect(await reviewMain([path], { PROVIDER: "bogus" })).toBe(2);
    expect(err).toContain("bogus");
    expect(err).not.toContain("no reviewable hunk found");
  });

  test("eval main() returns 2 for an unknown PROVIDER before it reads the dataset", async () => {
    expect(await evalMain([], { PROVIDER: "bogus", DATASET_DIR: join(dir, "missing") })).toBe(2);
    expect(err).toContain("bogus");
    expect(out).toBe("");
  });

  test("eval main() returns 2 with one stderr line for a missing dataset directory, a dataset path that is a file, and a case whose truth file is invalid", async () => {
    const file = join(dir, "a-file");
    writeFileSync(file, "x");
    const bad = join(dir, "bad");
    mkdirSync(bad);
    writeFileSync(join(bad, "c.diff"), "");
    writeFileSync(join(bad, "c.truth.json"), JSON.stringify({ kind: "nope" }));
    for (const ds of [join(dir, "missing"), file, bad]) {
      err = "";
      expect(await evalMain([], { DATASET_DIR: ds }), ds).toBe(2);
      expect(err.trimEnd().split("\n"), ds).toHaveLength(1);
      expect(err, ds).toContain("cannot read the eval dataset");
    }
    expect(out).toBe("");
  });

  test("eval main() returns 2 with one stderr line, no table and no baseline for a dataset with no case, a truth file with no diff, or a diff with no truth file (D2-M5)", async () => {
    const baseline = join(dir, "baseline.json");
    const ds = (name: string, files: string[]): string => {
      const d = join(dir, name);
      mkdirSync(d);
      for (const f of files) writeFileSync(join(d, f), f.endsWith(".json") ? JSON.stringify({ kind: "clean" }) : "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n");
      return d;
    };
    const rows: Array<[string, string]> = [
      ["an empty folder", ds("empty", [])],
      ["only a truth file", ds("truth-only", ["a.truth.json"])],
      ["one case and a truth file with no diff", ds("orphan-truth", ["a.diff", "a.truth.json", "b.truth.json"])],
      ["one case and a diff with no truth file", ds("orphan-diff", ["a.diff", "a.truth.json", "b.diff"])],
    ];
    for (const [name, path] of rows) {
      err = "";
      out = "";
      expect(await evalMain(["--write-baseline"], { DATASET_DIR: path, BASELINE_PATH: baseline }, { provider: plainFailure }), name).toBe(2);
      expect({ name, lines: err.trimEnd().split("\n").length, table: out, baseline: existsSync(baseline) }).toEqual({ name, lines: 1, table: "", baseline: false });
      expect(err, name).toContain("cannot read the eval dataset");
    }
  });
});

describe("CLI: an unexpected throw is exit 4 and one stderr line, with no stack trace and no local path", () => {
  const expectOneSafeLine = (): void => {
    const lines = err.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("internal error (");
    expect(err).not.toContain(dir);
    expect(err).not.toContain(tmpdir());
    expect(err).not.toMatch(/^\s+at /m);
  };

  test("review main(): stdout throws while the report is written", async () => {
    process.stdout.write = (() => {
      throw new Error(`EPIPE: broken pipe, write ${dir}`);
    }) as typeof process.stdout.write;
    await expect(reviewMain(["examples/demo.diff"], {})).resolves.toBe(4);
    expectOneSafeLine();
  });

  test("eval main(): --write-baseline into a path that is a directory is a usage error, exit 2, after the table is printed (C2-N5)", async () => {
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: dir })).toBe(2);
    expect(err).toBe(`cannot write the baseline to ${dir} (EISDIR)\n`);
    expect(out).toStartWith("## Eval scoreboard");
  });

  test("review main(): a message that cannot name a path is shown", async () => {
    const deps = {
      get provider(): LLMProvider {
        throw new TypeError("no provider today");
      },
    };
    await expect(reviewMain(["examples/demo.diff"], {}, deps)).resolves.toBe(4);
    expect(err).toBe("internal error (TypeError): no provider today\n");
  });

  test("review main(): a multi-line message prints only its first line", async () => {
    const deps = {
      get provider(): LLMProvider {
        throw new Error("first line\nsecond line\r\nthird line");
      },
    };
    await expect(reviewMain(["examples/demo.diff"], {}, deps)).resolves.toBe(4);
    expect(err).toBe("internal error (Error): first line\n");
  });

  test("eval main(): an unexpected throw (the provider cannot be built) is exit 4", async () => {
    const deps = {
      get provider(): LLMProvider {
        throw new TypeError("no provider today");
      },
    };
    await expect(evalMain([], {}, deps)).resolves.toBe(4);
    expect(err).toBe("internal error (TypeError): no provider today\n");
  });

  test("the label shows an error code only when it looks like one, and never a path (C2-N1)", async () => {
    const withCode = (code: string) => Object.assign(new Error("x"), { code });
    const throwing = (e: Error) => ({
      get provider(): LLMProvider {
        throw e;
      },
    });
    await expect(reviewMain(["examples/demo.diff"], {}, throwing(withCode("C:\\Users\\someone")))).resolves.toBe(4);
    expect(err).toBe("internal error (Error): x\n");
    err = "";
    const named = new Error("x");
    named.name = "C:/Users/someone";
    await expect(reviewMain(["examples/demo.diff"], {}, throwing(named))).resolves.toBe(4);
    expect(err).toBe("internal error (unknown): x\n");
    expect(errorLabel(withCode("EISDIR"))).toBe("EISDIR");
    expect(errorLabel(withCode("ERR_INVALID_ARG_TYPE"))).toBe("ERR_INVALID_ARG_TYPE");
    expect(errorLabel(withCode("eisdir"))).toBe("Error");
    const twoLines = new Error("x");
    twoLines.name = "Error\nsecond";
    expect(errorLabel(twoLines)).toBe("unknown");
  });

  test("an error whose message getter throws still gives one line and exit 4 (C2-N4)", async () => {
    const e = new Error("x");
    Object.defineProperty(e, "message", {
      get(): string {
        throw new Error("getter");
      },
    });
    const deps = {
      get provider(): LLMProvider {
        throw e;
      },
    };
    await expect(reviewMain(["examples/demo.diff"], {}, deps)).resolves.toBe(4);
    expect(err).toBe("internal error (unknown)\n");
  });

  test("errorLabel never throws: a name or code getter that throws gives unknown (C3-N8)", () => {
    for (const key of ["name", "code"]) {
      const e = new Error("x");
      Object.defineProperty(e, key, {
        get(): string {
          throw new Error("getter");
        },
      });
      expect(() => errorLabel(e), key).not.toThrow();
      expect(errorLabel(e), key).toBe("unknown");
    }
  });

  test("errorLabel never throws on a revoked Proxy or a Proxy whose getPrototypeOf trap throws: both give unknown (C5-M2)", () => {
    const revocable = Proxy.revocable(new Error("x"), {});
    revocable.revoke();
    const trapProto = new Proxy(new Error("x"), {
      getPrototypeOf(): object | null {
        throw new Error("trap");
      },
    });
    for (const [label, e] of [["revoked", revocable.proxy], ["getPrototypeOf trap", trapProto]] as const) {
      expect(() => errorLabel(e), label).not.toThrow();
      expect(errorLabel(e), label).toBe("unknown");
    }
  });

  test("the exit-4 line carries no control character, from the message or the name (C3-N8)", async () => {
    const e = new Error("bad\u001b[2Jthing\rback");
    e.name = "Error\u001b[31m";
    const deps = {
      get provider(): LLMProvider {
        throw e;
      },
    };
    await expect(reviewMain(["examples/demo.diff"], {}, deps)).resolves.toBe(4);
    expect(err).toBe("internal error (unknown): bad [2Jthing back\n");
    expect(errorLabel(e)).toBe("unknown");
  });

  test("eval main(): the baseline-write warning carries no control character from the path (C3-N8)", async () => {
    const path = join(dir, "no\u001b[31mfolder", "baseline.json");
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: path })).toBe(2);
    expect(err).toStartWith("cannot write the baseline to ");
    expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(err)).toBe(false);
  });
});

describe("eval: an unknown argument is a usage error (T10-M3)", () => {
  test("a misspelt --write-baseline exits 2 with one stderr line naming it, prints no table and writes nothing", async () => {
    const path = join(dir, "baseline.json");
    for (const argv of [["--write-baselin"], ["--write-baseline", "extra"]]) {
      err = "";
      expect(await evalMain(argv, { BASELINE_PATH: path }), argv.join(" ")).toBe(2);
      expect(err.trimEnd().split("\n"), argv.join(" ")).toHaveLength(1);
      expect(err, argv.join(" ")).toContain(argv.at(-1)!);
    }
    expect(out).toBe("");
    expect(existsSync(path)).toBe(false);
  });
});

describe("CLI: the report is written before the trace file, and a trace that cannot be written is a warning", () => {
  const traceFor = (content: string): string => join("runs", `run-${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 8)}.jsonl`);

  test("review main(): when the report reaches stdout the trace file does not exist yet", async () => {
    const content = ["diff --git a/order.ts b/order.ts", "--- a/order.ts", "+++ b/order.ts", "@@ -1 +1 @@", "-report first", "+report first, then the trace", ""].join("\n");
    const path = join(dir, "order.diff");
    writeFileSync(path, content);
    const tracePath = traceFor(content);
    rmSync(tracePath, { force: true });
    const traceExisted: boolean[] = [];
    process.stdout.write = ((s: string | Uint8Array) => (traceExisted.push(existsSync(tracePath)), (out += String(s)), true)) as typeof process.stdout.write;
    try {
      expect(await reviewMain([path], {}, { provider: plannerOnly([]) })).toBe(0);
      expect(out).toContain("**Status:** success");
      expect(err).toContain(`trace written to ${tracePath}`);
      expect(traceExisted).toEqual([false]);
      expect(existsSync(tracePath)).toBe(true);
    } finally {
      rmSync(tracePath, { force: true });
    }
  });

  test("review CLI process: with `runs` taken by a file, the report is on stdout, exit 0, and stderr has one warning line", () => {
    const cwd = mkdtempSync(join(tmpdir(), "quorum-cli-cwd-"));
    try {
      writeFileSync(join(cwd, "runs"), "a file where the trace folder would go");
      const env: Record<string, string | undefined> = { ...process.env, PROVIDER: "replay", FIXTURES_DIR: resolve("fixtures/llm") };
      delete env["ANTHROPIC_API_KEY"];
      const r = spawnSync(process.execPath, [resolve("src/cli/review.ts"), resolve("examples/demo.diff")], { cwd, env, encoding: "utf8", timeout: 60_000 });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("**Status:** success");
      const warnings = r.stderr.split("\n").filter((l) => l.startsWith("warning"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toStartWith(`warning: trace not written to ${traceFor(readFileSync("examples/demo.diff", "utf8"))} (`);
      expect(r.stderr).not.toContain("trace written to");
      expect(r.stderr).not.toContain(cwd);
      expect(r.stderr).not.toMatch(/^\s+at /m);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("eval: a case whose run is not success gives exit 1 and no baseline", () => {
  test("every case failed: the table is printed, every case is named on stderr, exit 1, nothing written", async () => {
    const path = join(dir, "baseline.json");
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: path }, { provider: plainFailure })).toBe(1);
    expect(existsSync(path)).toBe(false);
    for (const name of readdirSync("eval/dataset").filter((f) => f.endsWith(".diff")).map((f) => f.slice(0, -".diff".length))) {
      expect(out).toContain(`| ${name} |`);
      expect(err).toContain(`${name} (failed)`);
    }
    expect(err).toContain("baseline not written");
  });

  test("one partial case among clean ones: exit 1, only that case is named, nothing written", async () => {
    const ds = join(dir, "ds");
    mkdirSync(ds);
    const caseDiff = (file: string) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 1;", "+const b = 2;", ""].join("\n");
    writeFileSync(join(ds, "clean-one.diff"), caseDiff("ok.ts"));
    writeFileSync(join(ds, "clean-one.truth.json"), JSON.stringify({ kind: "clean" }));
    writeFileSync(join(ds, "gap-case.diff"), caseDiff("gap.ts"));
    writeFileSync(join(ds, "gap-case.truth.json"), JSON.stringify({ kind: "clean" }));
    // The planner selects every block it is shown; the reviewer of gap.ts cites a line outside its hunk, so that run is partial.
    const provider: LLMProvider = {
      async complete(req, schema) {
        const parsed =
          req.role === "planner"
            ? { items: [...req.user.matchAll(/^### file="(.*)" hunkIndex=(\d+)$/gm)].map((m) => ({ file: m[1], hunkIndex: Number(m[2]), concerns: ["security"], reason: "x" })) }
            : req.role === "reviewer"
              ? { findings: req.user.includes("gap.ts") ? [{ lineStart: 900, lineEnd: 900, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] : [] }
              : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    const path = join(dir, "baseline.json");
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: path, DATASET_DIR: ds }, { provider })).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(out).toContain("| clean-one | 0 / 0 | success |");
    expect(out).toContain("| gap-case | 0 / 0 | partial |");
    expect(err).toContain("gap-case (partial)");
    expect(err).not.toContain("clean-one (");
  });
});

describe("CLI: a partial run exits 0", () => {
  test("review main(): every finding rejected as outside its hunk gives Status partial, exit 0, and a partial aggregator trace", async () => {
    const provider: LLMProvider = {
      async complete(req, schema) {
        const parsed =
          req.role === "planner"
            ? { items: [{ file: "partial.ts", hunkIndex: 0, concerns: ["security"], reason: "x" }] }
            : { findings: [{ lineStart: 900, lineEnd: 900, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] };
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    const path = join(dir, "partial.diff");
    writeFileSync(path, ["diff --git a/partial.ts b/partial.ts", "--- a/partial.ts", "+++ b/partial.ts", "@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 1;", "+const b = 2;", ""].join("\n"));
    expect(await reviewMain([path], {}, { provider })).toBe(0);
    expect(out).toContain("**Status:** partial");
    const tracePath = /trace written to (\S+)/.exec(err)?.[1];
    expect(tracePath).toBeDefined();
    try {
      const records = readFileSync(tracePath!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; status: string });
      expect(records.find((r) => r.type === "aggregator")?.status).toBe("partial");
    } finally {
      rmSync(tracePath!, { force: true });
    }
  });
});

describe("CLI: the eval's match tolerance", () => {
  // One defect planted on line 2 of a nine-line hunk; the scripted reviewer reports a finding `offBy` lines away.
  const runWithFindingOffBy = async (offBy: number): Promise<string> => {
    const ds = join(dir, "ds");
    mkdirSync(ds);
    const body = Array.from({ length: 9 }, (_, i) => `+const line${i + 1} = ${i};`);
    writeFileSync(join(ds, "off.diff"), ["diff --git a/off.ts b/off.ts", "--- a/off.ts", "+++ b/off.ts", "@@ -0,0 +1,9 @@", ...body, ""].join("\n"));
    writeFileSync(join(ds, "off.truth.json"), JSON.stringify({ kind: "defect", defects: [{ defectId: "d1", file: "off.ts", lineStart: 2, lineEnd: 2, type: "null-deref", concern: "correctness", severity: "high", note: "n" }] }));
    const provider: LLMProvider = {
      async complete(req, schema) {
        const line = 2 + offBy;
        const parsed =
          req.role === "planner"
            ? { items: [{ file: "off.ts", hunkIndex: 0, concerns: ["correctness"], reason: "x" }] }
            : req.role === "reviewer"
              ? { findings: [{ lineStart: line, lineEnd: line, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] }
              : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    expect(await evalMain([], { DATASET_DIR: ds }, { provider })).toBe(0);
    return out.split("\n").find((l) => l.startsWith("| + keep rule (full pipeline) |"))!;
  };

  test("a finding three lines off the planted defect is a true positive", async () => {
    expect(await runWithFindingOffBy(3)).toBe("| + keep rule (full pipeline) | 100% | 100% | 0% | 1 | 0 | 0 | 0 |");
  });

  test("a finding four lines off the planted defect is a false positive and the defect is missed", async () => {
    expect(await runWithFindingOffBy(4)).toBe("| + keep rule (full pipeline) | 0% | 0% | 100% | 0 | 1 | 0 | 1 |");
  });
});

describe("CLI: the exit-code table the README's exit-code paragraph states (C6-I1)", () => {
  // Each row through the review CLI's main: the exit code, the report's Status (or "-" with no report), whether a
  // report was printed, and how many planner calls the run made. The README paragraph and its Limitations bullet
  // must say what this table shows.
  interface Script {
    planner?: unknown;
    reviewer?: (n: number) => unknown;
  }
  const scripted = (s: Script): { provider: LLMProvider; plannerCalls: () => number } => {
    let planner = 0;
    let reviewer = 0;
    return {
      plannerCalls: () => planner,
      provider: {
        async complete(req, schema) {
          let parsed: unknown;
          if (req.role === "planner") {
            planner += 1;
            parsed = s.planner;
          } else if (req.role === "reviewer") parsed = s.reviewer ? s.reviewer(reviewer++) : { findings: [] };
          else parsed = { outcome: "upheld", confidence: 0.9, reasoning: "r" };
          if (parsed instanceof Error) throw parsed;
          if (parsed === undefined) throw new Error(`no script for ${req.role}`);
          return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
        },
      },
    };
  };
  const text = (path: string, n = 3) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -0,0 +1,${n} @@`, ...Array.from({ length: n }, (_, i) => `+const v${i} = ${i};`)];
  const binaryNoHunk = (path: string) => [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `Binary files a/${path} and b/${path} differ`];
  const binaryWithHunk = (path: string) => [...binaryNoHunk(path), "@@ -1,1 +1,1 @@", "-x", "+y"];
  const noPath = ["diff --git a/x b/x", "--- /dev/null", "+++ /dev/null", "@@ -0,0 +1,1 @@", "+z"];
  const item = (file: string, hunkIndex: number, concerns: string[]) => ({ file, hunkIndex, concerns, reason: "x" });
  const finding = { findings: [{ lineStart: 1, lineEnd: 1, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] };
  const down = new Error("down");
  const both = { items: [item("a.ts", 0, ["security", "correctness"])] };

  type Row = { exit: number; status: string; report: "printed" | "none"; plannerCalls: number };
  const rows: Array<[string, string[], Script, Row]> = [
    ["the planner throws", text("a.ts"), { planner: down }, { exit: 1, status: "failed", report: "printed", plannerCalls: 1 }],
    ["every reviewer fails", text("a.ts"), { planner: both, reviewer: () => down }, { exit: 1, status: "failed", report: "printed", plannerCalls: 1 }],
    ["some reviewers fail", text("a.ts"), { planner: both, reviewer: (n) => (n === 0 ? down : finding) }, { exit: 0, status: "partial", report: "printed", plannerCalls: 1 }],
    ["every plan item is unknown", text("a.ts"), { planner: { items: [item("a.ts", 5, ["security"]), item("zz.ts", 0, ["security"])] } }, { exit: 1, status: "failed", report: "printed", plannerCalls: 1 }],
    ["every hunk is refused (a binary section with a hunk)", binaryWithHunk("img.png"), {}, { exit: 1, status: "failed", report: "printed", plannerCalls: 0 }],
    ["every hunk is refused (a section with no path)", noPath, {}, { exit: 1, status: "failed", report: "printed", plannerCalls: 0 }],
    ["an empty file", [""], {}, { exit: 1, status: "-", report: "none", plannerCalls: 0 }],
    ["a binary-only diff", binaryNoHunk("img.png"), {}, { exit: 1, status: "failed", report: "printed", plannerCalls: 0 }],
    ["a rename-only diff", ["diff --git a/old.ts b/new.ts", "similarity index 100%", "rename from old.ts", "rename to new.ts"], {}, { exit: 1, status: "-", report: "none", plannerCalls: 0 }],
    ["a mode-change-only diff", ["diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755"], {}, { exit: 1, status: "-", report: "none", plannerCalls: 0 }],
    ["plain diff -u output, with no line starting diff --git", ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+b"], {}, { exit: 1, status: "failed", report: "printed", plannerCalls: 0 }],
    ["a whole git log -p file whose lines end in a lone carriage return (one input line)", [["commit 1", "Author: A <a@b>", "", "    msg", "", ...text("a.ts")].join("\r")], {}, { exit: 1, status: "failed", report: "printed", plannerCalls: 0 }],
    ["one reviewable section and one binary section with no hunk", [...text("a.ts"), ...binaryNoHunk("img.png")], { planner: { items: [item("a.ts", 0, ["security"])] }, reviewer: () => finding }, { exit: 0, status: "partial", report: "printed", plannerCalls: 1 }],
    ["one reviewable section and one binary section with a hunk", [...text("a.ts"), ...binaryWithHunk("img.png")], { planner: { items: [item("a.ts", 0, ["security"])] }, reviewer: () => finding }, { exit: 0, status: "partial", report: "printed", plannerCalls: 1 }],
    ["the planner selects nothing, no coverage gap", text("a.ts"), { planner: { items: [] } }, { exit: 0, status: "success", report: "printed", plannerCalls: 1 }],
    ["the planner selects nothing, gap: a binary section with a hunk", [...text("a.ts"), ...binaryWithHunk("img.png")], { planner: { items: [] } }, { exit: 1, status: "failed", report: "printed", plannerCalls: 1 }],
    ["the planner selects nothing, gap: a repeated path", [...text("a.ts"), ...text("a.ts", 2)], { planner: { items: [] } }, { exit: 1, status: "failed", report: "printed", plannerCalls: 1 }],
    ["the planner selects nothing, gap: a section with no path", [...text("a.ts"), ...noPath], { planner: { items: [] } }, { exit: 1, status: "failed", report: "printed", plannerCalls: 1 }],
  ];

  for (const [name, lines, script, expected] of rows) {
    test(name, async () => {
      const path = join(dir, "row.diff");
      writeFileSync(path, [...lines, ""].join("\n"));
      const { provider, plannerCalls } = scripted(script);
      const exit = await reviewMain([path], {}, { provider });
      const tracePath = /trace written to (\S+)/.exec(err)?.[1];
      if (tracePath !== undefined) rmSync(tracePath, { force: true });
      const status = /^\*\*Status:\*\* (\w+)/m.exec(out)?.[1] ?? "-";
      expect({ exit, status, report: out.length > 0 ? "printed" : "none", plannerCalls: plannerCalls() }).toEqual(expected);
    });
  }

  // Usage rows (D2-M6): any number of arguments other than one is exit 2, with no report and no planner call.
  const usage: Array<[string, (path: string) => string[]]> = [
    ["no argument", () => []],
    ["two arguments", (p) => [p, p]],
    ["a diff file and an unknown flag", (p) => [p, "--verbose"]],
    ["three arguments", (p) => [p, "x.diff", "y.diff"]],
  ];
  for (const [name, argv] of usage) {
    test(`usage: ${name}`, async () => {
      const path = join(dir, "row.diff");
      writeFileSync(path, [...text("a.ts"), ""].join("\n"));
      const { provider, plannerCalls } = scripted({ planner: { items: [] } });
      const exit = await reviewMain(argv(path), {}, { provider });
      const tracePath = /trace written to (\S+)/.exec(err)?.[1];
      if (tracePath !== undefined) rmSync(tracePath, { force: true });
      expect({ exit, report: out.length > 0 ? "printed" : "none", plannerCalls: plannerCalls(), usage: err.startsWith("usage: review <diff-file>") }).toEqual({ exit: 2, report: "none", plannerCalls: 0, usage: true });
    });
  }
});

describe("CLI: a diff file that is not UTF-8 text is named as such (round B8, open item 4)", () => {
  const NOT_UTF8 = "no reviewable files in diff: the file is not UTF-8 text (for example UTF-16 from a shell redirect); save it as UTF-8\n";
  const diffText = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const le = (s: string): Buffer => Buffer.from(s, "utf16le");
  const rows: Array<[string, Buffer]> = [
    ["UTF-16LE with a byte order mark (a PowerShell 5 redirect)", Buffer.concat([Buffer.from([0xff, 0xfe]), le(diffText)])],
    ["UTF-16BE with a byte order mark", Buffer.concat([Buffer.from([0xfe, 0xff]), le(diffText).swap16()])],
    ["UTF-16LE with no byte order mark (a NUL byte, no mark)", le(diffText)],
    ["a UTF-16LE byte order mark alone (an empty redirect; no NUL byte)", Buffer.from([0xff, 0xfe])],
  ];
  for (const [name, bytes] of rows) {
    test(`${name}: exit 1, no report, and the line says to save it as UTF-8`, async () => {
      const path = join(dir, "u16.diff");
      writeFileSync(path, bytes);
      expect(await reviewMain([path], {}, { provider: plainFailure })).toBe(1);
      expect(out).toBe("");
      expect(err).toBe(NOT_UTF8);
    });
  }

  test("an empty UTF-8 file and a rename-only UTF-8 diff keep the old line", async () => {
    for (const text of ["", "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n"]) {
      err = "";
      const path = join(dir, "u8.diff");
      writeFileSync(path, text);
      expect(await reviewMain([path], {}, { provider: plainFailure })).toBe(1);
      expect(err).toBe("no reviewable hunk found in the input\n");
    }
  });
});

describe("CLI: UTF-16 text after a UTF-8 diff, and a NUL inside a hunk (round B10, I-1 and M-7)", () => {
  const NOT_UTF8 = "no reviewable files in diff: the file is not UTF-8 text (for example UTF-16 from a shell redirect); save it as UTF-8\n";
  /** The planner plans the given items; reviewers find nothing; verifiers uphold. */
  const planned = (items: unknown[]): LLMProvider => ({
    async complete(req, schema) {
      const parsed = req.role === "planner" ? { items } : req.role === "reviewer" ? { findings: [] } : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
      return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
    },
  });
  const runFile = async (bytes: Buffer, provider: LLMProvider) => {
    const path = join(dir, "b10.diff");
    writeFileSync(path, bytes);
    const exit = await reviewMain([path], {}, { provider });
    const tracePath = /trace written to (\S+)/.exec(err)?.[1];
    if (tracePath !== undefined) rmSync(tracePath, { force: true });
    return { exit, status: /^\*\*Status:\*\* (\w+)/m.exec(out)?.[1] ?? "-", notUtf8: err.startsWith(NOT_UTF8) };
  };

  test("real git diff output with UTF-16LE text appended prints a partial report whose gap names the first appended line", async () => {
    const bytes = readFileSync("tests/fixtures/git/git-diff-then-utf16le-append.diff");
    const r = await runFile(bytes, planned([{ file: "README.md", hunkIndex: 0, concerns: ["security"], reason: "x" }]));
    expect(r).toEqual({ exit: 0, status: "partial", notUtf8: false });
    expect(out.split("\n").filter((l) => l.startsWith("- diff ") && l.includes("first at input line 139"))).toHaveLength(1);
  });

  test("no hunk shown, a NUL, and a gap in a section: the report is printed (exit 1), not the not-UTF-8 line", async () => {
    const refused = "diff --git a/t.ts b/t.ts\n--- a/t.ts\n+++ b/t.ts\n@@ -1,3 +1,3 @@\n a\n\tb\n-c\n+eval(c)\n";
    const r = await runFile(Buffer.concat([Buffer.from(refused, "utf8"), Buffer.from("commit 2\r\n", "utf16le")]), planned([]));
    expect(r).toEqual({ exit: 1, status: "failed", notUtf8: false });
  });

  test("no hunk shown, a gap in a section, and a NUL in every line outside every hunk: the report is printed (exit 1), not the not-UTF-8 line", async () => {
    // A context-only hunk refuses its section and leaves no line outside it; the UTF-16LE text after it holds a NUL in each line.
    const refused = "diff --git a/k.ts b/k.ts\n--- a/k.ts\n+++ b/k.ts\n@@ -1,2 +1,2 @@\n x\n y\n";
    const r = await runFile(Buffer.concat([Buffer.from(refused, "utf8"), Buffer.from("commit 2\r\n", "utf16le")]), planned([]));
    expect(r).toEqual({ exit: 1, status: "failed", notUtf8: false });
  });

  test("plain diff -u --text output whose hunk holds a NUL gets a failed report (exit 1), not the not-UTF-8 line (I-N4)", async () => {
    // The shape of GNU `diff -u --text` of two files holding a NUL: no diff --git line, so every line is outside every section.
    const stamp = "\t2026-11-28 22:25:43.198798200 +0100";
    const text = `--- x.bin${stamp}\n+++ y.bin${stamp}\n@@ -1,3 +1,3 @@\n line one\n-k\u0000v = 1\n+k\u0000v = 2\n end\n`;
    const r = await runFile(Buffer.from(text, "utf8"), planned([]));
    expect(r).toEqual({ exit: 1, status: "failed", notUtf8: false });
  });

  test("a NUL inside a UTF-8 hunk body is reviewed: a report, exit 0 (M-7)", async () => {
    const r = await runFile(Buffer.from("diff --git a/z.ts b/z.ts\n--- a/z.ts\n+++ b/z.ts\n@@ -1 +1 @@\n-a\n+const s = \"\u0000\";\n", "utf8"), planned([]));
    expect(r).toEqual({ exit: 0, status: "success", notUtf8: false });
  });
});

describe("CLI: every stderr line that can carry text from a file, an error or the environment prints no control character (D3-M1)", () => {
  // C0 but LF, DEL, C1, the Unicode line and paragraph separators, and the bidirectional controls: what oneLine removes.
  const BAD = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u{2028}\u{2029}\u{061c}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/u;
  const NASTY = "x\u{202e}y\u009b31mRED\u{2028}z";
  /** The committed fixtures, each answer given one extra key holding NASTY: the hash still matches, the answer's schema refuses it (exit 3). */
  const nastyFixtures = (): string => {
    const fx = join(dir, "fx");
    cpSync("fixtures/llm", fx, { recursive: true });
    for (const f of readdirSync(fx)) {
      const j = JSON.parse(readFileSync(join(fx, f), "utf8"));
      const raw = JSON.parse(j.response.raw);
      raw[NASTY] = 1;
      j.response.raw = JSON.stringify(raw);
      writeFileSync(join(fx, f), JSON.stringify(j, null, 2));
    }
    return fx;
  };
  const check = (name: string, exit: number, want: number, lines: number): void => {
    expect({ name, exit, bad: BAD.test(err), lines: err.trimEnd().split("\n").length }).toEqual({ name, exit: want, bad: false, lines });
  };

  test("review main(): an unknown PROVIDER", async () => {
    check("PROVIDER", await reviewMain(["examples/demo.diff"], { PROVIDER: NASTY }), 2, 1);
  });

  test("review main(): a diff path that cannot be read", async () => {
    check("path", await reviewMain([join(dir, `${NASTY}.diff`)], {}), 2, 1);
  });

  test("review main(): a replay miss whose message holds a fixture's text", async () => {
    check("replay miss", await reviewMain(["examples/demo.diff"], { FIXTURES_DIR: nastyFixtures() }), 3, 2);
    expect(err).toContain("Unrecognized key");
    expect(out).toBe("");
  });

  test("eval main(): an unknown argument", async () => {
    check("argument", await evalMain([NASTY], {}), 2, 1);
  });

  test("eval main(): an unknown PROVIDER", async () => {
    check("PROVIDER", await evalMain([], { PROVIDER: NASTY }), 2, 1);
  });

  test("eval main(): a dataset that cannot be read", async () => {
    check("dataset", await evalMain([], { DATASET_DIR: join(dir, NASTY) }), 2, 1);
  });

  test("eval main(): a replay miss whose message holds a fixture's text", async () => {
    check("replay miss", await evalMain([], { FIXTURES_DIR: nastyFixtures() }), 3, 2);
    expect(err).toContain("Unrecognized key");
    expect(out).toBe("");
  });

  test("eval main(): the baseline path it wrote to", async () => {
    const baseline = join(dir, `${NASTY}.json`);
    expect(await evalMain(["--write-baseline"], { BASELINE_PATH: baseline })).toBe(0);
    expect(existsSync(baseline)).toBe(true);
    expect({ bad: BAD.test(err), written: err.includes("baseline written to ") }).toEqual({ bad: false, written: true });
  });

  test("eval main(): the names of the cases that did not run clean", async () => {
    const ds = join(dir, "ds");
    mkdirSync(ds);
    writeFileSync(join(ds, `${NASTY}.diff`), "diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts\n");
    writeFileSync(join(ds, `${NASTY}.truth.json`), JSON.stringify({ kind: "clean" }));
    expect(await evalMain([], { DATASET_DIR: ds }, { provider: plainFailure })).toBe(1);
    expect({ bad: BAD.test(err), named: err.includes("not every case ran clean: ") }).toEqual({ bad: false, named: true });
  });
});

describe("CLI: a provider that rejects with a value that gives no text (break-it 5, BI5-B1 and BI5-B2)", () => {
  test("three such values at three roles: the run degrades as for an Error, the failed node is listed, and no run says success with a task missing", async () => {
    type Req = Parameters<LLMProvider["complete"]>[0];
    // String() throws for the first; reading `message` throws for the second; the third's `message` is no string.
    const values: [string, () => unknown][] = [
      ["a null-prototype object", () => Object.create(null)],
      ["an Error whose message getter throws", () => Object.defineProperty(new Error("x"), "message", { get() { throw new Error("getter"); } })],
      ["an Error whose message is a number", () => Object.defineProperty(new Error("x"), "message", { value: 42 })],
    ];
    const roles: [string, (req: Req) => boolean][] = [
      ["the planner", (req) => req.role === "planner"],
      ["the security reviewer", (req) => req.role === "reviewer" && req.system.includes("specialising in security.")],
      ["every verifier", (req) => req.role === "verifier"],
    ];
    const replay = new ReplayProvider("fixtures/llm");
    const rows: unknown[] = [];
    const want: unknown[] = [];
    for (const [value, make] of values) {
      for (const [role, hit] of roles) {
        out = "";
        err = "";
        const provider: LLMProvider = { complete: (req, schema) => (hit(req) ? Promise.reject(make()) : replay.complete(req, schema)) };
        const exit = await reviewMain(["examples/demo.diff"], {}, { provider });
        const tracePath = /trace written to (\S+)/.exec(err)?.[1];
        if (tracePath !== undefined) rmSync(tracePath, { force: true });
        const status = /\*\*Status:\*\* (\w+)/.exec(out)?.[1] ?? "(no report)";
        const reviewed = /Reviewed (\d+) of (\d+) planned tasks/.exec(out);
        rows.push({
          case: `${value} at ${role}`,
          exit,
          status,
          reviewed: reviewed?.slice(1, 3).join(" of ") ?? "-",
          gaps: Number(/## Coverage gaps \((\d+)\)/.exec(out)?.[1] ?? 0),
          reasonListed: out.includes("unknown error"),
          kept: /## Findings \((?:\d+ issues?, from )?(\d+) kept/.exec(out)?.[1] ?? "-",
          unverifiedMarks: out.split("unverified (verifier failed)").length - 1,
          successWithATaskMissing: status === "success" && reviewed !== null && reviewed[1] !== reviewed[2],
        });
        const base = { case: `${value} at ${role}`, reasonListed: true, successWithATaskMissing: false };
        if (role === "the planner") want.push({ ...base, exit: 1, status: "failed", reviewed: "-", gaps: 1, kept: "0", unverifiedMarks: 0 });
        else if (role === "the security reviewer") want.push({ ...base, exit: 0, status: "partial", reviewed: "1 of 2", gaps: 1, kept: "2", unverifiedMarks: 0 });
        else want.push({ ...base, exit: 0, status: "partial", reviewed: "2 of 2", gaps: 3, kept: "3", unverifiedMarks: 2 });
      }
    }
    expect(rows).toEqual(want);
  });
});

describe("CLI: a provider that rejects with a value that cannot be inspected (re-review C14, N-I-1)", () => {
  test("a Proxy whose traps throw and a revoked Proxy at four roles: the run degrades, the node is listed with its reason, no exit 4, no success with a task missing", async () => {
    type Req = Parameters<LLMProvider["complete"]>[0];
    // `instanceof` reads the value's prototype: the first trap throws, the revoked Proxy throws a TypeError.
    const traps = ["get", "set", "has", "getPrototypeOf", "setPrototypeOf", "ownKeys", "getOwnPropertyDescriptor", "defineProperty", "deleteProperty", "isExtensible", "preventExtensions", "apply", "construct"];
    const allTraps = new Proxy({}, Object.fromEntries(traps.map((t) => [t, () => { throw new Error(`trap ${t}`); }])));
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const values: [string, () => unknown][] = [
      ["a Proxy whose every trap throws", () => allTraps],
      ["a revoked Proxy", () => revocable.proxy],
    ];
    const roles: [string, (req: Req) => boolean][] = [
      ["the planner", (req) => req.role === "planner"],
      ["the security reviewer", (req) => req.role === "reviewer" && req.system.includes("specialising in security.")],
      ["every reviewer", (req) => req.role === "reviewer"],
      ["every verifier", (req) => req.role === "verifier"],
    ];
    const replay = new ReplayProvider("fixtures/llm");
    const rows: unknown[] = [];
    const want: unknown[] = [];
    for (const [value, make] of values) {
      for (const [role, hit] of roles) {
        out = "";
        err = "";
        const provider: LLMProvider = { complete: (req, schema) => (hit(req) ? Promise.reject(make()) : replay.complete(req, schema)) };
        const exit = await reviewMain(["examples/demo.diff"], {}, { provider });
        const tracePath = /trace written to (\S+)/.exec(err)?.[1];
        if (tracePath !== undefined) rmSync(tracePath, { force: true });
        const status = /\*\*Status:\*\* (\w+)/.exec(out)?.[1] ?? "(no report)";
        const reviewed = /Reviewed (\d+) of (\d+) planned tasks/.exec(out);
        rows.push({
          case: `${value} at ${role}`,
          exit,
          status,
          gapLines: out.split("\n").filter((l) => /^- (planner|reviewer|verifier)\b/.test(l)),
          successWithATaskMissing: status === "success" && reviewed !== null && reviewed[1] !== reviewed[2],
        });
        const base = { case: `${value} at ${role}`, successWithATaskMissing: false };
        const sec = "- reviewer (security) on src/users.ts · unknown error";
        const cor = "- reviewer (correctness) on src/users.ts · unknown error";
        const ver = (c: string) => `- verifier (${c}) on src/users.ts · unknown error`;
        if (role === "the planner") want.push({ ...base, exit: 1, status: "failed", gapLines: ["- planner · unknown error"] });
        else if (role === "the security reviewer") want.push({ ...base, exit: 0, status: "partial", gapLines: [sec] });
        else if (role === "every reviewer") want.push({ ...base, exit: 1, status: "failed", gapLines: [sec, cor] });
        else want.push({ ...base, exit: 0, status: "partial", gapLines: [ver("security"), ver("correctness"), ver("correctness")] });
      }
    }
    expect(rows).toEqual(want);
  });
});

describe("CLI: a provider that rejects with a fatal error whose message cannot be read (re-review C15, C15-I-1)", () => {
  test("three such values at four roles and at the eval's planner: exit 3, the line \"unknown error\" and the replay hint, no report", async () => {
    type Req = Parameters<LLMProvider["complete"]>[0];
    class NoMessage extends FatalProviderError {
      override get message(): string {
        throw new Error("message getter");
      }
    }
    const values: [string, () => unknown][] = [
      ["a subclass whose message getter throws", () => new NoMessage()],
      ["a fatal error whose message is a number", () => Object.defineProperty(new FatalProviderError("x"), "message", { value: 42 })],
      ["a Proxy around a fatal error whose get trap throws", () => new Proxy(new FatalProviderError("x"), { get() { throw new Error("get trap"); } })],
    ];
    const roles: [string, (req: Req) => boolean][] = [
      ["the planner", (req) => req.role === "planner"],
      ["the security reviewer", (req) => req.role === "reviewer" && req.system.includes("specialising in security.")],
      ["every reviewer", (req) => req.role === "reviewer"],
      ["every verifier", (req) => req.role === "verifier"],
    ];
    const replay = new ReplayProvider("fixtures/llm");
    const row = (c: string, exit: number) => {
      const lines = err.split("\n");
      return { case: c, exit, out, lines: lines.length, first: lines[0], hint: lines[1]?.startsWith("Replay mode only knows the committed") && lines[1].includes("PROVIDER=live") };
    };
    const rows: unknown[] = [];
    const want: unknown[] = [];
    for (const [value, make] of values) {
      for (const [role, hit] of roles) {
        out = "";
        err = "";
        const provider: LLMProvider = { complete: (req, schema) => (hit(req) ? Promise.reject(make()) : replay.complete(req, schema)) };
        rows.push(row(`review: ${value} at ${role}`, await reviewMain(["examples/demo.diff"], {}, { provider })));
        want.push({ case: `review: ${value} at ${role}`, exit: 3, out: "", lines: 3, first: "unknown error", hint: true });
      }
      out = "";
      err = "";
      const provider: LLMProvider = { complete: (req, schema) => (req.role === "planner" ? Promise.reject(make()) : replay.complete(req, schema)) };
      rows.push(row(`eval: ${value} at the planner`, await evalMain([], {}, { provider })));
      want.push({ case: `eval: ${value} at the planner`, exit: 3, out: "", lines: 3, first: "unknown error", hint: true });
    }
    expect(rows).toEqual(want);
  });
});

/** The planner plans `file` hunk 0 for security; the reviewer flags its window's first new line; the verifier upholds. */
function flagsFirstNewLine(file: string): LLMProvider {
  return {
    async complete(req, schema) {
      const line = Number(/^\s*(\d+) [+ ] /m.exec(req.user)?.[1] ?? 1);
      const parsed =
        req.role === "planner"
          ? { items: [{ file, hunkIndex: 0, concerns: ["security"], reason: "x" }] }
          : req.role === "reviewer"
            ? { findings: [{ lineStart: line, lineEnd: line, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] }
            : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
      return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
    },
  };
}

describe("CLI: a million unread lines after a section's last hunk (sweep D1, I-4)", () => {
  test("review main() gives a partial report whose gap counts every line, exit 0, with no internal error", async () => {
    const path = join(dir, "million.diff");
    writeFileSync(path, "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n" + "junk line\n".repeat(1_000_000));
    const code = await reviewMain([path], {}, { provider: flagsFirstNewLine("x.ts") });
    const tracePath = /trace written to (\S+)/.exec(err)?.[1];
    if (tracePath !== undefined) rmSync(tracePath, { force: true });
    expect({ code, status: /\*\*Status:\*\* (\w+)/.exec(out)?.[1], gap: out.includes("1000000 line(s) outside every hunk, first at input line 7: not reviewed"), internal: err.includes("internal error") }).toEqual({ code: 0, status: "partial", gap: true, internal: false });
  });
});

/** The planner plans every block it is shown for security; each reviewer flags its window's first new line; verifiers uphold. */
const plansEveryShownHunk: LLMProvider = {
  async complete(req, schema) {
    const blocks = [...req.user.matchAll(/^### file="(.*)" hunkIndex=(\d+)$/gm)].map((m) => ({ file: m[1]!, hunkIndex: Number(m[2]), concerns: ["security"], reason: "x" }));
    const line = Number(/^\s*(\d+) [+ ] /m.exec(req.user)?.[1] ?? 1);
    const parsed =
      req.role === "planner"
        ? { items: blocks }
        : req.role === "reviewer"
          ? { findings: [{ lineStart: line, lineEnd: line, severity: "high", title: "t", rationale: "r", suggestedFix: null, confidence: 0.9 }] }
          : { outcome: "upheld", confidence: 0.9, reasoning: "r" };
    return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
  },
};

describe("CLI: where a finding prints on a diff of a repository with a top-level a/ folder (sweep D1, I-2)", () => {
  // Real git outputs of one throwaway repository with a top-level folder a/ (tests/fixtures/git).
  const rows: Array<[string, string[]]> = [
    ["git-diff-R-top-level-a", ["a/x.ts:1", "x.ts:1"]],
    ["git-diff-top-level-a", ["a/x.ts:1", "x.ts:1"]],
  ];
  for (const [name, locations] of rows) {
    test(`review main() on ${name}: success, each finding on the changed file's path, no repeats-path gap`, async () => {
      out = "";
      err = "";
      const code = await reviewMain([`tests/fixtures/git/${name}.diff`], {}, { provider: plansEveryShownHunk });
      const tracePath = /trace written to (\S+)/.exec(err)?.[1];
      if (tracePath !== undefined) rmSync(tracePath, { force: true });
      const printed = out.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.split(" · ")[1]).sort();
      expect({ code, status: /\*\*Status:\*\* (\w+)/.exec(out)?.[1], printed, repeats: out.includes("repeats path") }).toEqual({ code: 0, status: "success", printed: locations, repeats: false });
    });
  }

  // Known limit (README): with --no-prefix (or diff.noprefix) a file under a top-level folder a/ or b/ is reported
  // under the path without that folder; when a file of that shorter path is also in the diff, its section is listed
  // as a repeat and not reviewed. Each value below is what the run gives.
  const limit = async (name: string) => {
    out = "";
    err = "";
    const code = await reviewMain([`tests/fixtures/git/${name}.diff`], {}, { provider: plansEveryShownHunk });
    const tracePath = /trace written to (\S+)/.exec(err)?.[1];
    if (tracePath !== undefined) rmSync(tracePath, { force: true });
    const printed = out.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.split(" · ")[1]).sort();
    return { code, status: /\*\*Status:\*\* (\w+)/.exec(out)?.[1], printed, gaps: out.split("\n").filter((l) => l.endsWith(": not reviewed")) };
  };
  test("known limit (README): --no-prefix, only a/x.ts changed: success, its finding prints on x.ts:1", async () => {
    expect(await limit("git-diff-no-prefix-top-level-a")).toEqual({ code: 0, status: "success", printed: ["x.ts:1"], gaps: [] });
  });
  test("known limit (README): --no-prefix, a/x.ts and x.ts changed: partial, the a/x.ts finding prints on x.ts:1 and the real x.ts section is listed as a repeat, not reviewed", async () => {
    expect(await limit("git-diff-no-prefix-top-level-a-and-root")).toEqual({
      code: 0,
      status: "partial",
      printed: ["x.ts:1"],
      gaps: ["- diff on x.ts · repeats path x.ts of an earlier section (section 2, hunk 0): not reviewed"],
    });
  });
  test("known limit (README): --no-prefix -M, a/moved.ts renamed to b/moved.ts: success, its finding prints on moved.ts:2", async () => {
    expect(await limit("git-diff-no-prefix-M-rename-a-to-b")).toEqual({ code: 0, status: "success", printed: ["moved.ts:2"], gaps: [] });
  });
});
