# quorum

A multi-agent code-review engine. A planner splits a diff into a set of review tasks, specialist reviewers run in parallel, and a separate verifier tries to refute every finding before it reaches the report. It runs offline and deterministically with no API key, so `git clone && bun install && bun test` works in under a minute.

```
diff ─► planner ─► reviewers (parallel, per-concern) ─► verifier (isolated, per-finding) ─► aggregator ─► report + JSONL trace
            │              │                                    │
       picks which    correctness · security ·            tries to REFUTE each
       concerns each   performance · maintainability       finding from only the
       hunk needs      (one class, per-concern rubric)      single hunk it touches
```

It implements one pattern (planner, reviewers, verifier) and puts the work into the parts that make a multi-agent system reproducible and measurable.

## What it does

1. **Runs offline and deterministically.** Every model call goes through an `LLMProvider` port. The default `ReplayProvider` reads content-hash-keyed fixtures and has no network client, so a cache miss throws. `bun test` passes with no key, and CI runs it on a fresh checkout with no secrets configured.
2. **Handles failure per node.** Each reviewer and verifier node ends as `success` or `failed`. Schema-validation errors are retried, refusals are handled, and a dead reviewer shows up in the report as a coverage gap instead of crashing the run.
3. **Scores the pipeline step by step.** The eval reports precision and recall for the reviewers after the same-lens dedupe, then with the isolated verifier, then with the keep rule, plus a keep-threshold sensitivity sweep. On the committed data the verifier refutes nothing, so the only change in the scoreboard comes from the keep rule (see The eval).
4. **Types every boundary.** Zod schemas are the single source of truth. The Anthropic `json_schema` is derived from them, and checks JSON Schema can't express (such as `lineStart ≤ lineEnd`) feed the retry loop.
5. **Traces every node.** Each node writes a JSONL record with latency, status and parents. A node that calls a model also records the model and its token counts.
6. **Builds the review tasks from the diff.** The planner chooses and scopes concerns per hunk, so the number of nodes depends on the diff. Every reviewer and verifier node is created with no parents, so the pipeline runs as two capped fan-out phases (reviewers, then verifiers) on a scheduler that also supports dependencies.

## Quickstart (offline, no key)

```bash
bun install
bun test                       # full suite, no API key needed
bun run typecheck              # strict tsc

bun run review examples/demo.diff   # replays the committed example; your own diff needs PROVIDER=live and a key
bun run eval                        # scored eval over the dataset (offline)
```

`bun run review` prints a Markdown report to stdout, a readable execution trace to stderr, and writes a JSONL trace to `runs/<runId>.jsonl`.

### Example: `bun run review examples/demo.diff`

The demo diff adds a SQL-injection-prone query, a possible null dereference, and a line that looks suspicious but is fine. This is the real output from the committed fixtures (recorded from live models, see Provenance). Long lines are cut with ` ...`. `bun test` checks that every line below is the start of a line the program prints, in order.

<!-- demo:start -->
```
# Code review · run `run-8102fc83`

**Status:** success · **Files:** 1 · **Hunks:** 1 · Reviewed 2 of 2 planned tasks
**Cost:** ~$0.0843 (11366 in / 1284 out tokens) · **Latency:** 13ms

## Findings (2 issues, from 3 kept findings)

### 🔴 critical · src/users.ts:11 · security + correctness

**SQL Injection via string concatenation**

The `id` parameter is concatenated directly into a raw SQL string without any sanitization or ...

_Suggested fix:_ Use a parameterized query: `this.db.raw('SELECT * FROM users WHERE id = ?', [id])` ...

_Kept by verifier, votes>=2, high-severity · 2 vote(s) · verifier upheld (0.97) · reported by 2 reviewers, shown once_

### 🟠 high · src/users.ts:15–16 · correctness

**Null/undefined dereference when cache miss returns null or undefined**

`this.cache.get(id)` may return `null` or `undefined` if the key is absent. Accessing `.profile` on ...

_Suggested fix:_ Guard against a missing cache entry: `if (!user || !user.profile) return null;` ...

_Kept by verifier, high-severity · 1 vote(s) · verifier upheld (0.90)_

## Models

planner: claude-opus-4-8 · reviewer: claude-sonnet-4-6 · verifier: claude-opus-4-8
```
<!-- demo:end -->

