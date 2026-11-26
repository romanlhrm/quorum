# Hardening plan

**Status:** plan only. No task has started. Written against `main` at `bc7b9a3` (26 Nov 2026).

**Goal:** make every claim in the README true of the committed code and data, and make the test suite fail when one stops being true.

**Approach:** fixes only, no new features. Ten small tasks, each test-first, each with one check that is red before the task and green after. No task changes a prompt or a model-facing schema, so the committed fixtures keep replaying and no API key is needed.

**Tech:** TypeScript on Bun, Zod v4, `bun:test`. No new dependencies.

## Global constraints

- No task changes a prompt string, `PlannerOutput`, `ReviewerOutput`, `VerifierOutput`, a `maxTokens` value or `tier-config.ts` model and effort values. Any of these changes the request hash and orphans the fixtures. The check is the same after every task: `bun run eval` replays all five cases with status `success`.
- Every task ends with `bun test`, `bun run typecheck` and `bun run mutate` (from Task 2 on) all exiting 0.
- Tests assert on behaviour through public functions. Fixtures in tests are built so that only the behaviour under test can make them pass.
- One commit per task, conventional prefix (`fix:`, `test:`, `docs:`, `ci:`).
- When a task edits or moves a line that a mutant row targets, it updates that row's `file` and `find` in the same commit. The script exits 2 on a row that no longer applies, so a stale row cannot pass as a kill.

## 1. What was measured

Sections 1.1 to 1.6 and 1.8 were executed on `bc7b9a3`. Sections 1.7 and 1.9 were read from the source.

### 1.1 A stale prompt leaves everything green

One character was changed in the planner's system prompt, which changes the request hash, so no fixture matches.

| Command | Result today |
|---|---|
| `bun test` | 114 pass, exit 0 |
| `bun run eval` | recall 0%, precision 100%, 3 missed, exit 0 |
| `bun run review examples/demo.diff` | `Status: partial`, 0 findings, exit 0 |

The replay provider does throw on a miss. The orchestrator catches that throw as an ordinary node failure, so nothing above it fails. The README and the CI comment both say a green run proves the project is offline-deterministic. Today a green run proves less than that.

### 1.2 The eval paragraph does not match the fixtures

- All 10 verifier verdicts in `fixtures/llm` are `upheld` (confidence 0.72 to 0.97). The verifier refutes nothing in the committed data.
- The one finding dropped in the eval ("Redundant intermediate variable", low severity, one vote, const-table case) was upheld at 0.90. The keep rule dropped it, not the verifier.
- So the precision change from 43% to 50% comes from the keep rule. The README says the verifier "refuted the injection flag on the constant-table case" and that "the gain comes from the verifier's refutations". Neither holds for these fixtures.
- The report prints dropped findings under "Dropped by the verifier", whatever dropped them.
- The threshold sweep (0.5, 0.6, 0.7) sits below the lowest recorded confidence (0.72). It is flat by construction and says nothing about the threshold.

### 1.3 The cost line is not API usage

Every planner and verifier fixture reports 2,840 input tokens (one reports 2,494), for prompts between 438 and 1,652 characters. Every reviewer fixture reports 3. These are not per-request usage figures, so `Cost: ~$0.0843` is not "what the recorded calls would cost live", and the fixtures did not come from the `PROVIDER=record` path the README describes.

### 1.4 A failed run exits 0

- `runStatus` can only be `success` or `partial`. The CLI's `failed` exit branch is unreachable.
- A new five-line diff in replay mode prints `Status: partial`, "No findings survived verification", one coverage gap, exit 0. Nothing was reviewed, and the text reads as if the diff were clean.

### 1.5 "Same issue" has four definitions

| Reader | Rule |
|---|---|
| `dedupeWithinConcern` | same concern, overlapping lines |
| `countVotes` | any concern, overlapping lines |
| `groupSameIssue` (report) | overlapping lines and matching title |
| `matchFindings` (eval) | same file, same concern, lines within 3 |

Executed disagreements:

- One injection reported by security and by correctness: kept as two findings, counted as two votes, scored by the eval as one true positive and one false positive.
- Two unrelated medium findings on the same line keep each other alive (`votes>=2`).
- The same medium finding alone, upheld by the verifier at 0.90, is dropped.

