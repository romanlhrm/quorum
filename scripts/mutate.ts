// Table-driven mutation check. Applies each one-line mutant to src/ one at a time,
// runs `bun test`, and compares the surviving set with KNOWN_SURVIVORS.
// Exit 0: survivors equal KNOWN_SURVIVORS. 1: a survivor not listed, or a listed id that was killed.
// 2: setup problem (red baseline, a `find` not matching exactly once, a file not restored).
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

interface M { id: string; file: string; find: string; replace: string }

// Mutants known to survive today. Later hardening tasks remove ids as tests kill them.
const KNOWN_SURVIVORS = new Set([
  "keep-threshold-lt-to-lte",
  "verifier-trace-hunkindex",
  "verifier-fail-not-flagged",
  "hunk-lookup-no-first-hunk-fallback",
  "hunk-lookup-no-range-fallback",
  "matcher-ignores-file",
  "eval-sweep-ignores-threshold",
  "planner-reviews-binary",
  "render-group-ignores-overlap",
  "render-unverified-flag-hidden",
  "pricing-unknown-model-nonzero",
]);

const MUTS: M[] = [
  { id: "keep-threshold-lt-to-lte", file: "src/domain/agents/decide-keep.ts", find: "verdict.verifierConfidence < cfg.confidenceThreshold", replace: "verdict.verifierConfidence <= cfg.confidenceThreshold" },
  { id: "keep-unverified-fallback-drop", file: "src/domain/agents/decide-keep.ts", find: 'if (verdict.unverified) return { keep: true, keptBy: ["unverified-fallback"] };', replace: "if (verdict.unverified) return { keep: false, keptBy: [] };" },
  { id: "keep-refuted-kept", file: "src/domain/agents/decide-keep.ts", find: 'if (verdict.outcome === "refuted") return { keep: false, keptBy: [] };', replace: "" },
  { id: "overlaps-strict", file: "src/domain/agents/aggregate.ts", find: "a.lineStart <= b.lineEnd && b.lineStart <= a.lineEnd", replace: "a.lineStart < b.lineEnd && b.lineStart <= a.lineEnd" },
  { id: "overlaps-ignore-file", file: "src/domain/agents/aggregate.ts", find: "return a.file === b.file && a.lineStart", replace: "return a.lineStart" },
  { id: "votes-ignore-overlap", file: "src/domain/agents/aggregate.ts", find: "if (overlaps(finding, other)) concerns.add(other.concern);", replace: "concerns.add(other.concern);" },
  { id: "dedupe-across-concerns", file: "src/domain/agents/aggregate.ts", find: "o.concern === finding.concern && overlaps(o, finding)", replace: "overlaps(o, finding)" },
  { id: "runstatus-always-success", file: "src/domain/agents/aggregate.ts", find: 'nothingReviewed ? "failed" : input.failedNodes.length > 0 ? "partial" : "success"', replace: '"success"' },
  { id: "runstatus-never-failed", file: "src/domain/agents/aggregate.ts", find: 'nothingReviewed ? "failed" : ', replace: "" },
  { id: "verifier-trace-hunkindex", file: "src/domain/orchestrator.ts", find: 'target: { file: node.finding.file, hunkIndex: 0 }, meta: obs.calls[0], status: "success"', replace: 'target: { file: node.finding.file, hunkIndex: 7 }, meta: obs.calls[0], status: "success"' },
  { id: "verifier-fail-not-flagged", file: "src/domain/orchestrator.ts", find: "        unverified: true,", replace: "        unverified: false," },
  { id: "verifier-fail-not-in-failednodes", file: "src/domain/orchestrator.ts", find: 'failedNodes.push({ nodeId: node.id, type: "verifier", concern: node.finding.concern, file: node.finding.file, reason: errMsg(e) });', replace: "" },
  { id: "reviewer-fail-not-in-failednodes", file: "src/domain/orchestrator.ts", find: 'failedNodes.push({ nodeId: node.id, type: "reviewer", concern: node.task.concern, file: node.task.file, reason: errMsg(e) });', replace: "" },
  { id: "hunk-lookup-no-first-hunk-fallback", file: "src/domain/diff/hunk-lookup.ts", find: "    file.hunks[0]\n", replace: "    undefined\n" },
  { id: "hunk-lookup-no-range-fallback", file: "src/domain/diff/hunk-lookup.ts", find: "    file.hunks.find((h) => line >= h.newStart && line < h.newStart + h.newLines) ??\n", replace: "" },
  { id: "scheduler-cap-ignored", file: "src/domain/dag/scheduler.ts", find: "if (inFlight.size >= cap) break;", replace: "" },
  { id: "dag-never-blocks", file: "src/domain/dag/dag.ts", find: "p !== undefined && isTerminalFailure(p.status)", replace: "false" },
  { id: "hash-drops-effort", file: "src/adapters/llm/request-hash.ts", find: "    effort: r.effort,\n", replace: "" },
  { id: "hash-drops-maxtokens", file: "src/adapters/llm/request-hash.ts", find: "    maxTokens: r.maxTokens,\n", replace: "" },
  { id: "hash-no-newline-normalise", file: "src/adapters/llm/request-hash.ts", find: 'return s.replace(/\\r\\n?/g, "\\n");', replace: "return s;" },
  { id: "matcher-ignores-concern", file: "src/eval/matcher.ts", find: "    f.concern === d.concern &&\n", replace: "" },
  { id: "matcher-ignores-file", file: "src/eval/matcher.ts", find: "    f.file === d.file &&\n", replace: "" },
  { id: "matcher-no-tolerance-low", file: "src/eval/matcher.ts", find: "f.lineStart - tolerance <= d.lineEnd", replace: "f.lineStart <= d.lineEnd" },
  { id: "matcher-not-one-to-one", file: "src/eval/matcher.ts", find: "!used.has(f) && matchesDefect", replace: "matchesDefect" },
  { id: "scorer-fp-rate-zero", file: "src/eval/scorer.ts", find: "falsePositiveRate: findings === 0 ? 0 : fp / findings", replace: "falsePositiveRate: 0" },
  { id: "eval-on-equals-off", file: "src/eval/run-eval.ts", find: "const on = report.findings;", replace: "const on = combined;" },
  { id: "eval-sweep-ignores-threshold", file: "src/eval/run-eval.ts", find: "{ confidenceThreshold: t, voteFloor: deps.cfg.voteFloor }", replace: "{ confidenceThreshold: deps.cfg.confidenceThreshold, voteFloor: deps.cfg.voteFloor }" },
  { id: "provider-refusal-ignored", file: "src/adapters/llm/anthropic-provider.ts", find: 'msg.stop_reason === "refusal"', replace: 'msg.stop_reason === "never"' },
  { id: "provider-one-less-retry", file: "src/adapters/llm/anthropic-provider.ts", find: "while (attempts <= this.maxSchemaRetries)", replace: "while (attempts < this.maxSchemaRetries)" },
  { id: "replay-skips-schema-parse", file: "src/adapters/llm/replay-provider.ts", find: "parsed = schema.parse(JSON.parse(fixture.response.raw));", replace: "parsed = JSON.parse(fixture.response.raw) as T;" },
  { id: "replay-miss-not-fatal", file: "src/adapters/llm/replay-provider.ts", find: "throw new FatalProviderError(\n        `replay miss: no fixture", replace: "throw new Error(\n        `replay miss: no fixture" },
  { id: "mode-default-live", file: "src/adapters/llm/make-provider.ts", find: '(env["PROVIDER"] ?? "replay")', replace: '(env["PROVIDER"] ?? "live")' },
  { id: "planner-keeps-unknown-hunks", file: "src/domain/agents/planner.ts", find: "    if (!known.has(`${item.file}#${item.hunkIndex}`)) {\n      refused.push({ file: item.file, hunkIndex: item.hunkIndex });\n      continue;\n    }\n", replace: "" },
  { id: "planner-reviews-binary", file: "src/domain/agents/planner.ts", find: "    if (file.binary) continue;\n", replace: "" },
  { id: "cli-exit-always-zero", file: "src/cli/review.ts", find: 'return report.runStatus === "failed" ? 1 : 0;', replace: "return 0;" },
  { id: "cli-empty-diff-exit-zero", file: "src/cli/review.ts", find: '    process.stderr.write("no reviewable files in diff (empty or binary-only)\\n");\n    return 1;', replace: "    return 0;" },
  { id: "render-group-ignores-overlap", file: "src/render/report-markdown.ts", find: "  if (!overlaps(a, b)) return false;\n", replace: "" },
  { id: "render-unverified-flag-hidden", file: "src/render/report-markdown.ts", find: "const flags = best.verdict.unverified", replace: "const flags = false" },
  { id: "pricing-unknown-model-nonzero", file: "src/domain/agents/pricing.ts", find: "if (!rate) return 0;", replace: "if (!rate) return 1;" },
  { id: "finding-schema-range-refine", file: "src/domain/schemas/finding.ts", find: "(f) => f.lineStart <= f.lineEnd", replace: "() => true" },
];