The planner chose security and correctness for this hunk. Both reviewers flagged the injection, which gives it two votes; the report shows it once. Neither reviewer flagged the harmless `items.map(...)` line. The trace holds one planner, two reviewers, three verifiers and one aggregator. The aggregator makes no model call, so its record has no model or token count. Token counts in these fixtures are not per-request API usage, so the cost line shows the cost model working, not a real cost. In replay the report's latency is read from a counter clock, so it counts clock ticks, not time.

## Architecture: ports and adapters

The domain depends only on ports (`LLMProvider`, `Clock`). The Anthropic SDK and all filesystem IO live in adapters. An architecture test scans `src/domain/**` and fails if it imports the SDK, a Node IO builtin, or anything from `adapters/`.

```
src/
├── domain/                  PURE: no SDK, no fs, no wall clock
│   ├── diff/                unified-diff parser + hunk rendering
│   ├── dag/                 node status model + ready-set + capped scheduler
│   ├── schemas/             Zod contracts (the single source of truth)
│   ├── agents/              planner · reviewer · verifier · decideKeep · aggregate
│   ├── orchestrator.ts      wires the pipeline through the scheduler
│   └── ports/               LLMProvider, Clock
├── adapters/
│   ├── llm/                 Anthropic adapter · replay reader · recorder · hashing
│   └── io/                  JSONL trace writer
├── eval/                    matcher · scorer · runner + dataset/
├── render/                  markdown report · trace summary · eval table
└── cli/                     review · eval
```

## Determinism and the replay provider

- Each request is hashed with `sha256` over `{model, effort, maxTokens, system, user, schemaJson}`. Keys are sorted recursively, newlines are normalised to LF, and nothing volatile goes into the key.
- `record` mode writes `fixtures/llm/<hash>.json`. `replay` mode (the default) reads it or throws on a miss. The replay provider has no Anthropic client, so it cannot reach the network in CI.
- A dependency bump that re-serialises schemas (Zod, for example) changes the hash and invalidates fixtures. Re-record after such bumps.

Full run-level reproducibility holds in replay mode. With a live model, nodes are pure over their inputs and only commit output on success, so retrying a node is safe, but model output will differ between runs.

## The eval

`bun run eval` runs each dataset case through the pipeline once, then computes every metric by re-applying the pure keep-decision. This is its output on the recorded fixtures. The same result is committed as `eval/baseline.json`; `bun test` replays the eval and fails if the result differs from that file, and fails if the block below differs from what the program prints.

<!-- eval:start -->

## Eval scoreboard

| config | recall | precision | FP-rate | TP | FP | dup | missed |
|---|---|---|---|---|---|---|---|
| reviewers, after same-lens dedupe (no verifier) | 100% | 43% | 57% | 3 | 4 | 0 | 0 |
| + isolated verifier | 100% | 43% | 57% | 3 | 4 | 0 | 0 |
| + keep rule (full pipeline) | 100% | 50% | 50% | 3 | 3 | 0 | 0 |

Verifier verdicts: 7 upheld, 0 refuted, 0 unverified

**Impact by step:** verifier: precision 43% → 43% (no change), recall 100% → 100% (no cost); then keep rule: precision 43% → 50% (gain), recall 100% → 100% (no cost).

### Keep-threshold sensitivity

| threshold | recall | precision | FP-rate |
|---|---|---|---|
| 0.6 | 100% | 50% | 50% |
| 0.75 | 100% | 60% | 40% |
| 0.85 | 100% | 75% | 25% |
| 0.95 | 33% | 100% | 0% |

### Per case

| case | kept / found | run |
|---|---|---|
| coerced-id-sql | 2 / 2 | success |
| const-table-sql | 1 / 2 | success |
| n-plus-one | 1 / 1 | success |
| null-deref | 1 / 1 | success |
| sql-injection | 1 / 1 | success |

<!-- eval:end -->

### Reading the scoreboard