### 1.6 A finding does not carry its hunk

The reviewer knows which hunk it reviewed. The finding does not record it, so the verifier looks the hunk up again from the line number, with two fallbacks (range match, then the file's first hunk). The verifier's trace record hard-codes `hunkIndex: 0`. Executed on a two-hunk diff: a finding raised on hunk 1 that cites line 900 was verified against hunk 0, upheld, kept, and the run ended `success` with no coverage gap. The verifier's trace record said `hunkIndex: 0`.

### 1.7 The pipeline is two fan-outs

Every reviewer and verifier node is created with `parents: []`. The scheduler's dependency and `blocked` handling is unit-tested but never used by a real run, and no node ever ends `partial` or `blocked`. The README's first sentence says "typed DAG".

### 1.8 Mutation probes

38 hand-picked one-line mutants were applied one at a time. A kill needs a green baseline and a runner exit of 1. This is a probe of chosen lines, not a mutation score.

25 killed, 13 survived:

| Survivor | What it means |
|---|---|
| `verifier-fail-not-flagged` | a failed verifier's finding can lose its `unverified` flag |
| `render-unverified-flag-hidden` | the report can hide the "unverified" marker |
| `cli-exit-always-zero`, `cli-empty-diff-exit-zero` | the CLI has no tests |
| `eval-sweep-ignores-threshold` | the sweep can ignore its threshold |
| `matcher-ignores-file` | the matcher can match a defect in another file |
| `verifier-trace-hunkindex` | see 1.6 |
| `hunk-lookup-no-first-hunk-fallback`, `hunk-lookup-no-range-fallback` | see 1.6 |
| `render-group-ignores-overlap` | report grouping can ignore location |
| `keep-threshold-lt-to-lte` | boundary of the confidence threshold |
| `planner-reviews-binary` | binary files can reach the planner |
| `pricing-unknown-model-nonzero` | an unknown model can be priced |

### 1.9 Smaller items

- The `router` role and its tier are never used.
- `effort` in the trace record is always `null`.
- CI installs `bun-version: latest`, and runs neither the eval nor the demo review.

## 2. Decisions

| # | Decision | Rejected alternative | Why |
|---|---|---|---|
| 1 | The README is corrected first, as its own change | Fix the code first, the README last | The false sentences are public today; correcting them needs no code |
| 2 | A replay miss is a fatal error that ends the run | Keep it a node failure and assert on status in tests | A miss means the fixtures do not describe this code. No partial result is meaningful |
| 3 | A dead planner gives `failed` and exit 1 | Keep `partial` | Nothing was reviewed; a caller in CI must be able to tell |
| 4 | The reason a finding was dropped is stored on the finding | Derive it again in the renderer | One place decides; the report and the eval read the same field |
| 5 | The finding carries `hunkIndex`, attached by code | Keep the line-based lookup and test its fallbacks | The reviewer already knows the hunk. The lookup and both fallbacks are deleted |
| 6 | A finding citing lines outside its hunk is dropped and listed as a coverage gap | Verify it against a guessed hunk | When the location cannot be established, refuse |
| 7 | One `sameIssue` predicate in the domain, used by votes, the report and the eval | Leave four rules | See 1.5 |
| 8 | `sameIssue` = same file, overlapping lines, matching normalised title | Location only | Location alone lets unrelated findings corroborate each other. Title text is model output, so this is the best available without a schema change; see open decision B |
| 9 | "DAG" is reworded to what runs: two capped fan-out phases | Build one real graph | Verifier nodes only exist after reviewers return, so a failed reviewer has no children to block. A real graph would change nothing a user can observe |
| 10 | Mutation probes become a committed script with a table | Add a mutation-testing framework | 38 rows and one loop cover the lines that back README claims |
| 11 | README numbers are checked by a test against a committed baseline | Keep them by hand | They have drifted twice |
| 12 | Unused `router` tier and always-null `effort` field are deleted | Wire them up | Nothing needs them |

## 3. Data and state changes

| Type | Change | Model-facing? |
|---|---|---|
| `RawFinding` | add `hunkIndex: number` (int, min 0) | No |
| `KeepDecision` | add `droppedBy: DropReason \| null` | No |
| `VerifiedFinding` | add `droppedBy: DropReason \| null` | No |
| `DropReason` | new enum: `"refuted" \| "low-confidence" \| "keep-rule"` | No |
| `TraceRecord` | remove `effort` | No |
| `Role` | remove `"router"` | No (unused tier) |
| `FatalProviderError` | new class in `src/domain/ports/llm-provider.ts` | No |

Run status after this plan:

| State | Reached when | Exit code |
|---|---|---|
| `success` | every node succeeded | 0 |
| `partial` | planner succeeded and at least one reviewer or verifier failed, or a finding was dropped for an invalid location | 0 |
| `failed` | the planner failed | 1 |
| (no report) | `FatalProviderError`, for example a replay miss | 2 |

## 4. Interfaces

```ts
// src/domain/ports/llm-provider.ts
export class FatalProviderError extends Error {}

// src/domain/agents/decide-keep.ts
export type DropReason = "refuted" | "low-confidence" | "keep-rule";
export interface KeepDecision { keep: boolean; keptBy: string[]; droppedBy: DropReason | null }

// src/domain/agents/same-issue.ts  (new; the only file that calls overlaps())
export function overlaps(a: Range, b: Range): boolean;            // moved from aggregate.ts
export function sameConcernOverlap(a: RawFinding, b: RawFinding): boolean;
export function sameIssue(a: RawFinding, b: RawFinding): boolean; // file + overlap + normalised title

// src/domain/agents/reviewer.ts
export function review(task, hunk, provider, opts?): Promise<{ findings: RawFinding[]; rejected: Array<{ lineStart: number; lineEnd: number; title: string }> }>;

// src/eval/matcher.ts
export interface MatchResult<F> { matched; missed; falsePositives: F[]; duplicates: F[] }

// src/eval/run-eval.ts
export interface EvalResult {
  withoutVerifier: AggregateScore;   // every deduped finding
  verifierOnly: AggregateScore;      // drop refuted and low-confidence only
  withVerifier: AggregateScore;      // full keep rule
  sensitivity: Array<{ threshold: number; score: AggregateScore }>;
  perCase: Array<{ name: string; kept: number; total: number; runStatus: string }>;
}
```

## 5. Failure modes

| Component | Success | Partial | Failed | Blocked |
|---|---|---|---|---|
| Planner | tasks returned | n/a | run `failed`, exit 1, report says nothing was reviewed | n/a |
| Reviewer | findings returned | a finding with an invalid location is dropped and listed | listed as a coverage gap, run `partial` | n/a |
| Verifier | verdict returned | n/a | finding kept, flagged `unverified`, listed, run `partial` | n/a |
| Replay provider | fixture read | n/a | miss or corrupt fixture: `FatalProviderError`, exit 2, message names the hash and how to run live | n/a |
| Eval | scoreboard equals baseline | n/a | any case not `success`, or numbers differ from baseline: test fails | n/a |
| Scheduler | all nodes terminal | n/a | cycle or missing parent throws | unit-tested, not reachable from the pipeline (decision 9) |

Retries, timeouts and idempotency are unchanged by this plan: schema-validation retries stay at 2, transport retries stay with the SDK (4), a refusal is not retried, and replay mode makes no network call. No timeout is added (out of scope).

## 6. Tasks

Each task: write the test, run it and see it fail, implement, run `bun test && bun run typecheck && bun run mutate`, commit.

### Task 1: Correct the README (docs only)

**Files:** `README.md`

- Replace the eval paragraph with what 1.2 measured: the verifier upheld all 10 recorded findings; the one dropped finding was dropped by the keep rule; the sweep is below every recorded confidence. Keep the scoreboard block as is.
- Replace "Cost is what the recorded calls would cost live" with: token counts in these fixtures are not per-request API usage, so the cost line shows the cost model working, not a real cost.
- In Provenance, remove "through the same content-hash path the replay reader uses". Keep models and date.
- First sentence and item 6: replace "typed DAG" with "a set of review tasks", and say the pipeline runs as two capped fan-out phases on a scheduler that also supports dependencies.
- Item 2: remove `partial` and `blocked` from the list of states a node ends in.
- Quickstart: `bun test # full suite, no API key needed` (no count).

**Check:** `grep -c "refuted the injection flag\|typed DAG\|would cost live\|114 tests" README.md` prints `0`.

### Task 2: Commit the mutation table

**Files:** create `scripts/mutate.ts`; modify `package.json` (`"mutate": "bun scripts/mutate.ts"`)

- A table of `{ id, file, find, replace }` rows: the 38 mutants from 1.8.
- For each row: assert `find` occurs exactly once (otherwise exit 2 naming the row), write the mutant, run `bun test`, restore the file.
- Refuse to start if the unmutated suite is not green (exit 2).
- `KNOWN_SURVIVORS`: the 13 ids from 1.8. Exit 0 iff the set of survivors equals `KNOWN_SURVIVORS` exactly. A survivor not on the list, or a listed id that is now killed, exits 1 and names it.
- Restore files in a `finally`, and check `git diff --quiet` at the end.

**Check:** `bun run mutate` exits 0. Remove one id from `KNOWN_SURVIVORS`: exits 1 naming it. Put it back.

### Task 3: A replay miss ends the run

**Files:** `src/domain/ports/llm-provider.ts`, `src/adapters/llm/replay-provider.ts`, `src/domain/orchestrator.ts` (the three `catch` blocks), `src/cli/review.ts`, `src/cli/eval.ts`; tests in `tests/integration/orchestrator.test.ts`, `tests/eval/dataset.test.ts`, new `tests/cli/review.test.ts`

- `ReplayProvider` throws `FatalProviderError` on a missing fixture and on a fixture that no longer parses.
- `runReview` rethrows a `FatalProviderError` from any phase. The scheduler swallows a throw from `exec`, so each `catch` stores the first fatal error and `runReview` throws it once the phase's `runScheduler` call returns.
- `review` CLI: on `FatalProviderError` print one message to stderr and return 2. The message says replay mode only knows the committed examples and gives the `PROVIDER=live` line.
- `eval` CLI: same, return 2.

Tests:

- `runReview rejects when the provider throws FatalProviderError in the reviewer phase` (a scripted provider that fails on `role === "reviewer"` with the fatal class). A plain `Error` at the same point still gives `partial`.
- `runEval rejects on an empty fixtures directory`, message matches `/replay miss/`.
- `review main() returns 2 and prints no report when FIXTURES_DIR is empty`.

**Check:** change one character of `PLANNER_SYSTEM`; `bun test` exits 1 and the failure names a replay miss. Restore.

### Task 4: A run that reviewed nothing is `failed`

**Files:** `src/domain/agents/aggregate.ts:104`, `src/domain/orchestrator.ts:288`, `src/render/report-markdown.ts`, `src/cli/review.ts:54`; tests in `tests/domain/aggregate.test.ts`, `tests/integration/orchestrator.test.ts`, `tests/render/render.test.ts`, `tests/cli/review.test.ts`

- `runStatus` is `failed` when a failed node has `type === "planner"`, else `partial` when any node failed, else `success`.
- The aggregator's trace record takes its status from the run: `failed` when the run is `failed` (today anything that is not `partial` is traced as `success`). Test: `a run whose planner failed traces the aggregator as failed`.
- For a `failed` run the report prints "Nothing was reviewed: the planner failed." in place of "No findings survived verification."
- CLI tests cover: no argument returns 2, an empty or binary-only diff returns 1, a `failed` run returns 1, the demo diff returns 0.

**Check:** `cli-exit-always-zero` and `cli-empty-diff-exit-zero` leave `KNOWN_SURVIVORS`.

### Task 5: Say what dropped a finding

**Files:** `src/domain/agents/decide-keep.ts`, `src/domain/schemas/verdict.ts`, `src/domain/agents/aggregate.ts`, `src/render/report-markdown.ts`, `src/eval/run-eval.ts`, `src/render/eval-table.ts`; tests in `tests/domain/decide-keep.test.ts`, `tests/render/render.test.ts`, `tests/eval/run-eval.test.ts`

- `decideKeep` returns `droppedBy`: `"refuted"`, `"low-confidence"` (upheld below the threshold) or `"keep-rule"` (upheld, confident, one vote, not high severity). `null` when kept.
- The report has three sections, one per reason: "Refuted by the verifier" (`refuted`), "Upheld below the confidence threshold" (`low-confidence`) and "Upheld, below the keep rule" (`keep-rule`). A section with no findings is not printed.
- The eval gains the `verifierOnly` row and the scoreboard prints three rows. The impact line names both steps.
- The sweep becomes `0.6, 0.75, 0.85, 0.95`, which brackets the recorded confidences.

Tests:

- One `decideKeep` case per drop reason, plus `confidence === threshold is kept`.
- `each dropped finding is listed under the heading for its own reason and no other`.
- `the sweep uses its threshold`: a scripted provider whose verifier answers `upheld` at 0.65; the finding is kept at a 0.6 threshold and dropped at 0.7.

**Check:** `eval-sweep-ignores-threshold` and `keep-threshold-lt-to-lte` leave `KNOWN_SURVIVORS`. `bun run eval` prints three rows; with the current fixtures the first two are equal.

### Task 6: A finding carries its hunk

**Files:** `src/domain/schemas/finding.ts`, `src/domain/agents/reviewer.ts`, `src/domain/agents/aggregate.ts` (`dedupeWithinConcern` keeps the survivor's `hunkIndex`), `src/domain/orchestrator.ts`, `src/domain/diff/hunk-lookup.ts`; tests in `tests/domain/agents.test.ts`, `tests/integration/orchestrator.test.ts`

- `review()` sets `hunkIndex: task.hunkIndex` on every finding.
- `review()` returns `{ findings, rejected }`. A finding is rejected when no line of the hunk has a `newLineNo` inside `[lineStart, lineEnd]`. The orchestrator adds one `failedNodes` entry per rejected finding (`type: "reviewer"`, reason names the cited lines), so the run is `partial`.
- The verifier phase uses `hunkByIndex(diff, finding.file, finding.hunkIndex)`. Its trace `target` uses `finding.hunkIndex`.
- Delete `hunkContainingNewLine`.

Tests:

- On a two-hunk diff with a finding in hunk 1: the verifier prompt contains hunk 1's header and not hunk 0's; the verifier trace record has `target.hunkIndex === 1`.
- A reviewer finding citing line 900 produces no verifier call, one coverage gap, status `partial`.

**Check:** the three hunk mutants leave `KNOWN_SURVIVORS` (two rows are deleted from the table with the code they mutate; `verifier-trace-hunkindex` is now killed). `bun run eval` still replays all five cases.

### Task 7: One definition of "same issue"

**Files:** create `src/domain/agents/same-issue.ts`; modify `src/domain/agents/aggregate.ts`, `src/render/report-markdown.ts`, `src/eval/matcher.ts`, `src/eval/scorer.ts`, `src/render/eval-table.ts`; tests in new `tests/domain/same-issue.test.ts`, `tests/domain/aggregate.test.ts`, `tests/eval/matcher-scorer.test.ts`, `tests/architecture/boundary.test.ts`

- Move `overlaps` and the title normalisation into `same-issue.ts`. `dedupeWithinConcern` uses `sameConcernOverlap`. `countVotes` counts distinct concerns among findings where `sameIssue` holds. `groupSameIssue` uses `sameIssue`.
- `matchFindings`: after the one-to-one match, an unmatched finding that is `sameIssue` with a matched finding goes to `duplicates`, not `falsePositives`. `scoreCase` counts precision over `findings - duplicates`. The scoreboard gains a `dup` column.
- Architecture test: no file under `src/` other than `same-issue.ts` contains `overlaps(` or `normTitle(`.

Tests:

- The three scenarios from 1.5, each asserting the new result: the cross-lens injection is 2 votes, shown once, scored TP 1, FP 0, dup 1; two unrelated medium findings on one line get 1 vote each and are dropped by the keep rule; the single upheld medium finding is still dropped, with `droppedBy: "keep-rule"`.
- `a defect in another file is not matched`.

**Check:** `render-group-ignores-overlap` and `matcher-ignores-file` leave `KNOWN_SURVIVORS`. The scoreboard's TP, FP and missed counts for the five cases are unchanged (no case has a cross-lens duplicate of a true positive).

### Task 8: Pin the remaining named behaviours

**Files:** tests only: `tests/integration/orchestrator.test.ts`, `tests/render/render.test.ts`, `tests/domain/agents.test.ts`, new `tests/domain/pricing.test.ts`

- `a failed verifier keeps its finding with verdict.unverified === true`, and the rendered report contains "unverified" for it.
- `a binary file produces no planner hunk`.
- `usdFor returns 0 for an unknown model`.

**Check:** `KNOWN_SURVIVORS` is empty and `bun run mutate` exits 0.

### Task 9: Delete what nothing uses

**Files:** `src/domain/ports/llm-provider.ts`, `src/adapters/llm/tier-config.ts`, `src/domain/agents/pricing.ts`, `src/domain/schemas/trace.ts`, `src/domain/orchestrator.ts`, `README.md` (Model tiering paragraph)

- Remove the `router` role, its tier and its price row. Remove `effort` from `TraceRecord`.

**Check:** `grep -rn "router\|effort: null" src` prints nothing. `bun run eval` still replays all five cases.

### Task 10: Pin the published numbers, then CI

**Files:** create `eval/baseline.json`, `tests/eval/baseline.test.ts`, `tests/docs/readme.test.ts`; modify `src/cli/eval.ts` (`--write-baseline`), `README.md`, `.github/workflows/ci.yml`

- `bun run eval --write-baseline` writes the `EvalResult` to `eval/baseline.json`.
- `baseline.test.ts`: the replayed result deep-equals the baseline, and every case has `runStatus === "success"`. A missing baseline file is an error, not a pass.
- `baseline.test.ts`: every file in `fixtures/llm` is read at least once by the eval and the demo review (no orphan fixtures).
- `readme.test.ts`: each scoreboard row in the README equals the row rendered from the baseline; the README demo block contains the status line, cost line and findings heading that replaying `examples/demo.diff` renders.
- Rewrite the README eval section from the three-row scoreboard and the new sweep.
- CI: pin `bun-version: 1.4.0`; add steps `bun run eval`, `bun run review examples/demo.diff`, `bun run mutate`.

Each of these two tests is itself checked before it gates: it passes on the true output, fails on a changed number, fails when every case fails (the 0-findings scoreboard), and errors when its evidence file is missing.

**Check:** change `43%` to `44%` in the README: `bun test` exits 1. Restore. Edit one verdict in a fixture from `upheld` to `refuted`: `bun test` exits 1. Restore.

## 7. Acceptance scenarios

The reader here is an engineer who clones the repo and has five minutes.

| # | Kind | Pass iff | Must not happen | Run |
|---|---|---|---|---|
| A1 | new | After a one-character prompt change, `bun test` exits 1 and names a replay miss | A green suite | Task 3 check |
| A2 | new | `bun run review` on a diff with no fixtures exits 2 with one message that says how to run live | "No findings survived verification" | `tests/cli/review.test.ts` |
| A3 | new | A run whose planner failed prints `failed`, says nothing was reviewed, exits 1 | Exit 0 | `tests/cli/review.test.ts` |
| A4 | new | A finding upheld by the verifier and dropped by the keep rule is listed under "Upheld, below the keep rule" | Listed as refuted | `tests/render/render.test.ts` |
| A5 | new | On a two-hunk diff the verifier is given the hunk the reviewer saw | A fallback to another hunk | `tests/integration/orchestrator.test.ts` |
| A6 | new | The same issue from two lenses is 2 votes, shown once, scored once | Unrelated co-located findings corroborating each other | `tests/domain/same-issue.test.ts` |
| A7 | regression | On a fresh clone with no key and no network: `bun install --frozen-lockfile && bun test && bun run typecheck && bun run eval && bun run review examples/demo.diff` all exit 0 | Any network call | CI |
| A8 | regression | The demo report still shows 2 issues from 3 kept findings | A changed finding set | `tests/docs/readme.test.ts` |
| A9 | regression | Every number in the README equals the computed number | Hand-edited numbers | `tests/docs/readme.test.ts` |
| A10 | regression | `bun run mutate` exits 0 with an empty survivor list | A mutant that does not apply counted as killed | `bun run mutate` |

Also valid for A7: any Bun 1.4.x patch release.

## 8. Break-it charters

Run after all ten tasks are merged, on a scratch clone, 45 minutes each. A report counts only with steps that replay and with before and after output. "Expected" must point at a row in section 7 or a sentence in the README.

Calibration first: run charter 3 against `bc7b9a3`. It must find 1.1 (the stale prompt that stays green). If it does not, fix the charter before trusting it on the new tree.

1. **Five-minute reader.** Follow only the README on a clean Linux container and on Windows. Run the quickstart, then review a diff of your own. See only the README and the terminal. Return every point where you hesitated or misread, and any break.
2. **Hostile diffs.** CRLF, renames, binary, deletion-only, mode-only, zero context, `\ No newline at end of file`, paths with spaces and quotes, a combined diff, an empty file, a 5,000-line hunk.
3. **Fixture integrity.** Edit, delete, truncate and duplicate fixtures; change a prompt, a schema, a tier, `maxTokens`. Every one must end non-zero and say why.
4. **Claims audit.** For every README sentence that states a behaviour or a number, find the test that fails when it is false. List the sentences with none.
5. **Provider failures.** With a scripted provider: refusal, invalid JSON three times, a truncated response, a throw at each role and in combinations. The report must always say what was not reviewed.

## 9. Out of scope

- Re-recording fixtures, new dataset cases, new model ids or prices (open decisions A and B).
- A real dependency graph in the pipeline (decision 9).
- Timeouts, cost caps, a second provider, whole-file context.
- Prompt changes of any kind, including hardening against instructions embedded in a diff (open decision C).

## 10. Assumptions

- All committed diffs (the demo and the five eval cases) have one hunk per file, and every recorded finding cites a line inside its hunk (checked: 10 of 10), so Task 6 changes no verifier prompt and rejects no recorded finding. The Task 6 check confirms it.
- Bun 1.4.0 is the version to pin. It is the version this plan was measured on.
- Nobody depends on the JSON shape of `ReviewReport` or `TraceRecord` outside this repo.

## 11. Open decisions

These need an API key and a little spend, so they are not tasks here.

| | Decision | What it buys | Default until decided |
|---|---|---|---|
| A | Re-record all fixtures through `PROVIDER=record` on current models | Real token usage, so the cost line becomes true. Fixtures that come from the record path the README documents, which the current ones do not (1.3) | The README states what the token numbers are (Task 1) |
| B | Grow the dataset: cases the verifier should refute, repeated samples per case, and a `category` enum in the reviewer schema as the identity of an issue | A measurement of the verifier, which today has none (0 refutations in 10 verdicts). Replaces title matching in `sameIssue` | The README says the verifier's effect is unmeasured on this data |
| C | An eval case with instructions embedded in the diff | Evidence on the main security seam of a tool that feeds untrusted code to a model | Listed under Limitations |

A and B go together: any prompt or schema change orphans the fixtures, so do both in one recording pass.

## 12. Consistency check

- Every type in section 3 is produced by a task: `hunkIndex` (6), `droppedBy` and `DropReason` (5), `effort` and `router` removal (9), `FatalProviderError` (3).
- Every failure row in section 5 has a test: planner (4), reviewer and invalid location (6), verifier (8), replay (3), eval (10).
- Every survivor in 1.8 leaves the list in a named task: 4 (two), 5 (two), 6 (three), 7 (two), 8 (four).
- No task depends on a later one. Task 10 comes last because Tasks 5 and 7 change the scoreboard it pins.
- Nothing in scope needs an item from section 9 or 11.

## 13. Resume state

| Task | State |
|---|---|
| 1 to 10 | not started |

Next step: Task 1 on a branch from `main`.