const root = join(import.meta.dir, "..");
const TIMEOUT_MS = 120_000;

// Returns true when the suite passed, "timeout" when it hung, false when it exited non-zero.
// Throws when the run itself failed (spawn error, killed by a signal): that proves nothing about the tests.
function suite(): boolean | "timeout" {
  const r = spawnSync("bun", ["test"], { cwd: root, encoding: "utf8", timeout: TIMEOUT_MS });
  if (r.error !== undefined) {
    if ("code" in r.error && r.error.code === "ETIMEDOUT") return "timeout";
    throw r.error;
  }
  if (r.status === null) throw new Error(`test run ended by signal ${r.signal}`);
  return r.status === 0;
}

function fail(code: number, msg: string): never {
  console.error(msg);
  process.exit(code);
}

// Check every row up front so a bad row stops the run before any mutant is applied.
const originals = new Map<string, string>();
for (const m of MUTS) {
  const path = join(root, m.file);
  if (!originals.has(path)) originals.set(path, readFileSync(path, "utf8"));
  const n = originals.get(path)!.split(m.find).length - 1;
  if (n !== 1) fail(2, `setup: row ${m.id}: find occurs ${n} times in ${m.file}, expected exactly 1`);
}
if (new Set(MUTS.map((m) => m.id)).size !== MUTS.length) fail(2, "setup: duplicate mutant id");
for (const id of KNOWN_SURVIVORS) if (!MUTS.some((m) => m.id === id)) fail(2, `setup: KNOWN_SURVIVORS id ${id} has no row`);