The reviewers found every planted defect; recall is the same in all three rows. The dataset has one case per planted defect (an SQL injection, a null dereference, an N+1 query) and clean look-alikes: a constant table name and a `Number()`-coerced id, both concatenated into SQL but not injectable.

The verifier upheld every recorded finding and refuted none, so its row is the same as the reviewers-only row. The one finding the keep rule dropped is a low-severity "Redundant intermediate variable" note on the constant-table case, with one vote. The verifier upheld it. So the whole change in precision comes from the keep rule, and this dataset does not measure what the verifier's refutations do.

The sweep re-applies the keep rule at four thresholds. They run from below the lowest recorded verifier confidence to just below the highest, so the sweep is not flat: a stricter threshold raises precision and, at the last one, costs recall.

The dataset is a few hand-built cases, far too small to be a benchmark. What this repo shows is the harness; growing the dataset with real bugs from public repos is the next step.

### Provenance: how the fixtures were made

The committed fixtures were recorded from live Claude models (opus-4-8 for planner and verifier, sonnet-4-6 for reviewers) on 2026-06-18. Treat the scoreboard as a worked example of the method on real model output, not as a measure of model quality.

To re-record from live calls (this needs a key and spends tokens):

```bash
export ANTHROPIC_API_KEY=...                        # your key
rm fixtures/llm/*                                   # drop the old fixtures, so none is left orphaned
PROVIDER=record bun run review examples/demo.diff   # records the demo
PROVIDER=record bun run eval                        # records the eval
bun run eval --write-baseline                       # replays the new fixtures, rewrites eval/baseline.json
bun run review examples/demo.diff                   # replays the demo
```

Then copy the eval output into the README between the `eval:start` and `eval:end` markers, copy the demo output into the demo block (cut long lines with ` ...`), and run `bun test`. The tests fail until both blocks match what the program prints. The demo pin test in `tests/integration/orchestrator.test.ts` also fails if the new recording changes the demo's findings or votes.

## Model tiering

Tiering is config. The planner and verifier run on the strongest model because their output is hardest to check. The parallel, bounded reviewers run on a mid-tier model. Pinned IDs as of June 2026: `claude-opus-4-8`, `claude-sonnet-4-6`. Pricing is approximate and feeds only the report's cost line.

## Limitations

- Reviewers see each hunk plus its context lines, not the whole file or repo. Generate the diff with more context (`git diff -U20`) for a wider window. Whole-file and cross-file retrieval are out of scope.
- One diff in, one report out. One provider (Anthropic). JSONL persistence only.
- A finding's votes are the number of distinct concerns whose findings overlap its lines in the same file. Two different defects on the same lines can corroborate each other.
- The scoreboard's first row is not the reviewers' raw output. The dedupe that feeds it merges two findings of one concern on overlapping lines even when their titles differ. On the committed data the reviewers returned 10 findings and the dedupe left 7.
- The eval matches a finding to a planted defect only when the file and the concern agree and the lines are within the tolerance. A real defect reported only under another concern is scored as missed, plus one false positive.
- The report shows two findings as one issue when they share a location and their titles match after lowercasing and dropping punctuation, or one title starts with the other. The same defect under a reworded title is shown as two issues. Two different issues whose titles share an opening, on overlapping lines, are shown as one.
- The eval uses the same test only for a finding that matched no planted defect. Such a finding counts as a duplicate, not a false positive, when it is the same issue as a matched finding or as an earlier unmatched one. So two defects on the same lines, each matched by a same-titled finding, appear as one issue in the report and as two true positives in the eval.
- A planner that selects nothing is a `success` and exits 0, and the report says so. An instruction hidden in a diff could take that route, and no eval case covers it.
- The verifier's effect is not measured by this dataset: it upheld every recorded finding.
- No web UI, no auto-fix, no AST or semantic analysis. Cost is estimated from token counts, not capped.

## Tech

TypeScript on [Bun](https://bun.sh) · [Zod](https://zod.dev) v4 (schemas + native JSON Schema) · `@anthropic-ai/sdk` (structured outputs). Strict `tsconfig` (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). Built test-first.

## License

MIT
