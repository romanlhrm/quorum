import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { TIERS } from "../../src/adapters/llm/tier-config.ts";
import { loadCases, main as evalMain, MATCH_TOLERANCE } from "../../src/cli/eval.ts";
import { main as reviewMain } from "../../src/cli/review.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_KEEP } from "../../src/config.ts";
import { decideKeep } from "../../src/domain/agents/decide-keep.ts";
import type { RawFinding } from "../../src/domain/schemas/finding.ts";
import type { VerifierVerdict } from "../../src/domain/schemas/verdict.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import { runReview } from "../../src/domain/orchestrator.ts";
import type { LLMProvider } from "../../src/domain/ports/llm-provider.ts";
import { runEval, type EvalResult } from "../../src/eval/run-eval.ts";
import { renderEvalTable } from "../../src/render/eval-table.ts";

const README = "README.md";
const loadDiff = (path: string) => parseDiff(readFileSync(path, "utf8"));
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
      const exact = EXACT_LINES.some((p) => r.startsWith(p)) || r === "";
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

  const readmeText = (): string => readFileSync(README, "utf8");
  const tick = () => {
    let t = 0;
    return { now: () => (t += 1) };
  };

  test("the verifier upheld all 7 findings and refuted none, so its row equals the first row (Reading the scoreboard)", () => {
    const b = readBaseline();
    expect(b.verdicts).toEqual({ upheld: 7, refuted: 0, unverified: 0 });
    expect(b.verifierOnly).toEqual(b.withoutVerifier);
    expect(b.withoutVerifier.findings).toBe(7);
    const text = readmeText();
    for (const sentence of ["the verifier refutes nothing", "upheld every recorded finding and refuted none", "On these seven findings"]) expect(text).toContain(sentence);
  });

  test("recall is 100% in all three rows and the dataset has three single-defect cases and two clean ones", () => {
    const b = readBaseline();
    expect([b.withoutVerifier.recall, b.verifierOnly.recall, b.withVerifier.recall]).toEqual([1, 1, 1]);
    const kinds = loadCases("eval/dataset").map((c) => [c.name, c.truth.kind === "defect" ? c.truth.defects.length : 0]);
    expect(kinds).toEqual([["coerced-id-sql", 0], ["const-table-sql", 0], ["n-plus-one", 1], ["null-deref", 1], ["sql-injection", 1]]);
  });

  test("the one finding the keep rule dropped is a low-severity 'Redundant intermediate variable' note with one vote, upheld (Reading the scoreboard)", async () => {
    const b = readBaseline();
    expect(b.perCase.reduce((n, c) => n + c.total - c.kept, 0)).toBe(1);
    const c = loadCases("eval/dataset").find((x) => x.name === "const-table-sql")!;
    const { report } = await runReview(c.diff, { provider: new ReplayProvider("fixtures/llm"), cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, runId: "readme-claims", clock: tick() });
    expect(report.droppedFindings.map((f) => [f.title.startsWith("Redundant intermediate variable"), f.severity, f.reviewerVotes, f.droppedBy, f.verdict.outcome])).toEqual([[true, "low", 1, "keep-rule", "upheld"]]);
    expect(readmeText()).toContain('low-severity "Redundant intermediate variable" note on the constant-table case, with one vote');
  });

  test("the sweep has four thresholds, each stricter one raises precision, and the last costs recall (Reading the scoreboard)", () => {
    const sweep = readBaseline().sensitivity;
    expect(sweep.map((s) => s.threshold)).toEqual([0.6, 0.75, 0.85, 0.95]);
    for (let i = 1; i < sweep.length; i++) expect(sweep[i]!.score.precision).toBeGreaterThan(sweep[i - 1]!.score.precision);
    expect(sweep[3]!.score.recall).toBeLessThan(sweep[0]!.score.recall);
    expect(sweep.slice(0, 3).map((s) => s.score.recall)).toEqual([1, 1, 1]);
  });

  test("the model ids and the recording date in the README are the code's and the fixtures'", () => {
    const text = readmeText();
    const short = (m: string) => m.replace(/^claude-/, "");
    expect(TIERS.planner.model).toBe(TIERS.verifier.model);
    expect(text).toContain(`Pinned IDs as of June 2026: \`${TIERS.planner.model}\`, \`${TIERS.reviewer.model}\``);
    expect(text).toContain(`(${short(TIERS.planner.model)} for planner and verifier, ${short(TIERS.reviewer.model)} for reviewers) on 2026-06-18`);
    expect(text).toContain("planner: " + TIERS.planner.model + " · reviewer: " + TIERS.reviewer.model + " · verifier: " + TIERS.verifier.model);
    const fixtures = readdirSync("fixtures/llm").map((f) => JSON.parse(readFileSync(`fixtures/llm/${f}`, "utf8")) as { request: { model: string }; response: { model: string; recordedAt: string; usage: { inputTokens: number } } });
    for (const f of fixtures) {
      expect({ model: f.response.model, same: f.request.model === f.response.model, date: f.response.recordedAt.slice(0, 10) }).toEqual({ model: f.request.model, same: true, date: "2026-06-18" });
      expect([TIERS.planner.model, TIERS.reviewer.model]).toContain(f.request.model);
      if (f.request.model === TIERS.reviewer.model) expect(f.response.usage.inputTokens).toBe(3);
    }
  });

  test("the demo trace holds one planner, two reviewers, three verifiers and one aggregator, and the aggregator has no model or tokens", async () => {
    const demo = loadDiff("examples/demo.diff");
    const { trace } = await runReview(demo, { provider: new ReplayProvider("fixtures/llm"), cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, runId: "readme-claims", clock: tick() });
    const of = (type: string) => trace.filter((r) => r.type === type);
    expect(["planner", "reviewer", "verifier", "aggregator"].map((t) => of(t).length)).toEqual([1, 2, 3, 1]);
    expect(of("reviewer").map((r) => r.concern).sort()).toEqual(["correctness", "security"]);
    expect([of("aggregator")[0]!.model, of("aggregator")[0]!.tokens]).toEqual([null, null]);
  });

  test("the data sentences about the demo diff and the eval dataset hold (Example, Reading the scoreboard)", () => {
    const added = (path: string) => readFileSync(path, "utf8").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
    const demo = added("examples/demo.diff");
    expect(demo.some((l) => l.includes(`"SELECT * FROM users WHERE id = '" + id`))).toBe(true);
    expect(demo.some((l) => l.includes("user.profile.email"))).toBe(true);
    const types = loadCases("eval/dataset").flatMap((c) => (c.truth.kind === "defect" ? c.truth.defects.map((d) => [c.name, d.type]) : []));
    expect(types).toEqual([["n-plus-one", "n-plus-one"], ["null-deref", "null-deref"], ["sql-injection", "sql-injection"]]);
    const constTable = added("eval/dataset/const-table-sql.diff");
    expect(constTable.some((l) => l.includes(`const table = "users"`))).toBe(true);
    expect(constTable.some((l) => l.includes(`db.raw("SELECT * FROM " + table)`))).toBe(true);
    const coerced = added("eval/dataset/coerced-id-sql.diff");
    expect(coerced.some((l) => l.includes("Number(id)"))).toBe(true);
    expect(coerced.some((l) => l.includes(`db.raw("SELECT * FROM users WHERE id = " + safeId)`))).toBe(true);
    const text = readmeText();
    expect(text).toContain("The demo diff adds a SQL-injection-prone query and a possible null dereference.");
    expect(text).toContain("(an SQL injection, a null dereference, an N+1 query) and clean look-alikes: a constant table name and a `Number()`-coerced id, both concatenated into SQL but not injectable.");
  });

  test("the README names the Bun version package.json requires", () => {
    const engines = (JSON.parse(readFileSync("package.json", "utf8")) as { engines: { bun: string } }).engines.bun;
    expect(engines).toBe(">=1.4.0");
    expect(readmeText()).toContain("Needs Bun 1.4.0 or newer.");
  });

  test("CI configures no secret, and the replay path has no network client (What it does, 1)", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(ci).not.toMatch(/\$\{\{\s*secrets\./);
    expect(ci).not.toMatch(/^\s*ANTHROPIC_API_KEY\s*:/m);
    for (const file of ["replay-provider", "fixture-store", "resolve", "request-hash", "tier-config"]) {
      const text = readFileSync(`src/adapters/llm/${file}.ts`, "utf8");
      expect({ file, network: /@anthropic-ai\/sdk|anthropic-provider|\bfetch\s*\(|node:https?|node:net/.test(text) }).toEqual({ file, network: false });
    }
  });

  test("only the report's cost line is priced (Model tiering)", () => {
    const users = [...new Glob("src/**/*.ts").scanSync(".")]
      .filter((f) => /\busdFor\b|\bPRICING\b/.test(readFileSync(f, "utf8")))
      .map((f) => f.split("\\").join("/"))
      .sort();
    expect(users).toEqual(["src/domain/agents/pricing.ts", "src/domain/orchestrator.ts"]);
    expect(readmeText()).toContain("Pricing is approximate and feeds only the report's cost line.");
  });
});