let baseline: boolean | "timeout" = false;
try {
  baseline = suite();
} catch (e) {
  fail(2, `setup: baseline run failed: ${String(e)}`);
}
if (baseline !== true) fail(2, "setup: baseline test suite is not green; no mutant applied");

const survivors: string[] = [];
let killed = 0;
let runnerError = "";
try {
  for (const m of MUTS) {
    const path = join(root, m.file);
    let result: boolean | "timeout";
    try {
      writeFileSync(path, originals.get(path)!.replace(m.find, () => m.replace));
      result = suite();
    } catch (e) {
      runnerError = `setup: row ${m.id}: test run failed: ${String(e)}`;
      break;
    }
    writeFileSync(path, originals.get(path)!);
    if (result === true) survivors.push(m.id);
    else killed++;
    const verdict = result === true ? "SURVIVED" : result === "timeout" ? "KILLED (timeout)" : "KILLED";
    console.log(`${m.id} ${verdict} ${m.file}`);
  }
} finally {
  const bad: string[] = [];
  for (const [path, content] of originals) {
    try {
      writeFileSync(path, content);
      if (readFileSync(path, "utf8") !== content) bad.push(path);
    } catch {
      bad.push(path);
    }
  }
  if (bad.length > 0) fail(2, `setup: file not restored, may still be mutated: ${bad.join(", ")}`);
}
if (runnerError !== "") fail(2, runnerError);

console.log(`${killed} killed, ${survivors.length} survived, ${MUTS.length} mutants`);
const unexpected = survivors.filter((id) => !KNOWN_SURVIVORS.has(id));
const nowKilled = [...KNOWN_SURVIVORS].filter((id) => !survivors.includes(id));
if (unexpected.length > 0) console.error(`survived but not in KNOWN_SURVIVORS: ${unexpected.join(", ")}`);
if (nowKilled.length > 0) console.error(`in KNOWN_SURVIVORS but killed: ${nowKilled.join(", ")}`);
process.exit(unexpected.length + nowKilled.length > 0 ? 1 : 0);
