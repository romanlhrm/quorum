// Table-driven mutation check. Applies each one-line mutant to src/ one at a time,
// runs `bun test`, and compares the surviving set with KNOWN_SURVIVORS.
// Exit 0: survivors equal KNOWN_SURVIVORS. 1: a survivor not listed, or a listed id that was killed.
// 2: setup problem (red baseline, the work tree differs from HEAD or holds an untracked file, the folder above the script is not
// the repository's top level, git itself failed, a `find` not matching exactly once, a file not restored,
// an exception in the loop, a run that timed out, or a run that failed without a failing test: see `classify`).
// A kill needs a non-zero exit, at least one `(fail)` line, and the same number of tests as the baseline ran,
// so a mutant that only stops a test file from loading is an error, never a kill.
// A timeout is an error too: a hung run executed no test, so it proves nothing ("timed out, no kill").
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

interface M { id: string; file: string; find: string; replace: string }

// Mutants known to survive today. None: every row is killed. Add an id here only with a written reason.
const KNOWN_SURVIVORS = new Set<string>();

const MUTS: M[] = [
  { id: "keep-threshold-lt-to-lte", file: "src/domain/agents/decide-keep.ts", find: "verdict.verifierConfidence < cfg.confidenceThreshold", replace: "verdict.verifierConfidence <= cfg.confidenceThreshold" },
  { id: "keep-unverified-fallback-drop", file: "src/domain/agents/decide-keep.ts", find: 'if (verdict.unverified) return { keep: true, keptBy: ["unverified-fallback"], droppedBy: null };', replace: 'if (verdict.unverified) return { keep: false, keptBy: [], droppedBy: "keep-rule" };' },
  { id: "keep-refuted-kept", file: "src/domain/agents/decide-keep.ts", find: 'if (verdict.outcome === "refuted") return { keep: false, keptBy: [], droppedBy: "refuted" };', replace: "" },
  { id: "overlaps-strict", file: "src/domain/agents/same-issue.ts", find: "a.lineStart <= b.lineEnd && b.lineStart <= a.lineEnd", replace: "a.lineStart < b.lineEnd && b.lineStart <= a.lineEnd" },
  { id: "overlaps-ignore-file", file: "src/domain/agents/same-issue.ts", find: "return a.file === b.file && a.lineStart", replace: "return a.lineStart" },
  { id: "votes-ignore-overlap", file: "src/domain/agents/aggregate.ts", find: "if (sameLocation(finding, other)) concerns.add(other.concern);", replace: "concerns.add(other.concern);" },
  { id: "dedupe-across-concerns", file: "src/domain/agents/same-issue.ts", find: "a.concern === b.concern && sameLocation(a, b)", replace: "sameLocation(a, b)" },
  { id: "runstatus-always-success", file: "src/domain/agents/aggregate.ts", find: 'nothingReviewed ? "failed" : input.failedNodes.length > 0 ? "partial" : "success"', replace: '"success"' },
  { id: "runstatus-never-failed", file: "src/domain/agents/aggregate.ts", find: 'nothingReviewed ? "failed" : ', replace: "" },
  { id: "verifier-trace-hunkindex", file: "src/domain/orchestrator.ts", find: 'target: { file: node.finding.file, hunkIndex: node.finding.hunkIndex }, meta: obs.calls[0], status: "success"', replace: 'target: { file: node.finding.file, hunkIndex: 7 }, meta: obs.calls[0], status: "success"' },
  { id: "verifier-fail-not-flagged", file: "src/domain/orchestrator.ts", find: "        unverified: true,", replace: "        unverified: false," },
  { id: "verifier-fail-not-in-failednodes", file: "src/domain/orchestrator.ts", find: 'failedNodes.push({ nodeId: node.id, type: "verifier", concern: node.finding.concern, file: node.finding.file, reason: errMsg(e) });', replace: "" },
  { id: "reviewer-fail-not-in-failednodes", file: "src/domain/orchestrator.ts", find: 'failedNodes.push({ nodeId: node.id, type: "reviewer", concern: node.task.concern, file: node.task.file, reason: errMsg(e) });', replace: "" },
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
  { id: "provider-doubles-maxtokens", file: "src/adapters/llm/anthropic-provider.ts", find: "max_tokens: req.maxTokens,", replace: "max_tokens: req.maxTokens * 2," },
  { id: "provider-system-extra-char", file: "src/adapters/llm/anthropic-provider.ts", find: "system: req.system,", replace: 'system: req.system + ".",' },
  { id: "provider-schema-no-required", file: "src/adapters/llm/anthropic-provider.ts", find: 'format: { type: "json_schema", schema: schemaJson }', replace: 'format: { type: "json_schema", schema: (({ required: _r, ...rest }) => rest)(schemaJson) }' },
  { id: "provider-reviewer-model-differs", file: "src/adapters/llm/anthropic-provider.ts", find: "model: tier.model,", replace: 'model: req.role === "reviewer" ? "claude-haiku-x" : tier.model,' },
  { id: "provider-verifier-effort-differs", file: "src/adapters/llm/anthropic-provider.ts", find: "effort: tier.effort,", replace: 'effort: req.role === "verifier" ? "low" : tier.effort,' },
  { id: "provider-nested-required-dropped", file: "src/adapters/llm/anthropic-provider.ts", find: 'format: { type: "json_schema", schema: schemaJson }', replace: 'format: { type: "json_schema", schema: (function s(o: any, top: boolean): any { return Array.isArray(o) ? o.map((x: any) => s(x, false)) : o && typeof o === "object" ? Object.fromEntries(Object.entries(o).filter(([k]) => top || k !== "required").map(([k, v]) => [k, s(v, false)])) : o; })(schemaJson, true) }' },
  { id: "provider-system-trimmed", file: "src/adapters/llm/anthropic-provider.ts", find: "system: req.system,", replace: "system: req.system.trim()," },
  { id: "provider-user-trimmed", file: "src/adapters/llm/anthropic-provider.ts", find: 'messages: [{ role: "user", content: userContent }],', replace: 'messages: [{ role: "user", content: userContent.trim() }],' },
  { id: "provider-one-less-retry", file: "src/adapters/llm/anthropic-provider.ts", find: "while (attempts <= this.maxSchemaRetries)", replace: "while (attempts < this.maxSchemaRetries)" },
  { id: "replay-skips-schema-parse", file: "src/adapters/llm/replay-provider.ts", find: "parsed = schema.parse(JSON.parse(fixture.response.raw));", replace: "parsed = JSON.parse(fixture.response.raw) as T;" },
  { id: "replay-miss-not-fatal", file: "src/adapters/llm/replay-provider.ts", find: "throw new FatalProviderError(\n        `replay miss: no fixture", replace: "throw new Error(\n        `replay miss: no fixture" },
  { id: "mode-default-live", file: "src/adapters/llm/make-provider.ts", find: '(env["PROVIDER"] ?? "replay")', replace: '(env["PROVIDER"] ?? "live")' },
  { id: "planner-keeps-unknown-hunks", file: "src/domain/agents/planner.ts", find: "    if (!known.has(`${item.file}#${item.hunkIndex}`)) {\n      refused.push({ file: item.file, hunkIndex: item.hunkIndex });\n      continue;\n    }\n", replace: "" },
  { id: "planner-reviews-binary", file: "src/domain/diff/hunk-lookup.ts", find: '  if (f.binary) return "binary section";\n', replace: "" },
  { id: "cli-exit-always-zero", file: "src/cli/review.ts", find: 'return report.runStatus === "failed" ? 1 : 0;', replace: "return 0;" },
  { id: "cli-empty-diff-exit-zero", file: "src/cli/review.ts", find: '    process.stderr.write("no reviewable hunk found in the input\\n");\n    return 1;', replace: "    return 0;" },
  { id: "same-issue-ignores-location", file: "src/domain/agents/same-issue.ts", find: "  if (!sameLocation(a, b)) return false;\n", replace: "" },
  { id: "same-issue-ignores-title", file: "src/domain/agents/same-issue.ts", find: "return ta === tb && /[\\p{L}\\p{N}]/u.test(ta);", replace: "return true;" },
  { id: "render-unverified-flag-hidden", file: "src/render/report-markdown.ts", find: "const unverified = group.filter((g) => g.verdict.unverified).length;", replace: "const unverified = 0;" },
  { id: "pricing-unknown-model-nonzero", file: "src/domain/agents/pricing.ts", find: "if (!rate) return 0;", replace: "if (!rate) return 1;" },
  { id: "finding-schema-range-refine", file: "src/domain/schemas/finding.ts", find: "(f) => f.lineStart <= f.lineEnd", replace: "() => true" },
  // A replay fixture must hash to its own name, and its shape is strict at every level.
  { id: "replay-skips-self-hash", file: "src/adapters/llm/replay-provider.ts", find: "if (recordedFor !== hash) {", replace: "if (false) {" },
  { id: "fixture-request-not-strict", file: "src/adapters/llm/fixture-store.ts", find: "schemaJson: z.record(z.string(), z.unknown()) })\n      .strict(),", replace: "schemaJson: z.record(z.string(), z.unknown()) })," },
  { id: "recorder-request-not-resolved", file: "src/adapters/llm/recording-provider.ts", find: "      request: resolved,", replace: "      request: { ...resolved, maxTokens: 0 }," },
  { id: "fixture-latency-any-number", file: "src/adapters/llm/fixture-store.ts", find: "latencyMs: z.number().min(0),", replace: "latencyMs: z.number()," },
  { id: "fixture-usage-not-strict", file: "src/adapters/llm/fixture-store.ts", find: "z.number().int().min(0) }).strict(),", replace: "z.number().int().min(0) })," },
  { id: "fixture-response-not-strict", file: "src/adapters/llm/fixture-store.ts", find: "      })\n      .strict(),\n  })", replace: "      }),\n  })" },
  { id: "fixture-outer-not-strict", file: "src/adapters/llm/fixture-store.ts", find: "  })\n  .strict();", replace: "  });" },
  { id: "fixture-input-tokens-any-number", file: "src/adapters/llm/fixture-store.ts", find: "inputTokens: z.number().int().min(0)", replace: "inputTokens: z.number()" },
  { id: "fixture-output-tokens-any-number", file: "src/adapters/llm/fixture-store.ts", find: "outputTokens: z.number().int().min(0)", replace: "outputTokens: z.number()" },
  // Dedupe reads the findings in task order. (A repeated task id cannot reach it: plan() plans each id once.)
  { id: "dedupe-completion-order", file: "src/domain/orchestrator.ts", find: "dedupeWithinConcern(tasks.flatMap((t) => findingsByNode.get(t.id) ?? []))", replace: "dedupeWithinConcern([...findingsByNode.values()].flat())" },
  // The usage checks come first in both CLIs.
  { id: "cli-empty-diff-before-provider", file: "src/cli/review.ts", find: "    mode = resolveMode(env);", replace: "    if (readFileSync(file, \"utf8\").trim() === \"\") return 1;\n    mode = resolveMode(env);" },
  { id: "eval-dataset-before-provider", file: "src/cli/eval.ts", find: "  let mode: ReturnType<typeof resolveMode>;", replace: "  loadCases(env[\"DATASET_DIR\"] ?? DATASET_DIR);\n  let mode: ReturnType<typeof resolveMode>;" },
  { id: "eval-dataset-error-not-usage", file: "src/cli/eval.ts", find: "    process.stderr.write(`${oneLine(`cannot read the eval dataset in ${datasetDir}: ${why}`)}\\n`);\n    return 2;", replace: "    throw e;" },
  // The report before the trace, a failed trace write is a warning, and an unexpected throw is exit 4 on one line.
  { id: "cli-trace-before-report", file: "src/cli/review.ts", find: "  process.stdout.write(renderReportMarkdown(report));\n", replace: "  writeTrace(join(\"runs\", `${runId}.jsonl`), trace);\n  process.stdout.write(renderReportMarkdown(report));\n" },
  { id: "cli-trace-failure-fatal", file: "src/cli/review.ts", find: "    process.stderr.write(`\\nwarning: trace not written to ${tracePath} (${errorLabel(e)})\\n`);", replace: "    throw e;" },
  { id: "cli-internal-error-uncaught", file: "src/cli/review.ts", find: "    return internalError(e);", replace: "    throw e;" },
  { id: "eval-internal-error-uncaught", file: "src/cli/eval.ts", find: "    return internalError(e);", replace: "    throw e;" },
  { id: "internal-error-exit-not-4", file: "src/cli/internal-error.ts", find: "  return 4;", replace: "  return 1;" },
  { id: "internal-error-prints-path", file: "src/cli/internal-error.ts", find: "/[\\\\/]/.test(first) ?", replace: "false ?" },
  { id: "internal-error-multiline", file: "src/cli/internal-error.ts", find: '(String(e.message).split(/\\r?\\n/, 1)[0] ?? "")', replace: "String(e.message)" },
  // The eval exits 1 and writes no baseline when any case is not success.
  { id: "eval-baseline-on-unclean", file: "src/cli/eval.ts", find: "if (writeBaseline && unclean.length === 0) {", replace: "if (writeBaseline) {" },
  { id: "eval-exit-0-on-unclean", file: "src/cli/eval.ts", find: "    return 1;\n  }\n  return 0;", replace: "    return 0;\n  }\n  return 0;" },
  { id: "eval-unclean-is-failed-only", file: "src/cli/eval.ts", find: 'c.runStatus !== "success"', replace: 'c.runStatus === "failed"' },
  // A partial run exits 0 and traces as partial; a reviewer fatal makes no verifier call.
  { id: "cli-exit-partial-is-1", file: "src/cli/review.ts", find: 'report.runStatus === "failed" ? 1 : 0', replace: 'report.runStatus !== "success" ? 1 : 0' },
  { id: "cli-partial-returns-before-report", file: "src/cli/review.ts", find: "  const { report, trace } = outcome;\n", replace: '  const { report, trace } = outcome;\n  if (report.runStatus === "partial") return 1;\n' },
  { id: "reviewer-fatal-not-rethrown-before-verify", file: "src/domain/orchestrator.ts", find: "  if (fatal) throw fatal;\n\n  // A node the scheduler ended", replace: "\n  // A node the scheduler ended" },
  { id: "aggregator-trace-partial-as-success", file: "src/domain/orchestrator.ts", find: "      status: report.runStatus,", replace: '      status: report.runStatus === "partial" ? "success" : report.runStatus,' },
  // The parser: an empty line inside open counts is context, the "" after a final newline is no line, and a hunk records its counts.
  { id: "parse-no-blank-context", file: "src/domain/diff/parse-diff.ts", find: 'const marker = line === "" && open ? " " : line[0];', replace: "const marker = line[0];" },
  { id: "parse-blank-context-ignores-counts", file: "src/domain/diff/parse-diff.ts", find: 'const marker = line === "" && open ? " " : line[0];', replace: 'const marker = line === "" ? " " : line[0];' },
  { id: "parse-keeps-final-empty", file: "src/domain/diff/parse-diff.ts", find: '  if (lines.at(-1) === "") lines.pop(); // the "" after a final newline is not a line of the diff\n', replace: "" },
  { id: "parse-matches-header-always", file: "src/domain/diff/parse-diff.ts", find: "matchesHeader: oldCursor - oldStart === oldLines && newCursor - newStart === newLines,", replace: "matchesHeader: true," },
  // Text the parser could not read (design review 2): recorded, and listed.
  { id: "parse-keeps-bom", file: "src/domain/diff/parse-diff.ts", find: 'raw.replace(/^\\uFEFF/, "").split("\\n")', replace: 'raw.split("\\n")' },
  { id: "parse-preamble-unrecorded", file: "src/domain/diff/parse-diff.ts", find: "      if (unreadShape(lines[i]!)) unplaced.push(i + 1);\n", replace: "" },
  { id: "parse-hunk-like-unprefixed", file: "src/domain/diff/parse-diff.ts", find: "const HUNK_LIKE = /^(?:[\\s>|]|\\u001b\\[[\\d;]*m)*(?:", replace: "const HUNK_LIKE = /^(?:" },
  { id: "parse-hunk-like-no-context-format", file: "src/domain/diff/parse-diff.ts", find: "(?:@@+ -|\\*{3} \\d+(?:,\\d+)? \\*{4})/", replace: "(?:@@+ -)/" },
  { id: "parse-header-unknown-unrecorded", file: "src/domain/diff/parse-diff.ts", find: "      binaryBody = false;\n      pending.push(i + 1);\n", replace: "      binaryBody = false;\n" },
  { id: "parse-header-index-unknown", file: "src/domain/diff/parse-diff.ts", find: "|new mode|index|similarity index|", replace: "|new mode|similarity index|" },
  { id: "parse-between-hunks-unrecorded", file: "src/domain/diff/parse-diff.ts", find: '      if (line.trim() !== "") pending.push(i + 1);\n', replace: "" },
  { id: "parse-blank-between-hunks-unread", file: "src/domain/diff/parse-diff.ts", find: '      if (line.trim() !== "") pending.push(i + 1);\n', replace: "      pending.push(i + 1);\n" },
  { id: "parse-pending-never-inside", file: "src/domain/diff/parse-diff.ts", find: "    for (const n of pending) unplaced.push(n);\n", replace: "" },
  { id: "parse-cut-unrecorded", file: "src/domain/diff/parse-diff.ts", find: "    if (cut) unplaced.push(next + 1);\n", replace: "" },
  { id: "parse-cut-needs-both-counts", file: "src/domain/diff/parse-diff.ts", find: "cut = oldCursor - oldStart < oldLines || newCursor - newStart < newLines;", replace: "cut = oldCursor - oldStart < oldLines && newCursor - newStart < newLines;" },
  { id: "parse-trailing-unrecorded", file: "src/domain/diff/parse-diff.ts", find: "  const outside = pending.filter((n) => unreadShape(lines[n - 1]!));", replace: "  const outside: number[] = [];" },
  { id: "enum-reviews-unread-section", file: "src/domain/diff/hunk-lookup.ts", find: "  if (f.unplaced.length > 0) return `${f.unplaced.length} line(s) not in the form git prints, first at input line ${f.unplaced[0]}`;\n", replace: "" },
  { id: "enum-outside-not-listed", file: "src/domain/diff/hunk-lookup.ts", find: "  if (out.length > 0) gaps.push(", replace: "  if (out.length < 0) gaps.push(" },
  // Round B8: a lone-CR section, a file that is not UTF-8 text, a binary section with no hunk, a range cut to its hunk.
  { id: "parse-lone-cr-unrecorded", file: "src/domain/diff/parse-diff.ts", find: '    if (lines[i]!.includes("\\r")) loneCr.push(i + 1);\n', replace: "" },
  { id: "enum-lone-cr-not-listed", file: "src/domain/diff/hunk-lookup.ts", find: "  if (cr.length > 0) gaps.push(", replace: "  if (cr.length < 0) gaps.push(" },
  { id: "enum-lone-cr-same-node-id", file: "src/domain/diff/hunk-lookup.ts", find: "hunkIndex: gaps.length, file: null", replace: "hunkIndex: 0, file: null" },
  { id: "cli-not-utf8-generic-line", file: "src/cli/review.ts", find: 'if (raw.startsWith("\\u{FFFD}\\u{FFFD}") || (diff.unplaced.length > 0 && diff.unplaced.every((n) => rawLines[n - 1]?.includes("\\u0000")))) {', replace: "if (false) {" },
  { id: "cli-not-utf8-ignores-nul", file: "src/cli/review.ts", find: ' || (diff.unplaced.length > 0 && diff.unplaced.every((n) => rawLines[n - 1]?.includes("\\u0000")))', replace: "" },
  { id: "cli-not-utf8-ignores-bom", file: "src/cli/review.ts", find: 'raw.startsWith("\\u{FFFD}\\u{FFFD}") || ', replace: "" },
  { id: "enum-binary-no-hunk-unlisted", file: "src/domain/diff/hunk-lookup.ts", find: "      if (f.binary) gaps.push({ section: s + 1, hunkIndex: 0,", replace: "      if (false) gaps.push({ section: s + 1, hunkIndex: 0," },
  { id: "parse-git-binary-patch-not-binary", file: "src/domain/diff/parse-diff.ts", find: 'else if (line === "GIT binary patch") binary = binaryBody = true;', replace: 'else if (line === "GIT binary patch") binaryBody = true;' },
  { id: "reviewer-range-not-cut", file: "src/domain/agents/reviewer.ts", find: ".map((f) => ({ ...f, lineStart: Math.max(f.lineStart, first), lineEnd: Math.min(f.lineEnd, last) }))", replace: "" },
  { id: "reviewer-range-start-not-cut", file: "src/domain/agents/reviewer.ts", find: "lineStart: Math.max(f.lineStart, first),", replace: "lineStart: f.lineStart," },
  { id: "reviewer-range-end-not-cut", file: "src/domain/agents/reviewer.ts", find: "lineEnd: Math.min(f.lineEnd, last) }", replace: "lineEnd: f.lineEnd }" },
  // One enumeration of reviewable hunks: what is refused, which section owns a path, and who reads it.
  { id: "enum-allows-no-path", file: "src/domain/diff/hunk-lookup.ts", find: '  if (file === null) return "no path (both sides /dev/null)";\n', replace: "" },
  { id: "enum-allows-repeated-path", file: "src/domain/diff/hunk-lookup.ts", find: "  if (repeated) return `repeats path ${file} of an earlier section`;\n", replace: "" },
  { id: "enum-hunkless-claims-path", file: "src/domain/diff/hunk-lookup.ts", find: "      return; // nothing to review, and no claim on the path\n", replace: "" },
  { id: "enum-path-oldpath-first", file: "src/domain/diff/hunk-lookup.ts", find: "const file = f.newPath ?? f.oldPath;", replace: "const file = f.oldPath ?? f.newPath;" },
  { id: "lookup-reads-sections", file: "src/domain/diff/hunk-lookup.ts", find: "  return reviewableHunks(diff).shown.find((h) => h.file === path && h.hunkIndex === hunkIndex)?.hunk;", replace: "  return diff.files.find((f) => (f.newPath ?? f.oldPath) === path)?.hunks[hunkIndex];" },
  { id: "planner-empty-guard-removed", file: "src/domain/agents/planner.ts", find: "  if (hunks.length === 0) return { tasks: [], refused: [] };\n", replace: "" },
  { id: "planner-no-task-dedupe", file: "src/domain/agents/planner.ts", find: "      if (tasks.some((t) => t.id === id)) continue; // a repeated item or concern is the same task: plan it once\n", replace: "" },
  { id: "scheduler-allows-duplicate-ids", file: "src/domain/dag/scheduler.ts", find: '  if (new Set(nodes.map((n) => n.id)).size !== nodes.length) throw new Error("scheduler: duplicate node id");\n', replace: "" },
  // Every refused hunk reaches the report, a diff with none to review is failed without a planner call, and the CLI guard reads the enumeration.
  { id: "orchestrator-gaps-not-listed", file: "src/domain/orchestrator.ts", find: '    failedNodes.push({ nodeId: `diff:${g.section}#${g.hunkIndex}`, type: "diff", concern: null, file: g.file, reason: g.reason });\n', replace: "" },
  { id: "orchestrator-hunkless-calls-planner", file: "src/domain/orchestrator.ts", find: "    return finish([], failedNodes, { runId, diffSummary, coverage: { plannedTasks: 0, reviewedTasks: 0 }, usage, tiering, cfg, runStart, clock, trace, record });\n  }\n\n  // 1. PLAN", replace: "  }\n\n  // 1. PLAN" },
  { id: "aggregate-diff-gap-not-refused", file: "src/domain/agents/aggregate.ts", find: ' || n.type === "diff"', replace: "" },
  { id: "render-plan-item-reason-lost", file: "src/domain/agents/aggregate.ts", find: '  if (failedNodes.some((n) => n.type === "plan-item")) return "every plan item was refused";\n', replace: "" },
  { id: "render-diff-gap-reason-as-plan-item", file: "src/domain/agents/aggregate.ts", find: '  return "nothing was reviewed (see Coverage gaps)";', replace: '  return "every plan item was refused";' },
  { id: "cli-guard-ignores-gaps", file: "src/cli/review.ts", find: " && reviewable.gaps.length === 0) {", replace: ") {" },
  { id: "cli-guard-own-predicate", file: "src/cli/review.ts", find: "  if (reviewable.shown.length === 0 && reviewable.gaps.length === 0) {", replace: "  if (!diff.files.some((f) => !f.binary && f.hunks.length > 0)) {" },
  // Who votes: every verdict at the location except refuted; a finding always counts its own concern.
  { id: "vote-counts-refuted", file: "src/domain/agents/aggregate.ts", find: 'return verdict.unverified || verdict.outcome !== "refuted";', replace: "return true;" },
  { id: "vote-unverified-refuted-not-counted", file: "src/domain/agents/aggregate.ts", find: 'return verdict.unverified || verdict.outcome !== "refuted";', replace: 'return verdict.outcome !== "refuted";' },
  { id: "vote-own-concern-not-counted", file: "src/domain/agents/aggregate.ts", find: "new Set<string>([finding.concern])", replace: "new Set<string>()" },
  // Same issue: the same title ignoring only case and whitespace, a group needs every member, any unverified member marks the group, one definition.
  { id: "same-issue-no-case-fold", file: "src/domain/agents/same-issue.ts", find: "t.toLowerCase().replace(", replace: "t.replace(" },
  { id: "same-issue-no-whitespace-collapse", file: "src/domain/agents/same-issue.ts", find: '.replace(/\\s+/g, " ")', replace: "" },
  { id: "same-issue-no-trim", file: "src/domain/agents/same-issue.ts", find: '" ").trim();', replace: '" ");' },
  { id: "same-issue-letterless-not-refused", file: "src/domain/agents/same-issue.ts", find: " && /[\\p{L}\\p{N}]/u.test(ta)", replace: "" },
  { id: "same-issue-prefix-not-equality", file: "src/domain/agents/same-issue.ts", find: "return ta === tb &&", replace: "return (ta.startsWith(tb) || tb.startsWith(ta)) &&" },
  { id: "group-chains", file: "src/render/report-markdown.ts", find: "grp.every((o) => sameIssue(o, f))", replace: "grp.some((o) => sameIssue(o, f))" },
  { id: "group-leader-only", file: "src/render/report-markdown.ts", find: "grp.every((o) => sameIssue(o, f))", replace: "sameIssue(grp[0]!, f)" },
  { id: "group-inline-second-definition", file: "src/render/report-markdown.ts", find: "grp.every((o) => sameIssue(o, f))", replace: "grp.every((o) => o.file === f.file && o.lineStart <= f.lineEnd && f.lineStart <= o.lineEnd && o.title.toLowerCase() === f.title.toLowerCase())" },
  { id: "matcher-inline-duplicate-rule", file: "src/eval/matcher.ts", find: "const repeat = matched.some((m) => sameIssue(m.finding, f)) || unmatched.slice(0, i).some((e) => sameIssue(e, f));", replace: "const same = (a: FindingLike, b: FindingLike) => a.file === b.file && a.lineStart <= b.lineEnd && b.lineStart <= a.lineEnd && a.title.trim().toLowerCase() === b.title.trim().toLowerCase() && a.title.trim() !== \"\";\n    const repeat = matched.some((m) => same(m.finding, f)) || unmatched.slice(0, i).some((e) => same(e, f));" },
  { id: "group-flag-leader-only", file: "src/render/report-markdown.ts", find: "group.filter((g) => g.verdict.unverified).length", replace: "(f.verdict.unverified ? 1 : 0)" },
  { id: "group-flag-no-count", file: "src/render/report-markdown.ts", find: '${group.length > 1 ? `${unverified} of ${group.length} ` : ""}', replace: "" },
  // One definition each: why a run failed (read by the status rule and the report), what survives the verifier step.
  { id: "failure-reason-planner-ignored", file: "src/domain/agents/aggregate.ts", find: "  if (planner) return planner.reason;\n", replace: "" },
  { id: "failure-reason-ignores-reviewed", file: "src/domain/agents/aggregate.ts", find: " || coverage.reviewedTasks > 0) return null;", replace: ") return null;" },
  { id: "survives-verifier-keeps-low-confidence", file: "src/domain/schemas/verdict.ts", find: 'return droppedBy !== "refuted" && droppedBy !== "low-confidence";', replace: 'return droppedBy !== "refuted";' },
  // The CLIs: an unknown eval argument is usage, the error label names no path, internalError never throws,
  // the recorder never writes a negative latency, and the eval prints its table before a baseline write that may fail (usage).
  { id: "eval-unknown-arg-accepted", file: "src/cli/eval.ts", find: "  if (unknown !== undefined) {", replace: "  if (false) {" },
  { id: "error-label-any-code", file: "src/cli/internal-error.ts", find: " && /^[A-Z][A-Z0-9_]*$/.test(e.code) ?", replace: " ?" },
  { id: "error-label-path-shown", file: "src/cli/internal-error.ts", find: 'return /[\\\\/\\r\\n]/.test(label) ? "unknown" : label;', replace: "return label;" },
  { id: "internal-error-may-throw", file: "src/cli/internal-error.ts", find: '    line = "internal error (unknown)";', replace: '    throw new Error("internal error escaped");' },
  { id: "recorder-negative-latency", file: "src/adapters/llm/recording-provider.ts", find: "? Math.max(0, result.latencyMs) : 0,", replace: "? result.latencyMs : 0," },
  // The recorder writes a finite latency, errorLabel never throws, and the exit-4 line carries no control character.
  { id: "recorder-nonfinite-latency", file: "src/adapters/llm/recording-provider.ts", find: "Number.isFinite(result.latencyMs) ? Math.max(0, result.latencyMs) : 0", replace: "Math.max(0, result.latencyMs)" },
  { id: "error-label-control-shown", file: "src/cli/internal-error.ts", find: '    if (oneLine(label) !== label) return "unknown";\n', replace: "" },
  { id: "error-label-may-throw", file: "src/cli/internal-error.ts", find: 'return "unknown"; // a name or code getter, or the prototype read of the instanceof test, threw', replace: 'throw new Error("label escaped");' },
  { id: "internal-error-message-control-kept", file: "src/cli/internal-error.ts", find: ": oneLine(first);", replace: ": first;" },
  { id: "eval-baseline-path-control-kept", file: "src/cli/eval.ts", find: "cannot write the baseline to ${oneLine(path)}", replace: "cannot write the baseline to ${path}" },
  { id: "eval-baseline-write-error-not-usage", file: "src/cli/eval.ts", find: "      process.stderr.write(`cannot write the baseline to ${oneLine(path)} (${errorLabel(e)})\\n`);\n      return 2;", replace: "      throw e;" },
  { id: "eval-table-after-baseline", file: "src/cli/eval.ts", find: "  process.stdout.write(renderEvalTable(result));\n  if (writeBaseline && unclean.length === 0) {\n    const path = env[\"BASELINE_PATH\"] ?? BASELINE_PATH;\n    try {\n      writeFileSync(path, `${baselineJson(result)}\\n`);\n    } catch (e) {\n      process.stderr.write(`cannot write the baseline to ${oneLine(path)} (${errorLabel(e)})\\n`);\n      return 2;\n    }\n    process.stderr.write(`baseline written to ${oneLine(path)}\\n`);\n  }\n", replace: "  if (writeBaseline && unclean.length === 0) {\n    const path = env[\"BASELINE_PATH\"] ?? BASELINE_PATH;\n    try {\n      writeFileSync(path, `${baselineJson(result)}\\n`);\n    } catch (e) {\n      process.stderr.write(`cannot write the baseline to ${oneLine(path)} (${errorLabel(e)})\\n`);\n      return 2;\n    }\n    process.stderr.write(`baseline written to ${oneLine(path)}\\n`);\n  }\n  process.stdout.write(renderEvalTable(result));\n" },
  // Untrusted text in the report: no control character, tag, link, unmatched backtick or line-start marker reaches it from any field.
  { id: "untrusted-control-kept", file: "src/render/report-markdown.ts", find: '  return text.replace(CONTROL, " ");', replace: "  return text;" },
  { id: "untrusted-control-no-c1", file: "src/render/report-markdown.ts", find: "\\u007f-\\u009f", replace: "\\u007f" },
  { id: "untrusted-control-no-line-sep", file: "src/render/report-markdown.ts", find: "\\u{2028}\\u{2029}", replace: "" },
  { id: "untrusted-lt-raw", file: "src/render/report-markdown.ts", find: 'c === "<" || c === "[" || c === "&" || more.includes(c)', replace: 'c === "[" || c === "&" || more.includes(c)' },
  { id: "untrusted-bracket-raw", file: "src/render/report-markdown.ts", find: 'c === "<" || c === "[" || c === "&" || more.includes(c)', replace: 'c === "<" || c === "&" || more.includes(c)' },
  { id: "untrusted-unmatched-backtick-raw", file: "src/render/report-markdown.ts", find: '"\\\\`".repeat(n)', replace: '"`".repeat(n)' },
  { id: "untrusted-escape-pair-ignored", file: "src/render/report-markdown.ts", find: 'if (c === "\\\\" && ', replace: "if (false && " },
  { id: "untrusted-closer-any-length", file: "src/render/report-markdown.ts", find: "if (k - j === n) return j;", replace: "if (k - j >= n) return j;" },
  { id: "untrusted-title-star-raw", file: "src/render/report-markdown.ts", find: 'inline(f.title, "*")', replace: "inline(f.title)" },
  { id: "untrusted-blank-title-rule", file: "src/render/report-markdown.ts", find: '.trim() || "(no title)"', replace: ".trim()" },
  { id: "linestart-no-marker-escape", file: "src/render/report-markdown.ts", find: '.replace(/^[#>+\\-*_~]/, "\\\\$&")', replace: "" },
  { id: "linestart-plus-kept", file: "src/render/report-markdown.ts", find: "/^[#>+\\-*_~]/", replace: "/^[#>\\-*_~]/" },
  { id: "linestart-ordered-paren-kept", file: "src/render/report-markdown.ts", find: "([.)])", replace: "([.])" },
  { id: "linestart-ordered-kept", file: "src/render/report-markdown.ts", find: '.replace(/^(\\d{1,9})([.)])/, "$1\\\\$2")', replace: "" },
  { id: "linestart-spaces-kept", file: "src/render/report-markdown.ts", find: '.replace(/^ +/, "")', replace: "" },
  { id: "loc-file-not-line-start", file: "src/render/report-markdown.ts", find: "const file = lineStart(f.file);", replace: "const file = inline(f.file);" },
  { id: "rationale-raw", file: "src/render/report-markdown.ts", find: "lineStart(f.rationale)", replace: "f.rationale" },
  { id: "fix-raw", file: "src/render/report-markdown.ts", find: "inline(f.suggestedFix)", replace: "f.suggestedFix" },
  { id: "drop-title-raw", file: "src/render/report-markdown.ts", find: "inline(f.title)", replace: "f.title" },
  { id: "drop-reasoning-raw", file: "src/render/report-markdown.ts", find: "inline(f.verdict.reasoning)", replace: "f.verdict.reasoning" },
  { id: "gap-file-raw", file: "src/render/report-markdown.ts", find: "inline(n.file)", replace: "n.file" },
  { id: "gap-reason-raw", file: "src/render/report-markdown.ts", find: 'inline(n.reason, "*_")', replace: "n.reason" },
  { id: "failure-reason-raw", file: "src/render/report-markdown.ts", find: 'inline(failureReason(report.failedNodes, report.coverage) ?? "", "*_")', replace: '(failureReason(report.failedNodes, report.coverage) ?? "")' },
  // No emphasis from a failure reason, a gap reason or a model name, and a trailing backslash cannot escape the closing marker.
  { id: "failure-reason-star-raw", file: "src/render/report-markdown.ts", find: 'report.coverage) ?? "", "*_")', replace: 'report.coverage) ?? "", "_")' },
  { id: "failure-reason-underscore-raw", file: "src/render/report-markdown.ts", find: 'report.coverage) ?? "", "*_")', replace: 'report.coverage) ?? "", "*")' },
  { id: "gap-reason-star-raw", file: "src/render/report-markdown.ts", find: 'inline(n.reason, "*_")', replace: 'inline(n.reason, "_")' },
  { id: "gap-reason-underscore-raw", file: "src/render/report-markdown.ts", find: 'inline(n.reason, "*_")', replace: 'inline(n.reason, "*")' },
  { id: "models-raw", file: "src/render/report-markdown.ts", find: '${role}: ${inline(model, "*_")}', replace: "${role}: ${model}" },
  { id: "models-emphasis-raw", file: "src/render/report-markdown.ts", find: '${role}: ${inline(model, "*_")}', replace: "${role}: ${inline(model)}" },
  { id: "inline-trailing-backslash-kept", file: "src/render/report-markdown.ts", find: " || trailing ?", replace: " ?" },
  { id: "inline-trailing-backslash-last-char-only", file: "src/render/report-markdown.ts", find: 's.slice(i + 1).trim() === ""', replace: "i === s.length - 1" },
  { id: "trace-control-kept", file: "src/render/trace-summary.ts", find: "return oneLine(", replace: "return (" },
  // One issue reads "1 issue", the impact labels read the rounded values, and the program prints no em dash.
  { id: "issue-plural-always", file: "src/render/report-markdown.ts", find: 'groups.length === 1 ? "issue" : "issues"', replace: '"issues"' },
  { id: "impact-unrounded", file: "src/render/eval-table.ts", find: "whole(to.precision) - whole(from.precision)", replace: "to.precision - from.precision" },
  { id: "impact-recall-unrounded", file: "src/render/eval-table.ts", find: "whole(to.recall) - whole(from.recall)", replace: "to.recall - from.recall" },
  { id: "report-heading-em-dash", file: "src/render/report-markdown.ts", find: "# Code review · run", replace: "# Code review \u{2014} run" },
  { id: "trace-placeholder-em-dash", file: "src/render/trace-summary.ts", find: 'const model = r.model ?? "-";', replace: 'const model = r.model ?? "\u{2014}";' },
  { id: "scheduler-em-dash", file: "src/domain/dag/scheduler.ts", find: "cycle or deadlock: pending", replace: "cycle or deadlock \u{2014} pending" },
  // The planner's trace counts the hunks it was shown, and a plan item refused twice is one coverage gap.
  { id: "planner-trace-counts-parsed-hunks", file: "src/domain/orchestrator.ts", find: "inputSummary: `${reviewable.shown.length} hunk(s)`,", replace: "inputSummary: `${diffSummary.hunks} hunk(s)`," },
  { id: "planner-refused-listed-twice", file: "src/domain/agents/planner.ts", find: "    if (refused.some((r) => r.file === item.file && r.hunkIndex === item.hunkIndex)) continue; // refused once, listed once\n", replace: "" },
  // The recording-side shape errors are fatal, a planted defect has a real line range, and the reviewer's in-hunk rule.
  { id: "fx-shape-error-plain", file: "src/adapters/llm/fixture-store.ts", find: "    throw new FatalProviderError(`replay miss: fixture ${hash}.json is unreadable", replace: "    throw new Error(`replay miss: fixture ${hash}.json is unreadable" },
  { id: "rp-raw-error-plain", file: "src/adapters/llm/replay-provider.ts", find: "      throw new FatalProviderError(`replay miss: fixture ${hash}.json for a", replace: "      throw new Error(`replay miss: fixture ${hash}.json for a" },
  { id: "planted-defect-range-refine", file: "src/domain/schemas/eval.ts", find: "(d) => d.lineStart <= d.lineEnd", replace: "() => true" },
  { id: "reviewer-inhunk-always-true", file: "src/domain/agents/reviewer.ts", find: "l.newLineNo !== null && l.newLineNo >= f.lineStart && l.newLineNo <= f.lineEnd);", replace: "true);" },
  // The README eval table is compared with what the eval CLI prints, and the baseline test uses the CLI's own loader.
  { id: "eval-cli-own-threshold", file: "src/cli/eval.ts", find: "{ provider, cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, clock }", replace: "{ provider, cfg: { ...DEFAULT_KEEP, confidenceThreshold: 0.75 }, concurrency: DEFAULT_CONCURRENCY, clock }" },
  { id: "review-cli-own-threshold", file: "src/cli/review.ts", find: "cfg: DEFAULT_KEEP,", replace: "cfg: { ...DEFAULT_KEEP, confidenceThreshold: 0.75 }," },
  { id: "eval-cli-drops-last-case", file: "src/cli/eval.ts", find: "  return names.map((name) => ({", replace: "  return names.slice(0, -1).map((name) => ({" },
  // Pins from review A2: who is dropped as refuted, dedupe merges, orders, the empty aggregate, the impact labels and the drop line.
  { id: "refuted-after-low-confidence", file: "src/domain/agents/decide-keep.ts", find: "  if (verdict.outcome === \"refuted\") return { keep: false, keptBy: [], droppedBy: \"refuted\" };\n  if (verdict.verifierConfidence < cfg.confidenceThreshold) return { keep: false, keptBy: [], droppedBy: \"low-confidence\" };", replace: "  if (verdict.verifierConfidence < cfg.confidenceThreshold) return { keep: false, keptBy: [], droppedBy: \"low-confidence\" };\n  if (verdict.outcome === \"refuted\") return { keep: false, keptBy: [], droppedBy: \"refuted\" };" },
  { id: "dedupe-always-joins-rationale", file: "src/domain/agents/aggregate.ts", find: "existing.rationale === finding.rationale ? existing.rationale : ", replace: "" },
  { id: "dedupe-fix-from-later", file: "src/domain/agents/aggregate.ts", find: "suggestedFix: existing.suggestedFix ?? finding.suggestedFix,", replace: "suggestedFix: finding.suggestedFix ?? existing.suggestedFix," },
  { id: "sort-line-descending", file: "src/domain/agents/aggregate.ts", find: "return a.lineStart - b.lineStart;", replace: "return b.lineStart - a.lineStart;" },
  { id: "sort-file-descending", file: "src/domain/agents/aggregate.ts", find: "return a.file < b.file ? -1 : 1;", replace: "return a.file < b.file ? 1 : -1;" },
  { id: "dropped-unsorted", file: "src/domain/agents/aggregate.ts", find: "  dropped.sort(bySeverityThenLocation);\n", replace: "" },
  { id: "matcher-no-tolerance-high", file: "src/eval/matcher.ts", find: "d.lineStart <= f.lineEnd + tolerance", replace: "d.lineStart <= f.lineEnd" },
  { id: "aggregate-recall-zero-defects", file: "src/eval/scorer.ts", find: "recall: defects === 0 ? 1 : tp / defects,", replace: "recall: defects === 0 ? 0 : tp / defects," },
  { id: "aggregate-precision-zero-findings", file: "src/eval/scorer.ts", find: "precision: findings === 0 ? 1 : tp / findings,\n    falsePositiveRate", replace: "precision: findings === 0 ? 0 : tp / findings,\n    falsePositiveRate" },
  { id: "impact-loss-says-gain", file: "src/render/eval-table.ts", find: "dp < 0 ? \"loss\"", replace: "dp < 0 ? \"gain\"" },
  { id: "impact-cost-says-no-cost", file: "src/render/eval-table.ts", find: "dr < 0 ? \"cost\"", replace: "dr < 0 ? \"no cost\"" },
  { id: "drop-line-hides-outcome", file: "src/render/report-markdown.ts", find: ": ${f.verdict.outcome} (${f.verdict.verifierConfidence.toFixed(2)}): ", replace: ": (${f.verdict.verifierConfidence.toFixed(2)}): " },
  { id: "drop-line-hides-reasoning", file: "src/render/report-markdown.ts", find: "): ${inline(f.verdict.reasoning)}`);", replace: ")`);" },
  { id: "count-line-always-grouped", file: "src/render/report-markdown.ts", find: "groups.length === report.findings.length", replace: "false" },
  { id: "eval-table-label-says-raw", file: "src/render/eval-table.ts", find: "reviewers, after same-lens dedupe (no verifier)", replace: "reviewers only (no verifier)" },
  // Round B6: the eval CLI's own match tolerance.
  { id: "eval-cli-tolerance-0", file: "src/cli/eval.ts", find: "MATCH_TOLERANCE = 3;", replace: "MATCH_TOLERANCE = 0;" },
  { id: "header-reason-not-shown", file: "src/render/report-markdown.ts", find: "      ? reason\n      : `Reviewed", replace: "      ? \"nothing\"\n      : `Reviewed" },
  // Round B7: errorLabel's instanceof test sits inside its try, and the one control-character definition covers the bidirectional controls.
  { id: "error-label-instanceof-outside-try", file: "src/cli/internal-error.ts", find: "  try {\n    if (!(e instanceof Error)) return typeof e;\n", replace: "  if (!(e instanceof Error)) return typeof e;\n  try {\n" },
  { id: "untrusted-control-no-bidi", file: "src/render/report-markdown.ts", find: "\\u{061c}\\u{200e}\\u{200f}\\u{202a}-\\u{202e}\\u{2066}-\\u{2069}", replace: "" },
  // Round B9: lone-CR text outside every hunk, two usage errors, stderr text through oneLine, the & escape, and the pins of the last sweeps.
  { id: "parse-cr-not-split", file: "src/domain/diff/parse-diff.ts", find: 'line.split("\\r").some(', replace: "[line].some(" },
  { id: "parse-cr-piece-not-section", file: "src/domain/diff/parse-diff.ts", find: "(piece) => FILE_HEADER.test(piece) || HUNK_LIKE.test(piece)", replace: "(piece) => HUNK_LIKE.test(piece)" },
  { id: "parse-cr-any-line-unread", file: "src/domain/diff/parse-diff.ts", find: ' || line.split("\\r").some((piece) => FILE_HEADER.test(piece) || HUNK_LIKE.test(piece))) return true;', replace: ' || line.includes("\\r") || HUNK_LIKE.test(line)) return true;' },
  { id: "parse-preamble-no-cr-pieces", file: "src/domain/diff/parse-diff.ts", find: "      if (unreadShape(lines[i]!)) unplaced.push(i + 1);", replace: "      if (HUNK_LIKE.test(lines[i]!)) unplaced.push(i + 1);" },
  { id: "parse-trailing-no-cr-pieces", file: "src/domain/diff/parse-diff.ts", find: "pending.filter((n) => unreadShape(lines[n - 1]!))", replace: "pending.filter((n) => HUNK_LIKE.test(lines[n - 1]!))" },
  { id: "parse-cr-header-line-read", file: "src/domain/diff/parse-diff.ts", find: '    if (line.includes("\\r") && pending.at(-1) !== i + 1) pending.push(i + 1);\n', replace: "" },
  { id: "parse-cr-header-line-twice", file: "src/domain/diff/parse-diff.ts", find: " && pending.at(-1) !== i + 1", replace: "" },
  { id: "review-extra-args-accepted", file: "src/cli/review.ts", find: "  if (argv.length !== 1 || !file) {", replace: "  if (!file) {" },
  { id: "eval-orphan-truth-accepted", file: "src/cli/eval.ts", find: "  if (orphan !== undefined) throw", replace: "  if (false) throw" },
  { id: "eval-zero-cases-accepted", file: "src/cli/eval.ts", find: "  if (names.length === 0) throw", replace: "  if (false) throw" },
  { id: "review-provider-error-control-kept", file: "src/cli/review.ts", find: "${oneLine(e instanceof Error ? e.message : String(e))}", replace: "${e instanceof Error ? e.message : String(e)}" },
  { id: "review-read-error-control-kept", file: "src/cli/review.ts", find: "${oneLine(`cannot read diff file ${file}: ${e instanceof Error ? e.message : String(e)}`)}", replace: "cannot read diff file ${file}: ${e instanceof Error ? e.message : String(e)}" },
  { id: "review-replay-miss-control-kept", file: "src/cli/review.ts", find: "${oneLine(e.message)}", replace: "${e.message}" },
  { id: "eval-unknown-arg-control-kept", file: "src/cli/eval.ts", find: "(unknown argument: ${oneLine(unknown)})", replace: "(unknown argument: ${unknown})" },
  { id: "eval-provider-error-control-kept", file: "src/cli/eval.ts", find: "${oneLine(e instanceof Error ? e.message : String(e))}", replace: "${e instanceof Error ? e.message : String(e)}" },
  { id: "eval-dataset-error-control-kept", file: "src/cli/eval.ts", find: "${oneLine(`cannot read the eval dataset in ${datasetDir}: ${why}`)}", replace: "cannot read the eval dataset in ${datasetDir}: ${why}" },
  { id: "eval-replay-miss-control-kept", file: "src/cli/eval.ts", find: "${oneLine(e.message)}", replace: "${e.message}" },
  { id: "eval-baseline-written-control-kept", file: "src/cli/eval.ts", find: "baseline written to ${oneLine(path)}", replace: "baseline written to ${path}" },
  { id: "eval-case-names-control-kept", file: "src/cli/eval.ts", find: "${oneLine(named)}", replace: "${named}" },
  { id: "untrusted-amp-raw", file: "src/render/report-markdown.ts", find: 'c === "[" || c === "&" || more.includes(c)', replace: 'c === "[" || more.includes(c)' },
  { id: "group-heading-last-member-lines", file: "src/render/report-markdown.ts", find: "`### ${emoji} ${f.severity} · ${loc(f)} · ${concerns}`", replace: "`### ${emoji} ${f.severity} · ${loc(group[group.length - 1]!)} · ${concerns}`" },
  { id: "group-confidence-lowest", file: "src/render/report-markdown.ts", find: "b.verdict.verifierConfidence > a.verdict.verifierConfidence ? b : a", replace: "b.verdict.verifierConfidence < a.verdict.verifierConfidence ? b : a" },
  { id: "trace-no-parents", file: "src/domain/orchestrator.ts", find: "    parentNodeIds: a.parentNodeIds,", replace: "    parentNodeIds: []," },
  { id: "trace-aggregator-no-parents", file: "src/domain/orchestrator.ts", find: "parentNodeIds: items.map((i) => `v:${i.finding.id}`),", replace: "parentNodeIds: []," },
  { id: "trace-verifier-parent-is-finding", file: "src/domain/orchestrator.ts", find: 'const parent = node.finding.id.replace(/#\\d+$/, "");', replace: "const parent = node.finding.id;" },
  { id: "linestart-ordered-1-to-3-digits", file: "src/render/report-markdown.ts", find: "(\\d{1,9})", replace: "(\\d{1,3})" },
  { id: "linestart-ordered-1-to-10-digits", file: "src/render/report-markdown.ts", find: "(\\d{1,9})", replace: "(\\d{1,10})" },
  { id: "matcher-takes-last-match", file: "src/eval/matcher.ts", find: "findings.find((f) => !used.has(f) && matchesDefect(f, defect, tolerance))", replace: "findings.findLast((f) => !used.has(f) && matchesDefect(f, defect, tolerance))" },
  { id: "replay-builds-sdk-client", file: "src/adapters/llm/make-provider.ts", find: '    case "replay":\n      return new ReplayProvider(opts.fixturesDir);', replace: '    case "replay":\n      liveCreator();\n      return new ReplayProvider(opts.fixturesDir);' },
  { id: "same-issue-feff-not-space", file: "src/domain/agents/same-issue.ts", find: '.replace(/\\s+/g, " ")', replace: '.replace(/[^\\S\\u{feff}]+/gu, " ")' },
  { id: "src-opens-websocket", file: "src/config.ts", find: "export const DEFAULT_CONCURRENCY", replace: 'export const _ws = () => new WebSocket("ws://x");\nexport const DEFAULT_CONCURRENCY' },
  // Round B10: text git did not print as a hunk, a binary marker or free text is never read as one.
  { id: "parse-no-change-hunk-read", file: "src/domain/diff/parse-diff.ts", find: '    if (!hunk.lines.some((l) => l.kind !== "context")) unplaced.push(i + 1);\n', replace: "" },
  { id: "parse-no-change-ignores-del", file: "src/domain/diff/parse-diff.ts", find: '(l) => l.kind !== "context"', replace: '(l) => l.kind === "add"' },
  { id: "parse-nul-not-unread", file: "src/domain/diff/parse-diff.ts", find: 'line.includes("\\u0000") || ', replace: "" },
  { id: "cli-not-utf8-any-shown", file: "src/cli/review.ts", find: "  if (reviewable.shown.length === 0 && reviewable.gaps.every((g) => g.section === 0)) {", replace: "  if (reviewable.gaps.every((g) => g.section === 0)) {" },
  { id: "cli-not-utf8-any-gap", file: "src/cli/review.ts", find: " && reviewable.gaps.every((g) => g.section === 0)) {", replace: ") {" },
  { id: "cli-not-utf8-no-gap-only", file: "src/cli/review.ts", find: "reviewable.gaps.every((g) => g.section === 0)", replace: "reviewable.gaps.length === 0" },
  { id: "parse-binary-prefix-only", file: "src/domain/diff/parse-diff.ts", find: "else if (binaryMarker(line)) binary = true;", replace: 'else if (line.startsWith("Binary files")) binary = true;' },
  { id: "parse-git-header-no-mode", file: "src/domain/diff/parse-diff.ts", find: "(?:old mode|new mode|index|", replace: "(?:index|" },
  { id: "parse-git-header-no-dissimilarity", file: "src/domain/diff/parse-diff.ts", find: "|similarity index|dissimilarity index|copy from|", replace: "|similarity index|copy from|" },
  { id: "parse-hunk-like-no-pipe", file: "src/domain/diff/parse-diff.ts", find: "const HUNK_LIKE = /^(?:[\\s>|]|", replace: "const HUNK_LIKE = /^(?:[\\s>]|" },
  { id: "binary-gap-no-file", file: "src/domain/diff/hunk-lookup.ts", find: "hunkIndex: 0, file: f.newPath ?? f.oldPath, reason: `binary file", replace: "hunkIndex: 0, file: null, reason: `binary file" },
  { id: "binary-gap-index-1", file: "src/domain/diff/hunk-lookup.ts", find: "      if (f.binary) gaps.push({ section: s + 1, hunkIndex: 0,", replace: "      if (f.binary) gaps.push({ section: s + 1, hunkIndex: 1," },
  { id: "eval-table-case-name-raw", file: "src/render/eval-table.ts", find: "out.push(`| ${oneLine(c.name).replace(", replace: "out.push(`| ${c.name.replace(" },
  { id: "trace-failed-reviewer-no-parent", file: "src/domain/orchestrator.ts", find: 'parentNodeIds: ["planner"], concern: node.task.concern, target: { file: node.task.file, hunkIndex: node.task.hunkIndex }, meta: obs.calls[0], status: "failed"', replace: 'parentNodeIds: [], concern: node.task.concern, target: { file: node.task.file, hunkIndex: node.task.hunkIndex }, meta: obs.calls[0], status: "failed"' },
  { id: "trace-failed-verifier-no-parent", file: "src/domain/orchestrator.ts", find: 'parentNodeIds: [parent], concern: node.finding.concern, target: { file: node.finding.file, hunkIndex: node.finding.hunkIndex }, meta: obs.calls[0], status: "failed"', replace: 'parentNodeIds: [], concern: node.finding.concern, target: { file: node.finding.file, hunkIndex: node.finding.hunkIndex }, meta: obs.calls[0], status: "failed"' },
  { id: "group-reported-by-distinct-concerns", file: "src/render/report-markdown.ts", find: "reported by ${group.length} reviewers", replace: "reported by ${new Set(group.map((g) => g.concern)).size} reviewers" },
  { id: "parse-cr-push-git-header-only", file: "src/domain/diff/parse-diff.ts", find: "&& pending.at(-1) !== i + 1) pending.push(i + 1);", replace: "&& GIT_HEADER.test(line) && pending.at(-1) !== i + 1) pending.push(i + 1);" },
  { id: "eval-combined-sorted-by-severity", file: "src/eval/run-eval.ts", find: "const combined = [...report.findings, ...report.droppedFindings];", replace: 'const combined = [...report.findings, ...report.droppedFindings].sort((a, b) => (a.severity === "critical" ? 0 : 1) - (b.severity === "critical" ? 0 : 1));' },
  // Round B12: outside every hunk only text git prints there by default is placed, the binary patch body, two line regexes, the CLI's not-UTF-8 condition.
  { id: "parse-between-matches-nothing", file: "src/domain/diff/parse-diff.ts", find: "const BETWEEN = /^(?:[ \\t]|commit", replace: "const BETWEEN = /^(?!)(?:[ \\t]|commit" },
  { id: "parse-between-matches-everything", file: "src/domain/diff/parse-diff.ts", find: "const BETWEEN = /^(?:[ \\t]|", replace: "const BETWEEN = /^(?:|[ \\t]|" },
  { id: "parse-strict-blank-unread", file: "src/domain/diff/parse-diff.ts", find: '  return line.trim() !== "" && !BETWEEN.test(line);', replace: "  return !BETWEEN.test(line);" },
  { id: "parse-binary-body-unread", file: "src/domain/diff/parse-diff.ts", find: 'else if (binaryBody && (line.trim() === "" || BINARY_BODY.test(line))) binaryBody = true;', replace: "else if (false) binaryBody = true;" },
  { id: "parse-binary-body-no-literal", file: "src/domain/diff/parse-diff.ts", find: "/^(?:(?:literal|delta) \\d+|", replace: "/^(?:" },
  { id: "parse-binary-marker-no-s-flag", file: "src/domain/diff/parse-diff.ts", find: '  if (!line.startsWith("Binary files ") || !line.endsWith(" differ")) return false;\n', replace: '  if (!line.startsWith("Binary files ") || !line.endsWith(" differ") || line.includes("\\r")) return false;\n' },
  { id: "parse-binary-marker-unanchored", file: "src/domain/diff/parse-diff.ts", find: "else if (binaryMarker(line)) binary = true;", replace: 'else if (line.endsWith("differ")) binary = true;' },
  { id: "parse-hunk-header-tail-dot", file: "src/domain/diff/parse-diff.ts", find: "@@([^\\r]*)$/;", replace: "@@(.*)$/;" },
  { id: "parse-hunk-header-tail-any", file: "src/domain/diff/parse-diff.ts", find: "@@([^\\r]*)$/;", replace: "@@([\\s\\S]*)$/;" },
  { id: "cli-not-utf8-some-nul", file: "src/cli/review.ts", find: "diff.unplaced.every((n) => rawLines[n - 1]?.includes(", replace: "diff.unplaced.some((n) => rawLines[n - 1]?.includes(" },
  { id: "cli-not-utf8-no-outside-line", file: "src/cli/review.ts", find: "(diff.unplaced.length > 0 && diff.unplaced.every(", replace: "(diff.unplaced.every(" },
  // Round B13, B12-L2: the binary patch body's gate, reset and delta line, and the I-N5 and I-N2 pins.
  { id: "parse-binary-body-ungated", file: "src/domain/diff/parse-diff.ts", find: "else if (binaryBody && (", replace: "else if ((" },
  { id: "parse-binary-body-no-reset", file: "src/domain/diff/parse-diff.ts", find: "      binaryBody = false;\n", replace: "" },
  { id: "parse-binary-body-no-delta", file: "src/domain/diff/parse-diff.ts", find: "(?:literal|delta) \\d+", replace: "(?:literal) \\d+" },
  { id: "parse-backward-hunk-header-listed", file: "src/domain/diff/parse-diff.ts", find: "    for (const n of pending) unplaced.push(n);\n", replace: "    for (const n of pending) unplaced.push(n);\n    if (hunks.length > 0 && pending.length === 0 && Number(m[1]) <= hunks.at(-1)!.oldStart) unplaced.push(i + 1);\n" },
  { id: "parse-context-past-counts-cut", file: "src/domain/diff/parse-diff.ts", find: '    } else if (marker === " ") {', replace: '    } else if (marker === " " && open) {' },
  // Round B13, N-2: a | or a \ in a case name is escaped in its per-case row.
  { id: "eval-table-case-name-cell-raw", file: "src/render/eval-table.ts", find: '.replace(/[!-,\\/:-@[-`{-~]/g, "\\\\$&")', replace: "" },
  // Round B13, O-1: the baseline file holds no raw control of the report's class.
  { id: "eval-baseline-controls-raw", file: "src/cli/eval.ts", find: "writeFileSync(path, `${baselineJson(result)}", replace: "writeFileSync(path, `${JSON.stringify(result, null, 2)}" },
  // Round B13, N-1: the verifier row and the sweep rows list kept findings first, then dropped ones, not one severity-sorted list.
  { id: "eval-verifier-row-sorted", file: "src/eval/run-eval.ts", find: "const verifierKept = combined.filter((vf) => survivesVerifier(vf.droppedBy));", replace: 'const SEV = ["critical", "high", "medium", "low", "info"]; const verifierKept = combined.filter((vf) => survivesVerifier(vf.droppedBy)).sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity));' },
  { id: "eval-sweep-row-sorted", file: "src/eval/run-eval.ts", find: "  return combined.filter((vf) => decideKeep(vf.verdict, vf, vf.reviewerVotes, cfg).keep);", replace: '  const SEV = ["critical", "high", "medium", "low", "info"]; return combined.filter((vf) => decideKeep(vf.verdict, vf, vf.reviewerVotes, cfg).keep).sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity));' },
  // Round B14, BI5-B1 + BI5-B2: errMsg never throws and always returns a string; a node ended failed with nothing on record is listed.
  { id: "errmsg-no-try", file: "src/domain/orchestrator.ts", find: '  } catch {\n    return "unknown error";\n  }', replace: "  } catch (x) {\n    throw x;\n  }" },
  { id: "errmsg-no-string-check", file: "src/domain/orchestrator.ts", find: 'return typeof m === "string" ? m : "unknown error";', replace: "return m as string;" },
  { id: "reviewer-backstop-not-listed", file: "src/domain/orchestrator.ts", find: 'failedNodes.push({ nodeId: n.id, type: "reviewer", concern: n.task.concern, file: n.task.file, reason: "reviewer failed: no reason was recorded" });', replace: "" },
  { id: "reviewer-backstop-ignores-record", file: "src/domain/orchestrator.ts", find: 'n.status !== "success" && !failedNodes.some((f) => f.nodeId === n.id && f.type === "reviewer")', replace: 'n.status !== "success"' },
  { id: "verifier-backstop-no-verdict", file: "src/domain/orchestrator.ts", find: 'reasoning: "verifier failed; kept unverified: no reason was recorded", unverified: true });', replace: 'reasoning: "verifier failed; kept unverified: no reason was recorded", unverified: false });' },
  { id: "verifier-backstop-not-listed", file: "src/domain/orchestrator.ts", find: 'failedNodes.push({ nodeId: n.id, type: "verifier", concern: n.finding.concern, file: n.finding.file, reason: "verifier failed: no reason was recorded" });', replace: "" },
  // Round B14, C13-I-2 + M-2: the case cell escapes every ASCII punctuation character but - and ., not only | and \.
  { id: "eval-table-case-name-cell-pipe-only", file: "src/render/eval-table.ts", find: "/[!-,\\/:-@[-`{-~]/g", replace: "/[\\\\|]/g" },
  // Round B14, D1-I-2 fallback: cleanPath drops a leading a/ or b/ from every ---, +++ and rename path.
  { id: "path-prefix-kept", file: "src/domain/diff/parse-diff.ts", find: '  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);\n', replace: "" },
  // Round B14, D1-K-1: the version line of a format-patch signature also takes Apple's build suffix, and only that.
  { id: "parse-between-version-no-apple", file: "src/domain/diff/parse-diff.ts", find: "\\d+\\.\\d[.\\w]*(?: \\(Apple Git-[\\d.]+\\))?$|", replace: "\\d+\\.\\d[.\\w]*$|" },
  // One row per entry of BETWEEN with no pin before round B14 (O-B12-2): the entry removed from the list; tests/domain/parse-diff.between.test.ts.
  { id: "parse-between-no-AuthorDate", file: "src/domain/diff/parse-diff.ts", find: "|AuthorDate: ", replace: "" },
  { id: "parse-between-no-Commit", file: "src/domain/diff/parse-diff.ts", find: "|Commit: ", replace: "" },
  { id: "parse-between-no-CommitDate", file: "src/domain/diff/parse-diff.ts", find: "|CommitDate: ", replace: "" },
  { id: "parse-between-no-tag", file: "src/domain/diff/parse-diff.ts", find: "|tag ", replace: "" },
  { id: "parse-between-no-Tagger", file: "src/domain/diff/parse-diff.ts", find: "|Tagger: ", replace: "" },
  { id: "parse-between-no-Notes", file: "src/domain/diff/parse-diff.ts", find: "|Notes", replace: "" },
  { id: "parse-between-no-Reflog", file: "src/domain/diff/parse-diff.ts", find: "|Reflog", replace: "" },
  { id: "parse-between-no-To", file: "src/domain/diff/parse-diff.ts", find: "|To: ", replace: "" },
  { id: "parse-between-no-Cc", file: "src/domain/diff/parse-diff.ts", find: "|Cc: ", replace: "" },
  { id: "parse-between-no-Message-Id", file: "src/domain/diff/parse-diff.ts", find: "|Message-I[dD]: ", replace: "" },
  { id: "parse-between-no-In-Reply-To", file: "src/domain/diff/parse-diff.ts", find: "|In-Reply-To: ", replace: "" },
  { id: "parse-between-no-References", file: "src/domain/diff/parse-diff.ts", find: "|References: ", replace: "" },
  { id: "parse-between-no-MIME-Version", file: "src/domain/diff/parse-diff.ts", find: "|MIME-Version: ", replace: "" },
  { id: "parse-between-no-Content", file: "src/domain/diff/parse-diff.ts", find: "|Content-", replace: "" },
  { id: "parse-between-no-X", file: "src/domain/diff/parse-diff.ts", find: "|X-|", replace: "|" },
  { id: "parse-between-no-hex-header", file: "src/domain/diff/parse-diff.ts", find: "|[0-9a-f]{7,40} )/;", replace: ")/;" },
  // Round B15, C14-N-I-1: one guarded test of a fatal provider error; each orchestrator catch reads no prototype unguarded.
  { id: "isfatal-no-try", file: "src/domain/ports/llm-provider.ts", find: "  try {\n    return e instanceof FatalProviderError;\n  } catch {\n    return false;\n  }\n", replace: "  return e instanceof FatalProviderError;\n" },
  { id: "planner-isfatal-unguarded", file: "src/domain/orchestrator.ts", find: "    if (isFatal(e)) throw ownFatal(e);\n", replace: "    if (e instanceof Object && isFatal(e)) throw ownFatal(e);\n" },
  { id: "reviewer-isfatal-unguarded", file: "src/domain/orchestrator.ts", find: '      if (isFatal(e)) fatal ??= ownFatal(e);\n      failedNodes.push({ nodeId: node.id, type: "reviewer"', replace: '      if (e instanceof Object && isFatal(e)) fatal ??= ownFatal(e);\n      failedNodes.push({ nodeId: node.id, type: "reviewer"' },
  { id: "verifier-isfatal-unguarded", file: "src/domain/orchestrator.ts", find: "      if (isFatal(e)) fatal ??= ownFatal(e);\n      verdictByFinding.set(", replace: "      if (e instanceof Object && isFatal(e)) fatal ??= ownFatal(e);\n      verdictByFinding.set(" },
  // Round B15, C15-I-1: each orchestrator catch ends the run with a fatal error the tool built, never the provider's own object.
  { id: "planner-fatal-not-own", file: "src/domain/orchestrator.ts", find: "    if (isFatal(e)) throw ownFatal(e);\n", replace: "    if (isFatal(e)) throw e;\n" },
  { id: "reviewer-fatal-not-own", file: "src/domain/orchestrator.ts", find: '      if (isFatal(e)) fatal ??= ownFatal(e);\n      failedNodes.push({ nodeId: node.id, type: "reviewer"', replace: '      if (isFatal(e)) fatal ??= e;\n      failedNodes.push({ nodeId: node.id, type: "reviewer"' },
  { id: "verifier-fatal-not-own", file: "src/domain/orchestrator.ts", find: "      if (isFatal(e)) fatal ??= ownFatal(e);\n      verdictByFinding.set(", replace: "      if (isFatal(e)) fatal ??= e;\n      verdictByFinding.set(" },
  // Round B15, C14-M-5: the binary marker as string tests, each bound; the version form with one digit after the dot.
  { id: "binary-marker-prefix-no-space", file: "src/domain/diff/parse-diff.ts", find: '!line.startsWith("Binary files ")', replace: '!line.startsWith("Binary files")' },
  { id: "binary-marker-suffix-no-space", file: "src/domain/diff/parse-diff.ts", find: '!line.endsWith(" differ")', replace: '!line.endsWith("differ")' },
  { id: "binary-marker-and-from-start", file: "src/domain/diff/parse-diff.ts", find: 'line.indexOf(" and ", "Binary files ".length)', replace: 'line.indexOf(" and ")' },
  { id: "binary-marker-no-not-found-check", file: "src/domain/diff/parse-diff.ts", find: 'return and !== -1 && and + " and ".length', replace: 'return and + " and ".length' },
  { id: "binary-marker-strict-bound", file: "src/domain/diff/parse-diff.ts", find: 'and + " and ".length <= line.length', replace: 'and + " and ".length < line.length' },
  { id: "binary-marker-no-and-length", file: "src/domain/diff/parse-diff.ts", find: 'and + " and ".length <= line.length - " differ".length', replace: 'and <= line.length - " differ".length' },
  { id: "parse-between-version-quadratic", file: "src/domain/diff/parse-diff.ts", find: "|\\d+\\.\\d[.\\w]*(?: \\(Apple", replace: "|\\d+\\.\\d+[.\\w]*(?: \\(Apple" },
  { id: "parse-between-version-no-digit-after-dot", file: "src/domain/diff/parse-diff.ts", find: "|\\d+\\.\\d[.\\w]*(?: \\(Apple", replace: "|\\d+\\.[.\\w]*(?: \\(Apple" },
  // Round B15, C14-M-4: the two loops that list a million lines, put back as spreads (RangeError past the call-stack limit).
  { id: "loop-outside-spread", file: "src/domain/diff/parse-diff.ts", find: "    for (const n of outside) unplaced.push(n);\n", replace: "    unplaced.push(...outside);\n" },
  { id: "loop-pending-spread", file: "src/domain/diff/parse-diff.ts", find: "    for (const n of pending) unplaced.push(n);\n", replace: "    unplaced.push(...pending);\n" },
];

