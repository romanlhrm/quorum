import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { loadCases, main as evalMain, MATCH_TOLERANCE } from "../../src/cli/eval.ts";
import { main as reviewMain } from "../../src/cli/review.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_KEEP } from "../../src/config.ts";
import type { LLMProvider } from "../../src/domain/ports/llm-provider.ts";
import { runEval, type EvalResult } from "../../src/eval/run-eval.ts";
import { renderEvalTable } from "../../src/render/eval-table.ts";

const README = "README.md";
const BASELINE = "eval/baseline.json";

function lines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd());
}

/** The lines strictly between two marker lines, each of which must appear exactly once, in order. */
function between(all: string[], start: string, end: string): string[] {
  const s = all.flatMap((l, i) => (l.trim() === start ? [i] : []));
  const e = all.flatMap((l, i) => (l.trim() === end ? [i] : []));
  if (s.length !== 1 || e.length !== 1 || s[0]! >= e[0]!) {
    throw new Error(`${README} must hold exactly one ${start} line followed by one ${end} line`);
  }
  return all.slice(s[0]! + 1, e[0]!);
}

/** Drop one blank line from each end of a region. */
function trimOneBlank(region: string[]): string[] {
  const out = [...region];
  if (out[0] === "") out.shift();
  if (out[out.length - 1] === "") out.pop();
  return out;
}

function readme(): string[] {
  return lines(readFileSync(README, "utf8"));
}

/** A missing baseline file is an error, never a pass. */
function readBaseline(): EvalResult {
  if (!existsSync(BASELINE)) throw new Error(`${BASELINE} is missing; run \`bun run eval --write-baseline\``);
  return JSON.parse(readFileSync(BASELINE, "utf8")) as EvalResult;
}

/** The report `bun run review examples/demo.diff` prints, replayed from the committed fixtures. */
async function renderedDemo(): Promise<string[]> {
  let out = "";
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = ((s: string | Uint8Array) => ((out += String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await reviewMain(["examples/demo.diff"], {})).toBe(0);
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  return lines(out);
}

/** What `bun run eval` prints to stdout, from the committed fixtures. */
async function evalStdout(): Promise<string[]> {
  let out = "";
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = ((s: string | Uint8Array) => ((out += String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await evalMain([], {})).toBe(0);
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  return lines(out);
}

const EXACT_LINES =["#", "**Status:**", "_Kept by"];

describe("README eval region", () => {
  test("equals the rendered eval baseline", () => {
    const region = trimOneBlank(between(readme(), "<!-- eval:start -->", "<!-- eval:end -->"));
    const rendered = lines(renderEvalTable(readBaseline()));
    rendered.pop(); // the newline that ends the render
    expect(region).toEqual(rendered);
  });

  test("equals what the eval CLI prints", async () => {
    const region = trimOneBlank(between(readme(), "<!-- eval:start -->", "<!-- eval:end -->"));
    const printed = await evalStdout();
    printed.pop(); // the newline that ends the table
    expect(region).toEqual(printed);
  });

  test("sits outside a code fence", () => {
    const all = readme();
    const start = all.findIndex((l) => l.trim() === "<!-- eval:start -->");
    expect(start).toBeGreaterThan(0);
    expect(all.slice(0, start).filter((l) => l.startsWith("```")).length % 2).toBe(0);
  });

  test("no percentage is stated outside the region", () => {
    const all = readme();
    const start = all.findIndex((l) => l.trim() === "<!-- eval:start -->");
    const end = all.findIndex((l) => l.trim() === "<!-- eval:end -->");
    const outside = [...all.slice(0, start), ...all.slice(end + 1)];
    expect(outside.filter((l) => /\d\s*%/.test(l))).toEqual([]);
  });
});

describe("README demo block", () => {
  test("the block matches the rendered report line for line", async () => {
    const block = trimOneBlank(between(readme(), "<!-- demo:start -->", "<!-- demo:end -->"));
    expect(block[0]).toBe("```");
    expect(block[block.length - 1]).toBe("```");
    const body = block.slice(1, -1);
    expect(body.length).toBeGreaterThan(0);

    const rendered = await renderedDemo();
    rendered.pop(); // the newline that ends the report
    // Same number of lines: a missing or extra line is a failure.
    expect(body.length).toBe(rendered.length);
    body.forEach((line, i) => {
      const r = rendered[i]!;
      const exact = EXACT_LINES.some((p) => line.startsWith(p)) || line === "";
      // Only a line that is not exact may be cut, and only by a trailing " ...".
      const ok = exact ? line === r : line === r || (line.endsWith(" ...") && r.startsWith(line.slice(0, -4)) && line.length > 4);
      expect({ i, line, ok }).toEqual({ i, line, ok: true });
    });
    expect(body.some((l) => l.startsWith("**Status:**"))).toBe(true);
    expect(body.some((l) => l.startsWith("## Findings"))).toBe(true);
    expect(body.some((l) => l.startsWith("_Kept by"))).toBe(true);
  });
});

describe("README claims about the committed data", () => {
  test("the reviewers returned 10 findings and the same-lens dedupe left 7 (Limitations)", async () => {
    const inner = new ReplayProvider("fixtures/llm");
    let raw = 0;
    const provider: LLMProvider = {
      async complete(req, schema) {
        const result = await inner.complete(req, schema);
        if (req.role === "reviewer") raw += (result.parsed as { findings: unknown[] }).findings.length;
        return result;
      },
    };
    let t = 0;
    const clock = { now: () => (t += 1) };
    const result = await runEval(loadCases("eval/dataset"), { provider, cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, clock }, MATCH_TOLERANCE);
    const row = result.withoutVerifier;
    expect({ raw, afterDedupe: row.tp + row.fp + row.dup }).toEqual({ raw: 10, afterDedupe: 7 });
    expect(readFileSync(README, "utf8")).toContain("the reviewers returned 10 findings and the dedupe left 7");
  });
});