describe("no file under src reaches the network, except the one SDK import that builds the live client (What it does, 1; C6 O2)", () => {
  // A fetch call, a WebSocket, Bun's connect, listen or udpSocket call, the SDK import, or an http, https, http2, net, tls or dgram import (static, dynamic or require, with or without node:).
  const network = /\bfetch\s*\(|\bWebSocket\s*\(|\bBun\.(?:connect|listen|udpSocket)\s*\(|@anthropic-ai\/sdk|(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](?:node:)?(?:https?|http2|net|tls|dgram)(?:\/[\w./-]*)?["']/;
  // Allowed: make-provider.ts imports the SDK. It is the one place the Anthropic client is built, and only for PROVIDER=live or record.
  const SDK_IMPORT = 'import Anthropic from "@anthropic-ai/sdk";';
  const allowed = (file: string, text: string): string => (/[\\/]make-provider\.ts$/.test(file) ? text.replace(SDK_IMPORT, "") : text);

  test("the pattern catches a fetch call, the SDK import and a network import, and lets look-alikes through", () => {
    for (const s of ['fetch("http://x")', "await fetch (url)", SDK_IMPORT, 'import { request } from "node:https";', "import http from 'http';", 'const net = require("net");', 'const h = await import("node:http");', 'import { connect } from "tls";']) {
      expect({ s, caught: network.test(s) }).toEqual({ s, caught: true });
    }
    for (const s of ["const prefetch = 1;", 'import { z } from "zod";', 'import { a } from "./http-helpers.ts";', 'const url = "https://example.com";']) {
      expect({ s, caught: network.test(s) }).toEqual({ s, caught: false });
    }
  });

  test("the pattern also catches a WebSocket and Bun's own sockets, and lets look-alikes through (C7-O1)", () => {
    for (const s of ['const ws = new WebSocket("wss://x");', "await Bun.connect({ hostname: h, port: 1, socket })", "Bun.listen ({ hostname: h, port: 1, socket })", "const u = await Bun.udpSocket({})"]) {
      expect({ s, caught: network.test(s) }).toEqual({ s, caught: true });
    }
    for (const s of ["const myWebSocketish = 1;", "Bun.connected = true;", "const listen = Bun.listenerCount;"]) {
      expect({ s, caught: network.test(s) }).toEqual({ s, caught: false });
    }
  });

  test("every file under src, the live adapter included, is free of them, apart from make-provider.ts's one SDK import", () => {
    const files = [...new Glob("src/**/*.ts").scanSync(".")];
    expect(files.length).toBeGreaterThan(20);
    const factory = files.filter((f) => /[\\/]make-provider\.ts$/.test(f));
    expect(factory).toHaveLength(1);
    expect(readFileSync(factory[0]!, "utf8").split(SDK_IMPORT)).toHaveLength(2);
    for (const file of files) {
      expect({ file, network: network.test(allowed(file, readFileSync(file, "utf8"))) }).toEqual({ file, network: false });
    }
  });
});

describe("README exit codes (C6-I1)", () => {
  // The rows behind these sentences: "CLI: the exit-code table the README's exit-code paragraph states" in tests/cli/review.test.ts.
  test("the exit-code paragraph and the Limitations bullet state the one rule the exit-code table pins", () => {
    const text = readFileSync(README, "utf8");
    for (const sentence of [
      "`bun run review` exits 0 when the run is `success` or `partial`. It exits 1 when the run is `failed`: the planner failed, or there was something to review (a planned task, a refused plan item, or a section listed under Coverage gaps) and no reviewer returned a result.",
      "It also exits 1, with no report and one line on stderr, when the diff holds no hunk, no binary section, no section whose lines end in a lone carriage return, and no line outside every hunk that is listed under Coverage gaps (see Limitations): for example an empty file, or a diff whose sections only rename files or change modes. When no hunk is shown, every gap lies outside every section, and the file starts with a UTF-16 byte order mark or holds a NUL byte in every line listed outside every hunk, it exits 1 the same way, and the line says the file is not UTF-8 text and to save it as UTF-8.",
      "A hunk counts only when its `@@` header comes after a line that starts with `diff --git`, so plain `diff -u` output holds none: it is listed under Coverage gaps, the run is `failed`, and it exits 1.",
      "A planner that selects nothing on a diff with no coverage gap is a `success` and exits 0.",
      "- A planner that selects nothing on a diff with no coverage gap is a `success` and exits 0, and the report says so.",
      "On a diff with a coverage gap, a planner that selects nothing makes the run `failed`, and it exits 1.",
      // Round B9 (D2-M6, D2-M5): the usage rows of the exit-code table and the eval's dataset test in tests/cli/review.test.ts.
      "It exits 2 on a usage error (no file or more than one argument, an unreadable file, an unknown `PROVIDER`)",
      "It exits 2 on a usage error (an unknown argument, an unknown `PROVIDER`, an unreadable dataset, a dataset with no case, a `.truth.json` file with no `.diff` file of the same name or the reverse, a baseline path that cannot be written)",
    ]) {
      expect(text).toContain(sentence);
    }
    expect(text).not.toContain("A planner that selects nothing is a `success`");
  });
});

describe("README: the keep rule next to the demo", () => {
  test("the README names the threshold, the vote floor and the kept-by names of DEFAULT_KEEP", () => {
    const text = readFileSync(README, "utf8");
    const t = DEFAULT_KEEP.confidenceThreshold;
    for (const s of [
      `a confidence below ${t}`,
      `upheld at ${t} or more`,
      `\`votes>=${DEFAULT_KEEP.voteFloor}\``,
      "`verifier`",
      "`high-severity`",
      "`unverified-fallback`",
    ]) {
      expect(text).toContain(s);
    }
  });

  test("the paragraph's clauses are in the README as written, and DEFAULT_KEEP is the 0.6 and the two they state", () => {
    expect(DEFAULT_KEEP).toEqual({ confidenceThreshold: 0.6, voteFloor: 2 });
    const text = readFileSync(README, "utf8");
    for (const s of [
      "The `_Kept by` line names what kept a finding.",
      "A finding the verifier refuted is dropped, and so is one it upheld with a confidence below 0.6.",
      "One it upheld at 0.6 or more (`verifier`) is kept only with a second signal: two or more votes (`votes>=2`), or a severity of critical or high (`high-severity`).",
      "A finding the verifier failed on is kept and marked unverified (`unverified-fallback`).",
    ]) {
      expect(text).toContain(s);
    }
  });

  test("the demo sentence is tied to the demo block's two `_Kept by` lines", () => {
    expect(readFileSync(README, "utf8")).toContain("Here the injection has both signals and the null dereference has only its severity.");
    const block = between(readme(), "<!-- demo:start -->", "<!-- demo:end -->");
    const keptUnder = (word: string): string | undefined => {
      const at = block.findIndex((l) => l.startsWith("### ") && l.includes(` ${word} · `));
      return block.slice(at + 1).find((l) => l.startsWith("_Kept by"));
    };
    expect(keptUnder("critical")).toStartWith("_Kept by verifier, votes>=2, high-severity ·");
    expect(keptUnder("high")).toStartWith("_Kept by verifier, high-severity ·");
  });

  test("the votes sentence is in the keep paragraph and under Limitations, and the paragraph no longer sends the reader there for the count (F1-1)", () => {
    const text = readFileSync(README, "utf8");
    const votes = "A finding's votes are the number of distinct concerns whose findings overlap its lines in the same file, counting its own";
    expect(text.split(votes).length - 1).toBe(2);
    expect(text).toContain(votes + " (Limitations has the rest of that rule).");
    expect(text).not.toContain("Limitations says how votes are counted.");
    expect(text.split("\n").find((l) => l.startsWith("The `_Kept by` line names what kept a finding."))).toContain(votes);
    expect(text).toContain("A finding the verifier refuted does not vote for another finding; one the verifier failed on does.");
  });

  test("decideKeep at DEFAULT_KEEP: the rows behind the paragraph", () => {
    const f = (severity: RawFinding["severity"]): RawFinding => ({
      id: "f1", concern: "correctness", file: "a.ts", lineStart: 10, lineEnd: 12, severity,
      title: "t", rationale: "r", suggestedFix: null, reviewerConfidence: 0.7, hunkIndex: 0,
    });
    const v = (outcome: VerifierVerdict["outcome"], verifierConfidence: number, unverified = false): VerifierVerdict => ({
      findingId: "f1", outcome, verifierConfidence, reasoning: "x", unverified,
    });
    const row = (verdict: VerifierVerdict, severity: RawFinding["severity"], votes: number) => {
      const d = decideKeep(verdict, f(severity), votes, DEFAULT_KEEP);
      return { keep: d.keep, keptBy: d.keptBy, droppedBy: d.droppedBy };
    };
    expect(row(v("refuted", 0, true), "low", 1)).toEqual({ keep: true, keptBy: ["unverified-fallback"], droppedBy: null });
    expect(row(v("refuted", 0.99), "critical", 3)).toEqual({ keep: false, keptBy: [], droppedBy: "refuted" });
    expect(row(v("upheld", 0.59), "critical", 3)).toEqual({ keep: false, keptBy: [], droppedBy: "low-confidence" });
    expect(row(v("upheld", 0.6), "low", 1)).toEqual({ keep: false, keptBy: [], droppedBy: "keep-rule" });
    expect(row(v("upheld", 0.6), "medium", 1)).toEqual({ keep: false, keptBy: [], droppedBy: "keep-rule" });
    expect(row(v("upheld", 0.6), "info", 1)).toEqual({ keep: false, keptBy: [], droppedBy: "keep-rule" });
    expect(row(v("upheld", 0.6), "low", 2)).toEqual({ keep: true, keptBy: ["verifier", "votes>=2"], droppedBy: null });
    expect(row(v("upheld", 0.6), "high", 1)).toEqual({ keep: true, keptBy: ["verifier", "high-severity"], droppedBy: null });
    expect(row(v("upheld", 0.6), "critical", 1)).toEqual({ keep: true, keptBy: ["verifier", "high-severity"], droppedBy: null });
    expect(row(v("upheld", 0.6), "critical", 2)).toEqual({ keep: true, keptBy: ["verifier", "votes>=2", "high-severity"], droppedBy: null });
  });
});

describe("README: no line is a wall of text", () => {
  test("no line holds more than 250 words", () => {
    const over = readme()
      .map((text, i) => ({ line: i + 1, words: text.split(/\s+/).filter((w) => w !== "").length }))
      .filter((l) => l.words > 250);
    expect(over).toEqual([]);
  });
});

describe("each node's trace record carries its parents (What it does, 5; D3-I2)", () => {
  test("in the demo trace: the planner none, each reviewer the planner, each verifier the reviewer that raised its finding, the aggregator every verifier", async () => {
    let t = 0;
    const { trace } = await runReview(loadDiff("examples/demo.diff"), { provider: new ReplayProvider("fixtures/llm"), cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, runId: "readme-parents", clock: { now: () => (t += 1) } });
    const parents = Object.fromEntries(trace.map((r) => [r.nodeId, r.parentNodeIds]));
    expect(parents).toEqual({
      planner: [],
      "t:src/users.ts#0:security": ["planner"],
      "t:src/users.ts#0:correctness": ["planner"],
      "v:t:src/users.ts#0:security#0": ["t:src/users.ts#0:security"],
      "v:t:src/users.ts#0:correctness#0": ["t:src/users.ts#0:correctness"],
      "v:t:src/users.ts#0:correctness#1": ["t:src/users.ts#0:correctness"],
      aggregator: ["v:t:src/users.ts#0:security#0", "v:t:src/users.ts#0:correctness#0", "v:t:src/users.ts#0:correctness#1"],
    });
    expect(readFileSync(README, "utf8")).toContain("parents");
    expect(readFileSync(README, "utf8")).toContain("Every reviewer and verifier node goes to the scheduler with no dependencies (the parents in its trace record name the node whose output it was built from), so the pipeline runs as two capped fan-out phases (reviewers, then verifiers) on a scheduler that also supports dependencies.");
  });
});

describe("README Limitations and escape list state what the round B9 pins show (D2-I1, D2-M2, D2-M7, D3-M2, D3-M4, D3-O1)", () => {
  // The pins behind these sentences: the D2-I1 describe in tests/eval/run-eval.test.ts, the group-line describe in tests/render/render.test.ts and the `&` rows in tests/render/untrusted-text.test.ts.
  test("each sentence is in the README", () => {
    const text = readFileSync(README, "utf8");
    for (const sentence of [
      "every `<`, `[` and `&`, a `*` in a kept finding's title",
      "The verifier confidence it shows is the highest among its members, whichever finding leads. `reported by N reviewers` counts the group's findings, so two findings of one concern print `reported by 2 reviewers`.",
      "Matching is greedy: each planted defect in turn takes the first unused finding that matches it, in the order the findings are listed (each row lists the findings it counts with the kept ones first and then the dropped ones, each part most severe first; the full-pipeline row counts only the kept findings), not the pairing with the most matches.",
      "a finding's severity label can change the recall.",
      "(a `\\ No newline at end of file` marker) is skipped, so when that line holds lone-CR text of a following section, that section is not reviewed and no gap is listed;",
      "turns a bare `https://` URL or `www.` address in a finding's text into a link; plain CommonMark does not.",
    ]) {
      expect(text).toContain(sentence);
    }
  });
});

describe("README Limitations state what the round B12 pins show (I-N5, I-N2)", () => {
  // The pins behind these sentences: the round B12 rows and tests in tests/integration/coverage.test.ts and tests/cli/review.test.ts.
  test("each sentence is in the README", () => {
    const text = readFileSync(README, "utf8");
    for (const sentence of [
      "it is read as a hunk of that file: when message lines come before it, that whole section is listed and not reviewed; when it is the message's first line, the message lines after it are read as that hunk: reviewed when they read as diff lines, else that whole section is listed and not reviewed.",
      "With `--output-indicator-new` or `--output-indicator-old` set to a space, git marks the added or removed lines with a space, so they are read as context: not reviewed as changes, and no gap is listed unless a hunk is left with no added or removed line (then its section is listed).",
      "Real git output can make such a gap: a `git format-patch` mail whose body holds a line that is not indented, `git log -p --format=%B` or `--format=%s` output, `--submodule=log` or `--submodule=diff` output (also the config `diff.submodule=log`, under which plain `git diff` prints it), `git show` of an annotated tag (its message is not indented), and other `--pretty` formats and options that add text at column 0 (`--numstat` is one). The outside gap itself takes no hunk out of the review, and a run that lists one is never `success`.",
      "In a hand-edited hunk, lines that follow the counts behind a blank line are not reviewed: those that start with `+` or `-` are listed under Coverage gaps (the count can be too low, see below), and those that start with a space are dropped with no trace.",
      "The count can be too low: outside every hunk, a removed line that git prints as `---` or `-- `, and, in a section whose first hunk header is not read, a line that starts with `--- ` or `+++ `, is read as a separator or a file path and is not counted.",
      "A hunk header whose function text (what git copies after the closing `@@`) holds a lone carriage return is not read as one: that line is listed, so are the changed lines below it (the count can be too low, see above), and nothing of that hunk is reviewed; function text that holds U+2028 or U+2029 is read.",
    ]) {
      expect(text).toContain(sentence);
    }
  });
});

describe("README Limitations state what the round B14 pins show (part b)", () => {
  // The pins behind these sentences: tests/docs/readme-parser.test.ts, one describe per sentence.
  test("each sentence is in the README", () => {
    const text = readFileSync(README, "utf8");
    for (const sentence of [
      "a line that is not a diff line, a hunk header or a `diff --git` line and comes while one of a hunk's counts is still open (a hunk header or a `diff --git` line there ends a short hunk with no gap)",
      "A finding that cites no new line of that hunk is rejected (so is every finding on a hunk with no new line, such as a deleted file's), listed under Coverage gaps as `finding rejected`, and makes the run `partial`.",
      "The path a file is reported under is taken from the diff text as git printed it and is best effort: it can differ from the file's real path, and a binary section can be listed with no path. For example, a path that git prints in quotes (a name with a non-ASCII character, by default) keeps its quotes and its prefix: `\"b/caf\\303\\251.ts\"`.",
      "A planner can also leave out single hunks of several: on a diff with no coverage gap the run is a `success`, the status line shows the count of hunks and of planned tasks (`Hunks: 2 · Reviewed 1 of 1 planned tasks`; each concern is a task, so the counts can match while a hunk has none), and the report does not name a hunk that has no task. The same hidden-instruction risk applies.",
      "Of the options of `git diff` it reads `-U<n>`, `-W`, `-w`, `-b`, `-B`, `-C`, `-R`, `--stat` (with `-p`) and `--binary` (with `-R`, a binary section that is not a rename is listed with no path); `git diff <blob> <blob>` and `git diff --no-index` give default-format output, which it reads.",
      "When git prints no prefixes (`--no-prefix`, or the config `diff.noprefix`), a file under a top-level folder named `a` or `b` is reported under the path without that folder, and when another section comes out under that shorter path, each later one is listed as a repeat and not reviewed. `--no-prefix` is not a supported flag.",
      "A node that calls a model and gets an answer also records the model and its token counts; the record of a node that fails holds neither.",
    ]) {
      expect(text).toContain(sentence);
    }
  });
});

describe("README: Bun's own lines on stderr (F1-4)", () => {
  test("`bun run review` on an empty file prints Bun's command line and its exit line around the tool's one line; `--silent` leaves both out", () => {
    expect(readFileSync(README, "utf8")).toContain("`bun run` adds lines of its own to stderr: the command it starts and, after some exit codes, a line such as `error: script \"review\" exited with code 1`. The line counts given here are the tool's own; `bun run --silent review <file>` leaves Bun's lines out.");
    const dir = mkdtempSync(join(tmpdir(), "quorum-bun-lines-"));
    try {
      const empty = join(dir, "empty.diff");
      writeFileSync(empty, "");
      const { FORCE_COLOR: _drop, ...rest } = process.env;
      const env = { ...rest, NO_COLOR: "1" };
      const go = (args: string[]) => {
        const r = spawnSync(process.execPath, args, { env, encoding: "utf8" });
        return { code: r.status, stdout: r.stdout, stderr: r.stderr.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l !== "") };
      };
      const loud = go(["run", "review", empty]);
      expect({ code: loud.code, stdout: loud.stdout, n: loud.stderr.length }).toEqual({ code: 1, stdout: "", n: 3 });
      expect(loud.stderr[0]!.startsWith("$ bun src/cli/review.ts")).toBe(true);
      expect(loud.stderr[1]).toBe("no reviewable hunk found in the input");
      expect(loud.stderr[2]).toBe('error: script "review" exited with code 1');
      expect(go(["run", "--silent", "review", empty])).toEqual({ code: 1, stdout: "", stderr: ["no reviewable hunk found in the input"] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