const root = join(import.meta.dir, "..");
const TIMEOUT_MS = 120_000;
// A failing mutant can print a lot; the default 1 MiB buffer would end the run with ENOBUFS.
const MAX_BUFFER = 64 * 1024 * 1024;

interface SuiteRun { status: number; out: string }

// Returns the exit status and the output, or "timeout" when it hung.
// Throws when the run itself failed (spawn error, killed by a signal): that proves nothing about the tests.
function suite(): SuiteRun | "timeout" {
  const r = spawnSync("bun", ["test"], { cwd: root, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER });
  if (r.error !== undefined) {
    if ("code" in r.error && r.error.code === "ETIMEDOUT") return "timeout";
    throw r.error;
  }
  if (r.status === null) throw new Error(`test run ended by signal ${r.signal}`);
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

/** How many tests the run executed: the "N pass" and "N fail" lines added up, or null when they are not there. */
function executed(out: string): number | null {
  const pass = /^\s*(\d+) pass$/m.exec(out);
  const failed = /^\s*(\d+) fail$/m.exec(out);
  return pass === null || failed === null ? null : Number(pass[1]) + Number(failed[1]);
}

/**
 * survived: the suite passed. killed: it exited non-zero, printed a `(fail)` line, and ran as many tests as the
 * baseline. error: it exited non-zero without those (a load or syntax error), which proves nothing about the tests.
 * timeout: the run hung, so no test result exists; it is reported as an error, never as a kill.
 */
function classify(run: SuiteRun | "timeout", baselineTests: number): "survived" | "killed" | "timeout" | "error" {
  if (run === "timeout") return "timeout";
  if (run.status === 0) return "survived";
  return /^\(fail\) /m.test(run.out) && executed(run.out) === baselineTests ? "killed" : "error";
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

// A mutant left in src by an interrupted run would become the "original" below, and an uncommitted test would count
// kills no commit holds: stop unless the whole work tree is as committed.
// The script's root must be the repository's own top level (a copy inside another work tree would pass vacuously),
// and an untracked file anywhere in the work tree counts as a difference.
const git = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
const gitFailure = (r: ReturnType<typeof git>): string | null =>
  r.error !== undefined || r.status === null || r.status !== 0
    ? String(r.error ?? (r.status === null ? r.signal : `exit ${r.status}: ${r.stderr.trim()}`))
    : null;
const top = git(["rev-parse", "--show-toplevel"]);
const topFailure = gitFailure(top);
if (topFailure !== null) fail(2, `setup: git failed (no repository here, or git is missing): ${topFailure}`);
const same = (a: string, b: string) => (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
if (!same(top.stdout.trim(), root)) fail(2, `setup: ${root} is not the top level of its repository (${top.stdout.trim()}); run the script from the repository's own scripts folder`);
const tree = git(["status", "--porcelain", "--untracked-files=all"]);
const treeFailure = gitFailure(tree);
if (treeFailure !== null) fail(2, `setup: git failed while comparing the work tree with HEAD: ${treeFailure}`);
if (tree.stdout.trim() !== "") fail(2, "setup: the work tree differs from HEAD or holds an untracked file (a mutant left by an interrupted run, or uncommitted work such as a local test that would count kills no commit holds); restore or commit it first");

let baselineTests: number | null = null;
try {
  const run = suite();
  if (run === "timeout" || run.status !== 0) fail(2, "setup: baseline test suite is not green; no mutant applied");
  baselineTests = executed(run.out);
} catch (e) {
  fail(2, `setup: baseline run failed: ${String(e)}`);
}
if (baselineTests === null || baselineTests === 0) fail(2, "setup: could not read the baseline's test count");

const survivors: string[] = [];
let killed = 0;
let runnerError = "";
try {
  for (const m of MUTS) {
    const path = join(root, m.file);
    let result: ReturnType<typeof classify>;
    try {
      writeFileSync(path, originals.get(path)!.replace(m.find, () => m.replace));
      result = classify(suite(), baselineTests);
    } catch (e) {
      runnerError = `setup: row ${m.id}: test run failed: ${String(e)}`;
      break;
    }
    writeFileSync(path, originals.get(path)!);
    if (result === "error") {
      runnerError = `setup: row ${m.id}: the run failed without a failing test or with a different test count (a load or syntax error?); that is no kill`;
      break;
    }
    if (result === "timeout") {
      runnerError = `setup: row ${m.id}: timed out after ${TIMEOUT_MS} ms, no kill (a hung run executed no test)`;
      console.log(`${m.id} TIMED OUT, NO KILL ${m.file}`);
      break;
    }
    if (result === "survived") survivors.push(m.id);
    else killed++;
    console.log(`${m.id} ${result.toUpperCase()} ${m.file}`);
  }
} catch (e) {
  // An exception outside the test run (a file that cannot be written, say) is a setup problem, not a survivor.
  runnerError = `setup: exception in the mutation loop: ${String(e)}`;
} finally {
  const bad: string[] = [];
  for (const [path, content] of originals) {
    try {
      writeFileSync(path, content);
      if (readFileSync(path, "utf8") !== content) bad.push(`${path} (it reads back different from the original)`);
    } catch (e) {
      bad.push(`${path} (${String(e)})`);
    }
  }
  if (bad.length > 0) fail(2, `setup: file not restored, may still be mutated: ${bad.join(", ")}${runnerError === "" ? "" : `; the run had stopped on: ${runnerError}`}`);
}
if (runnerError !== "") fail(2, runnerError);

console.log(`${killed} killed, ${survivors.length} survived, ${MUTS.length} mutants`);
const unexpected = survivors.filter((id) => !KNOWN_SURVIVORS.has(id));
const nowKilled = [...KNOWN_SURVIVORS].filter((id) => !survivors.includes(id));
if (unexpected.length > 0) console.error(`survived but not in KNOWN_SURVIVORS: ${unexpected.join(", ")}`);
if (nowKilled.length > 0) console.error(`in KNOWN_SURVIVORS but killed: ${nowKilled.join(", ")}`);
process.exit(unexpected.length + nowKilled.length > 0 ? 1 : 0);
