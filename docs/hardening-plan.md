# Hardening plan

**Status:** in progress on branch `hardening`: tasks 1 to 10, review A and fix rounds B1 to B12 have landed; the re-reviews of B11 and B12, a final clean sweep and a break-it stage remain before the merge decision. See section 13. Written against `main` at `bc7b9a3` (26 Nov 2026) and revised twice after an independent review.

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

- All 10 recorded verifier verdicts in `fixtures/llm` are `upheld` (confidence 0.72 to 0.97): 7 belong to the eval's five cases and 3 to the demo diff, which the eval does not run. The verifier refutes nothing in the committed data.
- The one finding dropped in the eval ("Redundant intermediate variable", low severity, one vote, const-table case) was upheld at 0.90. The keep rule dropped it, not the verifier.
- So the precision change from 43% to 50% comes from the keep rule. The README says the verifier "refuted the injection flag on the constant-table case" and that "the gain comes from the verifier's refutations". Neither holds for these fixtures.
- At the time of this measurement the report printed dropped findings under "Dropped by the verifier", whatever dropped them. Task 5 replaced that with one section per reason.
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

Every reviewer and verifier node is created with `parents: []`. The scheduler's dependency and `blocked` handling is unit-tested but never used by a real run, and no reviewer or verifier node ever ends `partial` or `blocked` (the aggregator's trace record mirrors the run status). The README's first sentence says "typed DAG".

### 1.8 Mutation probes

38 hand-picked one-line mutants were applied one at a time. A kill needs a green baseline and a non-zero runner exit or a timeout (changed later: a timeout is an error, see section 13). This is a probe of chosen lines, not a mutation score.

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
| 3 | A run that reviewed nothing is `failed` and exits 1 | Keep `partial` | A caller in CI must be able to tell. This covers a dead planner and a run where no reviewer succeeded. One carve-out: on a diff with no coverage gap, a planner that looked at the diff and selected nothing is `success` and exits 0, and the report says so |
| 4 | The reason a finding was dropped is stored on the finding | Derive it again in the renderer | One place decides; the report and the eval read the same field |
| 5 | The finding carries `hunkIndex`, attached by code | Keep the line-based lookup and test its fallbacks | The reviewer already knows the hunk. The lookup and both fallbacks are deleted |
| 6 | A location that cannot be established is refused and listed: a finding citing lines outside its hunk, and a plan item naming an unknown file or hunk | Verify against a guessed hunk; drop the plan item silently | When the location cannot be established, refuse, and say so |
| 7 | The location and identity rules live in one file, `same-issue.ts` | Leave them spread over four files | See 1.5 |
| 8 | Votes keep today's rule (distinct concerns at the same location). `sameIssue` (location plus matching title) is used for report grouping and for eval duplicates only | Gate votes on a matching title | Reviewed and reversed: two lenses rarely word the same bug alike, so title-gated votes would drop real findings, and this dataset cannot measure that loss. Title text is model output and is not an identity. The identity is a `category` field in the reviewer schema, which needs a recording pass (open decision B). Until then the vote rule is unchanged and its weakness is listed under Limitations |
| 9 | "DAG" is reworded to what runs: two capped fan-out phases | Build one real graph | Verifier nodes only exist after reviewers return, so a failed reviewer has no children to block. A real graph would change nothing a user can observe |
| 10 | Mutation probes are a committed script with a table | Add a mutation-testing framework | A table and one loop cover the lines that back README claims |
| 11 | The README's eval block is the program's output, checked by a test against a committed baseline | Keep numbers by hand | They have drifted twice |
| 12 | Unused `router` tier and always-null `effort` trace field are deleted | Wire them up | Nothing needs them |
| 13 | The CLIs take an optional provider: `main(argv, env, deps?)` | Test failure paths through `PROVIDER=live` | A CLI test must never reach the network or depend on the developer's key |
| 14 | `dedupeWithinConcern` keeps exactly today's rule | Move it to `sameIssue` | Its output (merged range, joined rationale) goes into the verifier prompt. Changing it changes request hashes and orphans fixtures |
| 15 | Exit codes: 0 reviewed; 1 nothing reviewed (failed run, or a diff that is empty, binary-only or has no hunks); 2 usage (no argument, a missing diff file, an unknown `PROVIDER`, in both CLIs for `PROVIDER`); 3 fixtures do not match this code. Carve-out: on a diff with no coverage gap, a planner that looked and selected nothing is `success` and 0, and the report says so | Reuse 2 for the fixture error | A caller can tell a stale fixture from a typo |

## 3. Data and state changes

| Type | Change | Model-facing? |
|---|---|---|
| `RawFinding` | add `hunkIndex: number` (int, min 0) | No |
| `DropReason` | new Zod enum in `schemas/verdict.ts`: `"refuted" \| "low-confidence" \| "keep-rule"` | No |
| `KeepDecision` | add `droppedBy: DropReason \| null` | No |
| `VerifiedFinding` | add `droppedBy: DropReason \| null` | No |
| `ReviewReport` | add `coverage: { plannedTasks: number; reviewedTasks: number }` | No |
| `TraceRecord` | remove `effort` | No |
| `Role` | remove `"router"` | No (unused tier) |
| `FatalProviderError` | new class in `src/domain/ports/llm-provider.ts` | No |

`Tier.effort` and `ResolvedRequest.effort` are part of the request hash and are not touched by any task.

Run status after this plan:

| State | Reached when | Exit code |
|---|---|---|
| `success` | every node succeeded and nothing was refused | 0 |
| `partial` | something was reviewed (at least one reviewer node whose `review()` call returned), and at least one reviewer or verifier failed, or a finding or plan item was refused for its location, or a hunk of the diff was refused (a diff gap) | 0 |
| `failed` | the planner failed, or there was at least one task, refused plan item or diff gap and no reviewer node's `review()` call returned | 1 |
| (no report) | `FatalProviderError`: a replay miss or an unreadable fixture | 3 |

On a diff with no coverage gap, a planner that returns no items is `success` with zero tasks; the report says the planner selected nothing for review. This is the one case where nothing was reviewed and the run is not `failed` (decisions 3 and 15). A diff with no reviewable hunks never reaches the planner and exits 1, and its message does not say the planner selected nothing: with no hunk at all the CLI prints "no reviewable hunk found in the input"; when every hunk was refused it prints a failed report that lists them. Through `runReview` and the eval such a diff is a `failed` run with no planner call.

## 4. Interfaces

```ts
// src/domain/ports/llm-provider.ts
export class FatalProviderError extends Error {}

// src/cli/review.ts and src/cli/eval.ts
export function main(argv: string[], env: Record<string, string | undefined>, deps?: { provider?: LLMProvider }): Promise<number>;

// src/domain/schemas/verdict.ts
export const DropReason = z.enum(["refuted", "low-confidence", "keep-rule"]);
export type DropReason = z.infer<typeof DropReason>;

// src/domain/agents/decide-keep.ts
export interface KeepDecision { keep: boolean; keptBy: string[]; droppedBy: DropReason | null }

// src/domain/agents/reviewer.ts
export function review(task, hunk, provider, opts?): Promise<{ findings: RawFinding[]; rejected: Array<{ lineStart: number; lineEnd: number; title: string }> }>;

// src/domain/agents/planner.ts
export function plan(diff, provider, opts?): Promise<{ tasks: ReviewTask[]; refused: Array<{ file: string; hunkIndex: number }> }>;

// src/domain/agents/same-issue.ts  (new; the only file that defines these)
export interface IssueLike { file: string; lineStart: number; lineEnd: number; title: string }
export function sameLocation(a: Range, b: Range): boolean;                 // today's overlaps()
export function sameConcernOverlap(a: RawFinding, b: RawFinding): boolean; // dedupe; rule unchanged
export function sameIssue(a: IssueLike, b: IssueLike): boolean;            // sameLocation + titles equal after lower-casing, collapsing whitespace and trimming, holding a letter or digit

// src/eval/matcher.ts
export interface FindingLike { file; concern; lineStart; lineEnd; title: string }
export interface MatchResult<F> { matched; missed; falsePositives: F[]; duplicates: F[] }

// src/eval/scorer.ts
export interface CaseScore { /* as today */ findings: number /* after duplicates are removed */; dup: number }
export interface AggregateScore { /* as today */; dup: number }  // dup summed over cases

// src/eval/run-eval.ts
export interface EvalResult {
  withoutVerifier: AggregateScore;   // every deduped finding
  verifierOnly: AggregateScore;      // drop refuted and low-confidence only
  withVerifier: AggregateScore;      // full keep rule
  verdicts: { upheld: number; refuted: number; unverified: number };
  sensitivity: Array<{ threshold: number; score: AggregateScore }>;
  perCase: Array<{ name: string; kept: number; total: number; runStatus: string }>;
}
```

## 5. Failure modes

| Component | Success | Partial | Failed | Blocked |
|---|---|---|---|---|
| Planner | tasks returned | a plan item naming an unknown file or hunk is refused and listed | run `failed`, exit 1, report says nothing was reviewed | n/a |
| Reviewer | findings returned | a finding with an invalid location is dropped and listed | listed as a coverage gap; if no reviewer succeeds the run is `failed` | n/a |
| Verifier | verdict returned | n/a | finding kept, flagged `unverified`, listed, run `partial` | n/a |
| Replay provider | fixture read | n/a | missing fixture, truncated file, a file that fails the strict `Fixture` schema (for example a response without `usage`), non-JSON `raw`, or `raw` that fails the schema: `FatalProviderError`, exit 3, message names the hash and how to run live | n/a |
| Eval | scoreboard equals baseline | n/a | any case not `success`, or numbers differ from baseline: test fails | n/a |
| Scheduler | all nodes terminal | n/a | cycle or missing parent throws | unit-tested, not reachable from the pipeline (decision 9) |

Retries, timeouts and idempotency are unchanged by this plan: schema-validation retries stay at 2, transport retries stay with the SDK (4), a refusal is not retried, and replay mode makes no network call. No timeout is added (out of scope). `FatalProviderError` is thrown only by the replay provider. After one is caught, every node still pending in that phase still starts (in replay that costs nothing, since no call leaves the machine), no later phase runs, and nothing is written.

## 6. Tasks

Each task: write the test, run it and see it fail, implement, run `bun test && bun run typecheck && bun run mutate`, commit. Each Check names the mutant row count the script must print.

### Task 1: Correct the README (docs only)

Done: `53988aa`, `e8cc070`.

**Files:** `README.md`

- Replace the eval paragraph with what 1.2 measured: the verifier upheld all 10 recorded findings; the one dropped finding was dropped by the keep rule; the sweep is below every recorded confidence. Keep the scoreboard block as is.
- Replace "Cost is what the recorded calls would cost live" with: token counts in these fixtures are not per-request API usage, so the cost line shows the cost model working, not a real cost.
- In Provenance, remove "through the same content-hash path the replay reader uses". Keep models and date.
- First sentence and item 6: replace "typed DAG" with "a set of review tasks", and say the pipeline runs as two capped fan-out phases on a scheduler that also supports dependencies.
- Item 2: remove `partial` and `blocked` from the list of states a node ends in.
- Quickstart: `bun test # full suite, no API key needed` (no count).

**Check:** `grep -c "refuted the injection flag\|typed DAG\|would cost live\|114 tests" README.md` prints `0`.

The scoreboard block still prints "Verifier impact ... (gain)" until Task 5 changes the program's output and Task 10 copies it into the README.

### Task 2: Commit the mutation table

Done: `d5bc4cf`, `6d18ab6`. The 38 rows live in `scripts/mutate.ts`.

**Files:** create `scripts/mutate.ts`; modify `package.json` (`"mutate": "bun scripts/mutate.ts"`), `tsconfig.json`

- A table of `{ id, file, find, replace }` rows.
- For each row: assert `find` occurs exactly once (otherwise exit 2 naming the row), write the mutant, run `bun test`, restore the file and read it back.
- Refuse to start if the unmutated suite is not green (exit 2). A kill is a test run that exits with a non-zero status or times out (changed later: a timeout is an error, see section 13); a runner that fails to start is exit 2.
- `KNOWN_SURVIVORS`: the 13 ids from 1.8. Exit 0 iff the set of survivors equals `KNOWN_SURVIVORS` exactly. A survivor not on the list, or a listed id that is now killed, exits 1 and names it.

**Check:** `bun run mutate` exits 0 and prints 38 mutants. Remove one id from `KNOWN_SURVIVORS`: exits 1 naming it. Add a killed id: exits 1 naming it. Break one row's `find`: exits 2 naming the row. Break one test: exits 2 before any mutant runs.

### Task 3: Fixtures that do not match end the run

**Files:** `src/domain/ports/llm-provider.ts`, `src/adapters/llm/replay-provider.ts`, `src/adapters/llm/fixture-store.ts`, `src/domain/orchestrator.ts` (the three `catch` blocks), `src/cli/review.ts`, `src/cli/eval.ts`, `scripts/mutate.ts`, `README.md` (one quickstart comment); tests in `tests/integration/orchestrator.test.ts`, `tests/adapters/replay-provider.test.ts`, `tests/eval/dataset.test.ts`, new `tests/cli/review.test.ts`

- `ReplayProvider.complete` throws `FatalProviderError` in five cases: no fixture file; a fixture file that is not valid JSON; a fixture file whose shape is wrong; a `response.raw` that is not valid JSON; a `raw` that fails the caller's schema. The message names the hash. `readFixture` validates the parsed file against a strict Zod `Fixture` schema (`request` object; `response.raw` string; `usage.inputTokens` and `usage.outputTokens` non-negative ints; `model`, `stopReason`, `recordedAt` strings; `latencyMs` number). Any read, parse or shape error is `FatalProviderError`. Without this, a fixture missing `usage` fails later, in the orchestrator's usage accounting, as an ordinary node failure and the run exits 0.
- `runReview` rethrows a `FatalProviderError` from any phase. The planner `catch` rethrows it directly. The scheduler swallows a throw from `exec`, so the reviewer and verifier `catch` blocks store the first fatal error and `runReview` throws it once that phase's `runScheduler` call returns. Any other error keeps today's handling.
- Both CLIs take `deps?: { provider?: LLMProvider }` and use `deps.provider` when given. `eval` `main` gains the `argv` parameter.
- `review` CLI: on `FatalProviderError` print one message to stderr and return 3, with no report on stdout. The message says replay mode only knows the committed examples and gives the `PROVIDER=live` line. `eval` CLI: same, return 3.
- README quickstart: the comment on the `bun run review` line says it replays the committed example, and that your own diff needs `PROVIDER=live` and a key.
- Add mutant row `replay-miss-not-fatal` (the missing-fixture throw becomes a plain `Error`). It must be killed.

Tests:

- `runReview rejects on FatalProviderError in the planner phase`, `... in the reviewer phase`, `... in the verifier phase`: a scripted provider that throws the fatal class for one role. A plain `Error` at the same three points still gives `failed`-or-`partial` handling as today (no rejection).
- `ReplayProvider throws FatalProviderError for a missing fixture, a truncated fixture file, a fixture whose response lacks usage, a non-JSON raw, and a raw that fails the schema` (five cases, each written to a temp directory).
- `runEval rejects on an empty fixtures directory`, message matches `/replay miss/`.
- `review main() returns 3 and writes nothing to stdout when FIXTURES_DIR is empty`.
- No CLI test sets `PROVIDER=live`.

**Check:** change one character of `PLANNER_SYSTEM`: `bun test` exits 1 and the failure names a replay miss. Restore. Repeat with one character of `VERIFIER_SYSTEM`: same result. Delete `response.usage` from one committed fixture: `bun test` exits 1 and the failure names the fixture hash. Restore. `bun run mutate` prints 39 mutants and exits 0. For `replay-miss-not-fatal`, show the named test red with the mutant applied (`bun test <file> -t "<name>"`), not only a non-zero exit.

### Task 4: A run that reviewed nothing is `failed`

**Files:** `src/domain/agents/planner.ts`, `src/domain/agents/aggregate.ts`, `src/domain/schemas/report.ts`, `src/domain/orchestrator.ts`, `src/render/report-markdown.ts`, `src/cli/review.ts`, `src/cli/eval.ts`, `scripts/mutate.ts`; tests in `tests/domain/agents.test.ts`, `tests/domain/aggregate.test.ts`, `tests/integration/orchestrator.test.ts`, `tests/render/render.test.ts`, `tests/cli/review.test.ts`, `tests/cli/eval.test.ts` (new if absent)

- `plan()` returns `{ tasks, refused }`. A plan item naming a file or hunk that is not in the diff goes to `refused`. The orchestrator adds one `failedNodes` entry per refused item (`type: "plan-item"`, reason names the file and hunk index). Before planning it also adds one entry per hunk the enumeration refuses (`type: "diff"`: no path, a later section on a path an earlier section claimed, or a binary section; reason names the section and hunk), and, when no hunk is left to show, one more entry saying the planner was not called; then it finishes without a planner call.
- `ReviewReport.coverage` = `{ plannedTasks, reviewedTasks }`. `reviewedTasks` counts reviewer nodes whose `review()` call returned (trace `success`); a "hunk not found" node does not count, and since every task names an enumerated hunk that branch is unreachable (a failed reviewer if it ever runs). A failed run's reason is the planner error, or "no reviewer succeeded (N of M failed)", or "every plan item was refused", or "nothing was reviewed (see Coverage gaps)". When no task was planned, the header shows the reason in place of "Reviewed N of M planned tasks".
- `runStatus`: `failed` when the planner call failed, or when `plannedTasks + refused items > 0` and `reviewedTasks === 0` (refused items are refused plan items and diff gaps). Else `partial` when `failedNodes` is not empty. Else `success`.
- The aggregator's trace record takes its status from the run (`failed`, `partial` or `success`).
- Report: a `failed` run prints "Nothing was reviewed." and the reason, in place of "No findings survived verification." A `success` run with zero tasks prints "The planner selected nothing for review." The header shows "Reviewed N of M planned tasks". The coverage-gap heading reads "Coverage gaps (N)", because refused plan items and rejected findings are listed there beside failed nodes.
- `review.ts`: a diff whose enumeration shows nothing and refuses nothing (a rename-only or binary-only diff, for example) is treated like an empty diff: return 1 with the existing message, which does not say the planner selected nothing, because such a diff never reaches the planner. A diff whose hunks were all refused goes on and prints a failed report that lists them (return 1). A `failed` run returns 1. A missing diff file returns 2, and so does an unknown `PROVIDER`, in `review.ts` and in `eval.ts`.
- Decisions 3 and 15 carry one carve-out: on a diff with no coverage gap, a planner that looked and selected nothing is `success` and 0, and the report says so.
- Add mutant row `runstatus-never-failed` (the `failed` branch of the status rule is removed). It must be killed.
- Retarget `runstatus-always-success` (the whole status expression becomes `"success"`) and `planner-keeps-unknown-hunks` (the refusal is removed; the updated `agents.test.ts:71` kills it).

Tests (CLI tests inject a scripted provider through `deps`):

- `a planner that throws a plain Error gives runStatus failed`, and `review main() returns 1` for it.
- `a run where every reviewer fails is failed`.
- `a plan item naming an unknown file is refused, listed as a coverage gap, and the run is failed when it was the only item` and `... partial when another item was reviewed`.
- `a run whose planner failed traces the aggregator as failed`.
- `a planner that returns no items gives success and the report says the planner selected nothing`.
- `review main()`: no argument returns 2; a missing diff file returns 2; an unknown `PROVIDER` returns 2 (and the same for `eval main()`); an empty diff returns 1; a binary-only diff returns 1; a rename-only diff returns 1 and its message does not say the planner selected nothing; the demo diff returns 0.
- Demo pin (lands here, before Task 7 can move votes): `replaying examples/demo.diff gives success, 3 kept findings in 2 groups, votes [2, 2, 1] and today's keptBy`, in `tests/integration/orchestrator.test.ts`.

**Check:** `cli-exit-always-zero` and `cli-empty-diff-exit-zero` are removed from `KNOWN_SURVIVORS` with their rows unchanged and killed. For each new or retargeted row, show the named test red with the mutant applied (`bun test <file> -t "<name>"`), not only a non-zero exit. `bun run mutate` prints 40 mutants and exits 0.

### Task 5: Say what dropped a finding

**Files:** `src/domain/agents/decide-keep.ts`, `src/domain/schemas/verdict.ts`, `src/domain/agents/aggregate.ts`, `src/render/report-markdown.ts`, `src/eval/run-eval.ts`, `src/render/eval-table.ts`, `scripts/mutate.ts`; tests in `tests/domain/decide-keep.test.ts`, `tests/render/render.test.ts`, `tests/eval/run-eval.test.ts`

- `decideKeep` returns `droppedBy`: `"refuted"`, `"low-confidence"` (upheld below the threshold) or `"keep-rule"` (upheld, confident, one vote, not high severity). `null` when kept.
- The report has three sections, one per reason: "Refuted by the verifier" (`refuted`), "Upheld below the confidence threshold" (`low-confidence`) and "Upheld, below the keep rule" (`keep-rule`). A section with no findings is not printed.
- The eval gains the `verifierOnly` row and the `verdicts` counts. The scoreboard prints three rows, then one line "Verifier verdicts: N upheld, N refuted, N unverified", then an impact line that names both steps (verifier, then keep rule) with their own before and after numbers.
- The sweep becomes `0.6, 0.75, 0.85, 0.95`, which brackets the recorded confidences. The existing sweep test is updated to these values.
- Retarget `keep-unverified-fallback-drop` and `keep-refuted-kept` at the new return literals.

Tests:

- One `decideKeep` case per drop reason, plus `confidence === threshold is kept`.
- `each dropped finding is listed under the heading for its own reason and no other`.
- `the sweep uses its threshold`: a scripted provider whose verifier answers `upheld` at 0.65 on a high-severity finding; the sweep row for 0.6 keeps it and the row for 0.75 drops it.
- `verdict counts match the provider's answers`.

**Check:** `eval-sweep-ignores-threshold` and `keep-threshold-lt-to-lte` are removed from `KNOWN_SURVIVORS` with their rows still applying and killed. `bun run eval` prints three rows and "Verifier verdicts: 7 upheld, 0 refuted, 0 unverified" (the eval makes 7 verifier calls; the other 3 recorded verdicts belong to the demo); the first two rows are equal. `bun run mutate` prints 40 mutants.

### Task 6: A finding carries its hunk

**Files:** `src/domain/schemas/finding.ts`, `src/domain/agents/reviewer.ts`, `src/domain/agents/aggregate.ts` (`dedupeWithinConcern` keeps the survivor's `hunkIndex`; its merge rule and the order of its input do not change), `src/domain/orchestrator.ts`, `src/domain/diff/hunk-lookup.ts`, `scripts/mutate.ts`; tests in `tests/domain/agents.test.ts`, `tests/integration/orchestrator.test.ts`

- `review()` sets `hunkIndex: task.hunkIndex` on every finding.
- `review()` returns `{ findings, rejected }`. A finding is rejected when no line of the hunk has a `newLineNo` inside `[lineStart, lineEnd]`. A range that only partly leaves the hunk is accepted. The orchestrator adds one `failedNodes` entry per rejected finding (`type: "finding"`, reason names the cited lines), so the run is `partial`. The reviewer's own trace record stays `success`.
- The verifier phase uses `hunkByIndex(diff, finding.file, finding.hunkIndex)`. Its trace `target` uses `finding.hunkIndex`.
- Delete `hunkContainingNewLine`, and delete the two mutant rows that target it (`hunk-lookup-no-first-hunk-fallback`, `hunk-lookup-no-range-fallback`). No other row is deleted in this plan.
- Retarget `verifier-trace-hunkindex` at `hunkIndex: node.finding.hunkIndex`.

Tests:

- On a two-hunk diff with a finding in hunk 1: the verifier prompt contains hunk 1's header and not hunk 0's; the verifier trace record has `target.hunkIndex === 1`.
- A reviewer finding citing line 900 produces no verifier call, one coverage gap, status `partial`.

**Check:** `verifier-trace-hunkindex` is removed from `KNOWN_SURVIVORS` with its row still applying and killed. `bun run mutate` prints 38 mutants. `bun run eval` replays all five cases with the same scoreboard as after Task 5.

### Task 7: One file for location and identity

**Files:** create `src/domain/agents/same-issue.ts`; modify `src/domain/agents/aggregate.ts`, `src/render/report-markdown.ts`, `src/eval/matcher.ts`, `src/eval/scorer.ts`, `src/eval/run-eval.ts`, `src/render/eval-table.ts`, `scripts/mutate.ts`; tests in new `tests/domain/same-issue.test.ts`, `tests/domain/aggregate.test.ts`, `tests/eval/matcher-scorer.test.ts`, `tests/architecture/boundary.test.ts`

- Move `overlaps` (renamed `sameLocation`) and the title normalisation into `same-issue.ts`, with `sameConcernOverlap` and `sameIssue` as in section 4. `sameIssue` needs titles that are equal after lower-casing, collapsing each run of whitespace to one space and trimming, and a title with no letter or digit is the same issue as no other finding.
- `dedupeWithinConcern` uses `sameConcernOverlap`. Its result for any input is identical to today's (decision 14).
- `countVotes` uses `sameLocation`. The vote count for any input is identical to today's (decision 8).
- `groupSameIssue` (report) uses `sameIssue`.
- `matchFindings`: `FindingLike` gains `title`. After the one-to-one match, a matched finding is never a duplicate. An unmatched finding goes to `duplicates` if it is `sameIssue` with any matched finding, or with an earlier unmatched finding. This holds in defect cases and in clean cases. `CaseScore.findings` is the count after duplicates are removed, so `aggregateScores` inherits it; `CaseScore.dup` is summed. The scoreboard gains a `dup` column.
- Architecture test: no file under `src/` other than `same-issue.ts` defines `function sameLocation`, `sameIssue`, `sameConcernOverlap` or `normTitle`, or contains `.toLowerCase().replace(`. The last pattern is what the title normalisation looks like today, so the check starts green only after the move.
- Mutant rows: `overlaps-strict`, `overlaps-ignore-file`, `dedupe-across-concerns` and `votes-ignore-overlap` keep their mutation and move to wherever their line now lives. `render-group-ignores-overlap` is retargeted at the location check inside `sameIssue`. Add `same-issue-ignores-title` (`sameIssue` returns true for any two titles). All six must be killed, and for each new or retargeted row the named test is shown red with the mutant applied (`bun test <file> -t "<name>"`), not only a non-zero exit.

Tests:

- `sameIssue`: same location and same title, true; same location and prefix title, false; same location and different titles, false; same title on non-overlapping lines, false; same title in another file, false.
- The cross-lens injection from 1.5, in both list orders (matched finding first, and second): 2 votes, shown once in the report, scored TP 1, FP 0, dup 1.
- Two defects on one line, each matched by a same-titled finding: TP 2, dup 0.
- A clean case where two lenses report the same false positive with the same title: FP 1, dup 1.
- `a defect in another file is not matched`.
- `dedupeWithinConcern` merges two same-concern overlapping findings with different titles (today's behaviour, pinned).

**Check:** `render-group-ignores-overlap` and `matcher-ignores-file` are removed from `KNOWN_SURVIVORS` and killed. `bun run mutate` prints 39 mutants. The scoreboard's TP, FP and missed counts for the five cases are unchanged, and `dup` is 0 for all five.

Known after this task, and listed in the README Limitations by Task 10: two unrelated findings from different lenses on the same line still count as two votes; a real defect reported only under another concern than the truth file's is scored as missed plus one false positive; the report shows two defects on one line with same-titled findings as one issue, and the eval scores two.

### Task 8: Pin the remaining named behaviours

**Files:** tests, and `KNOWN_SURVIVORS` in `scripts/mutate.ts`: `tests/integration/orchestrator.test.ts`, `tests/render/render.test.ts`, `tests/domain/agents.test.ts`, `tests/architecture/boundary.test.ts`, new `tests/domain/pricing.test.ts`

- `a failed verifier keeps its finding`: assert `report.findings.length === 1` first, then `verdict.unverified === true`.
- `the report marks an unverified finding`: assert the rendered text contains `unverified (verifier failed)`.
- `a file marked binary is never planned even when the diff carries a hunk for it`: build the diff from a `Binary files a/x and b/x differ` line followed by an `@@` hunk.
- `usdFor returns 0 for an unknown model`.
- Boundary test: the IO-builtin pattern also matches imports without the `node:` prefix (`"fs"`, `"path"`, `"os"`, `"crypto"`, `"http"`, `"https"`, `"net"`, `"child_process"`), and a new check fails on `Date.now(` or `new Date(` in `src/domain/**`. Each pattern is first asserted against one sample string it must match and one it must not.

**Check:** `KNOWN_SURVIVORS` is empty and `bun run mutate` prints 39 mutants and exits 0.

### Task 9: Delete what nothing uses

**Files:** `src/domain/ports/llm-provider.ts`, `src/adapters/llm/tier-config.ts`, `src/domain/agents/pricing.ts`, `src/domain/schemas/trace.ts`, `src/domain/orchestrator.ts`, `tests/adapters/trace-writer.test.ts`, `tests/render/render.test.ts`, `package.json` (`description`), `README.md` (Model tiering paragraph)

- Remove the `router` role, its tier and its price row. Remove `effort` from `TraceRecord` only; `Tier.effort` and `ResolvedRequest.effort` stay.
- `package.json` `description`: replace "typed DAG of review tasks" with "set of review tasks".

**Check:** `grep -rn "router" src` and `grep -rn "effort: null" src tests` print nothing. `grep -c "typed DAG" package.json` prints 0. `bun run eval` replays all five cases with an unchanged scoreboard.

### Task 10: Pin the published output, then CI

**Files:** create `eval/baseline.json`, `tests/eval/baseline.test.ts`, `tests/docs/readme.test.ts`; modify `src/cli/eval.ts` (`--write-baseline`), `README.md`, `package.json` (`engines`), `.github/workflows/ci.yml`

- `bun run eval --write-baseline` writes the `EvalResult` to `eval/baseline.json`.
- `baseline.test.ts`: the replayed result deep-equals the baseline, and every case has `runStatus === "success"`. A missing baseline file is an error, not a pass.
- `baseline.test.ts`: every file in `fixtures/llm` is read at least once by the eval and the demo review (no orphan fixtures).
- README eval section: the whole `renderEvalTable` output for the baseline (heading, scoreboard, verdict line, impact line, sweep and per-case table) sits between `<!-- eval:start -->` and `<!-- eval:end -->`, outside a code fence so the tables render. `readme.test.ts` asserts the marked region equals that output. The test normalises `\r\n`, trims trailing whitespace per line on both sides, and trims one blank line inside each marker. Prose around the region states no number that is not inside it.
- README demo block: `readme.test.ts` asserts that the block is non-empty and that its lines, with a trailing ` ...` removed, are prefixes of lines in the report rendered by replaying `examples/demo.diff`, in order. The `**Status:**`, `## Findings` and `_Kept by` lines must equal a rendered line exactly, with no ` ...`. Lines are not re-wrapped by hand. The demo's votes and groups are pinned in Task 4, not here.
- README prose pass: the eval paragraph's "10 recorded findings" becomes the eval's 7 (the demo's 3 are not in the eval), or the number is dropped; rewrite the sweep sentence (0.6, 0.75, 0.85 and 0.95 bracket the recorded confidences). Limitations gains the two items from Task 7, the planner carve-out from Task 4 (a planner that selects nothing is `success`, and an instruction hidden in a diff could take that route) and "the verifier's effect is not measured by this dataset"; the sentence on what the trace shows no longer says every node has a model and a token cost; "Cost is measured, not capped" becomes "Cost is estimated from token counts, not capped".
- README re-record steps: delete `fixtures/llm/*`, record the demo and the eval with `PROVIDER=record`, `bun run eval --write-baseline`, copy the rendered output into the two README blocks, `bun test`.
- `package.json` `engines.bun`: `>=1.4.0`.
- CI: pin `bun-version: 1.4.0`; add steps `bun run eval`, `bun run review examples/demo.diff`, `bun run mutate`.

Each of the two new tests is itself checked before it gates: it passes on the true output, fails on a changed number, fails when every case fails, and errors when its evidence file is missing.

**Check:** change `43%` to `44%` inside the README eval region: `bun test` exits 1. Restore. Edit one verdict in a fixture from `upheld` to `refuted`: `bun test` exits 1. Restore. Add an empty file to `fixtures/llm`: `bun test` exits 1. Remove it.

## 7. Acceptance scenarios

The reader here is an engineer who clones the repo and has five minutes.

| # | Kind | Pass iff | Must not happen | Run |
|---|---|---|---|---|
| A1 | new | After a one-character change to the planner or the verifier prompt, `bun test` exits 1 and names a replay miss | A green suite | Task 3 check |
| A2 | new | `bun run review` on a diff with no fixtures exits 3 with one message that says how to run live | "No findings survived verification"; a report on stdout | `tests/cli/review.test.ts` |
| A3 | new | A run that reviewed nothing (dead planner, every reviewer dead, or every plan item refused) prints `failed`, says nothing was reviewed, exits 1 | Exit 0; a network call in the test | `tests/cli/review.test.ts` |
| A4 | new | A finding upheld by the verifier and dropped by the keep rule is listed under "Upheld, below the keep rule" | Listed as refuted | `tests/render/render.test.ts` |
| A5 | new | On a two-hunk diff the verifier is given the hunk the reviewer saw | A fallback to another hunk | `tests/integration/orchestrator.test.ts` |
| A6 | new | The same issue from two lenses is shown once in the report and scored once in the eval (one true positive, one duplicate), in either list order; two defects on one line are scored as two true positives | A cross-lens duplicate counted as a false positive; a matched finding counted as a duplicate | `tests/domain/same-issue.test.ts`, `tests/eval/matcher-scorer.test.ts` |
| A7 | regression | On a fresh clone with no key and no network: `bun install --frozen-lockfile && bun test && bun run typecheck && bun run eval && bun run review examples/demo.diff` all exit 0 | Any network call | CI |
| A8 | regression | The demo report still shows 2 issues from 3 kept findings, each with the same votes as today | A changed finding set or vote count | the demo pin test in `tests/integration/orchestrator.test.ts` (Task 4), run by every later task |
| A9 | regression | The README's eval region equals the rendered baseline, and every line of the demo block is a prefix of a rendered line | Hand-edited output | `tests/docs/readme.test.ts` |
| A10 | regression | `bun run mutate` exits 0 with an empty survivor list and 39 rows | A row that does not apply counted as killed; a row deleted to pass | `bun run mutate` |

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
- A change to which findings the keep rule keeps (decision 8).

## 10. Assumptions

- All committed diffs (the demo and the five eval cases) have one hunk per file, and every recorded reviewer finding cites a line inside its hunk (checked: 13 of 13 raw findings), so Task 6 changes no verifier prompt and rejects no recorded finding. The Task 6 check confirms it.
- Bun 1.4.0 is the version to pin. It is the version this plan was measured on.
- Nobody depends on the JSON shape of `ReviewReport` or `TraceRecord` outside this repo.

## 11. Open decisions

These need an API key and a little spend. They are approved and get their own plan once this one is merged.

| | Decision | What it buys | Default until then |
|---|---|---|---|
| A | Re-record all fixtures through `PROVIDER=record` on current models | Real token usage, so the cost line becomes true. Fixtures that come from the record path the README documents, which the current ones do not (1.3) | The README states what the token numbers are (Task 1) |
| B | Grow the dataset: cases the verifier should refute, repeated samples per case, and a `category` enum in the reviewer schema as the identity of an issue | A measurement of the verifier, which today has none (0 refutations in 10 verdicts). An identity for votes, grouping and eval matching, replacing location and title text | The README says the verifier's effect is unmeasured on this data, and lists the vote rule's weakness |
| C | An eval case with instructions embedded in the diff | Evidence on the main security seam of a tool that feeds untrusted code to a model | Listed under Limitations, with the carve-out that, on a diff with no coverage gap, a planner which selects nothing is `success` and exits 0 |

A and B go together: any prompt or schema change orphans the fixtures, so do both in one recording pass.

## 12. Consistency check

- Every type in section 3 is produced by a task: `FatalProviderError` (3), `coverage` (4), `droppedBy` and `DropReason` (5), `hunkIndex` (6), `effort` and `router` removal (9).
- Every interface in section 4 is produced by a task: CLI `deps` (3), `plan()` result (4), `KeepDecision` and `EvalResult` (5), `review()` result (6), `same-issue.ts`, `FindingLike`, `MatchResult`, `CaseScore`, `AggregateScore` (7), the strict `Fixture` schema (3, fix round).
- Every failure row in section 5 has a test: planner and refused plan items (4), reviewer and invalid location (4, 6), verifier (8), replay (3), eval (10).
- Every survivor in 1.8 leaves the list in a named task: 4 (two), 5 (two), 6 (three, two by deleting the code), 7 (two), 8 (four).
- Mutant row count: 38 after Task 2, 39 after 3, 40 after 4, 38 after 6, 39 after 7 and to the end.
- No task depends on a later one. Task 10 comes last because Tasks 5 and 7 change the scoreboard it pins.
- Nothing in scope needs an item from section 9 or 11.

## 13. Resume state

Tasks 1 to 10 are done, review A has run, and fix rounds B1 to B12 have landed. The re-reviews of B1 to B10 and two clean sweeps have run; the re-reviews of B11 and B12 are still to come. A final clean sweep by a fresh reader and a break-it stage follow before the merge decision. `hardening` merges to `main` only as a whole, on the controller's decision.

| Part | State | Commits |
|---|---|---|
| Tasks 1 to 10 | done | `53988aa` to `2fae3cd` (task 3 also `5f56156`, task 7 also `da40056`) |
| Review A | two whole-branch reviews of `2fae3cd`: the pipeline, fixtures, run status and exit codes (A1), and the keep rule, votes, issue identity, eval, report text and README (A2). Every Critical and Important finding was replayed, confirmed and ruled | none |
| B1, the coverage seam | done: one enumeration of reviewable hunks, repeated paths and refused hunks listed as coverage gaps, a diff with nothing to review is `failed` | `f2c064d` to `9708593` |
| B2, replay, CLI and exit codes | done: a fixture must hash to its own file name, exit 4 and the trace warning, the eval exits 1 on a case that is not `success` | `47496de` to `001568f` |
| B3, votes, same issue, report text | done: a refuted finding does not vote, the same issue needs equal titles, ignoring only case and whitespace (B5), a group needs every member, untrusted text cannot open a block, a heading, a tag, a link or a fence, or print a control character, the program prints no em dash | `133766d` to `e62af8e` |
| B4, README, comments and pins | done: the README demo and eval blocks are compared with the program's output, README claims are corrected or pinned, the mutation script counts a kill only when a test fails | `f494c44` to `507ac2a` |
| B5, same issue and report text | done: the same-issue rule is equal titles with a letter or digit, ignoring only case and whitespace; escaping of failure reasons and model names, a finite recorded latency, an error label with no control character | `461860f` to `cb4774b` |
| B6, README truth and pins | done: README sentences about exit codes, filesystem IO, the eval metrics, the re-record steps and binary sections corrected against the code, the demo pin asserts each kept finding, the mutation script counts a timeout as an error and checks the repository top level, and a row pins the eval's match tolerance | `c10b2e6` to `254c8dd`, then this plan edit |
| B7, exit codes and small items | done: the README states the one `failed` rule, pinned by an exit-code table through the review CLI; the reason for a planner that selects nothing beside a coverage gap reads "nothing was reviewed (see Coverage gaps)"; `errorLabel` never throws; the bidirectional controls print as a space; the no-network pin scans every file under `src` | the commits after `f23e6a4` |
| B8, the coverage seam ruled on the model, and the hunk clamp | done: the parser records the input lines it could not place, so a section holding one is a coverage gap and hunk-header-shaped lines outside every hunk are one gap; a leading byte order mark is removed; a lone-CR section that starts with its `diff --git` line is one more gap; a binary section with no hunk is one gap; a file that is not UTF-8 text is named as such; a finding's range is cut to its hunk | the commits after `a4a24cc` |
| B9, small items from the final sweeps | done: a lone-CR line outside a section is cut at each carriage return and listed when a piece starts with `diff --git` or is shaped like a hunk header, and the gap's reason says "diff or hunk header"; the eval exits 2 on no case or an orphan `.truth.json`, and the review CLI exits 2 on any argument count but one; every stderr line that can carry file or error text goes through one `oneLine`; `&` is escaped in the report; pins for the group line, the trace parents, the list-marker bound, greedy defect matching, the replay mode never building the SDK client and the network pattern; the mutation script's start check covers the whole work tree, with one row per new rule and pin; README Limitations sentences and this plan's stale lines corrected | the commits after `8c926f6` |
| B10, the coverage seam ruled as a class | done: text git did not print as a hunk, a binary marker or free text is not read as one: a hunk with no added or removed line refuses its section, a line holding U+0000 outside every hunk joins the outside gap (the CLI keeps its not-UTF-8 line for a file that is UTF-16 as a whole), and the binary marker is only the line git prints; the two gap reasons and the no-hunk message reworded; real word-diff, whitespace-flag, UTF-16-appended, commit-message, chmod-plus-edit and `-B` outputs as fixtures and guards; one mutation row per new rule and pin; README Limitations sentences corrected | the commits after `31f24c9` |
| B11, small items from the re-review of B9 | done: the eval table prints each case name through the one `oneLine`; pins for the parents of a failed reviewer and verifier record, the reviewer count of a one-concern group, a lone-CR `---` line after an LF `diff --git` line, and the order of the eval rows; the README says the eval lists the kept findings first and then the dropped ones, and states the `\ No newline at end of file` observation; the README test file gets its final newline back; one mutation row per new rule and pin | the commits after `8f1829a` |
| B12, the strict reading outside hunks (the fallback named in round B10) | done: between sections a non-blank line is read as text only when it is text git prints there in its default formats, else it joins the one outside gap (a `--submodule=log` line is no longer dropped); the body of a `GIT binary patch` is read with it; the binary marker and the hunk header's function text read U+2028 and U+2029, and a lone CR there stays a gap; the not-UTF-8 line needs a UTF-16 byte order mark or a NUL in every listed outside line; the outside gap says its lines are not text git prints there by default; the README names what is read and the accepted costs (format-patch bodies, `--format=%B` and `%s`, `--submodule=log` and `diff`); pins and one mutation row per new rule | the commits after `d5fc5b2` |
| B13, small items from the re-review of B11, and three left open by B12 | done: the outside gap's reason says its lines were not read and names text shaped like a diff or hunk header; the README says each accepted-cost output gets one outside gap, which takes no hunk out of the review; rows for the binary patch body's gate, reset and `delta` line and for the I-N5 and I-N2 pins, with two pins for the body; a `|` or a backslash in a case name is escaped in its per-case row; the baseline file writes each control of the report's class as a `\u` escape; the verifier and sweep rows' finding order is pinned, and the README says each row lists the findings it counts kept first, then dropped, each part most severe first; the two raw lines of the bidirectional test are built by code | the commits after `8efac67` |
| B14, the README's parser text made true and the unpinned parts pinned (parts a, c and d with the code, part b with the docs) | done: a rejection that gives no text no longer drops a node, and a node ended failed with nothing on record is listed; the Apple version line is placed, a million unread lines no longer throw, the path rule read from the `diff --git` line was landed (`43bc3de`) and taken back (`1ff0b3c`), so the rule drops a leading `a/` or `b/` as before and the `--no-prefix` limit is pinned; the outside gap's reason was reworded (`83fe87c`, I-B12-6 and C13-I-1; round B15 then took the claim that its lines were not read out of it); the eval's case cell escapes ASCII punctuation (`518af37`, C13-I-2); the README's parser text says less and says it true (the count can be too low, the cost sentence is conditional with five examples, the options of `git diff` it reads each have a committed real output, a failed node's trace record holds no model and no token counts), each sentence pinned by a run on real git output; the adapter's request is compared with the resolved request field by field; one table-driven row per placed form outside every hunk, three real-git fixtures, 28 new mutation rows (273 to 301, all killed, none removed) | the commits after `0b2a548`, to `68489f6` |
| B15, the re-review of B14 (part a with the code, part b with the docs) | done: a model call that fails with a value that cannot be inspected is a `failed` run with exit 1 (one `isFatal` test, used at the five places that ask whether an error is fatal); one very long line outside a hunk parses in linear time (the binary marker as string tests, the version form with one digit after the dot, the same lines accepted); the outside gap's reason is `N line(s) outside every hunk, first at input line L: not reviewed`; the million-line loop tests fail by assertion; the seeded generator keeps its low bits and a seeded random set pins the binary marker (`a14a2e8`); the third comment on the outside gap says the parser placed that text in no hunk (`aab531d`); 14 mutation rows (301 to 315). Part b: the README says a binary section that is not a rename is listed with no path under `-R`, that `--stat` is read with `-p`, that a finding on a hunk with no new line is rejected, and that each concern is a task so the planned count can match while a hunk has none, and drops the `a/` or `b/` prefix from every unquoted path (`00857d6`); each sentence run on real git output and pinned, with seven new fixtures; the adapter's request is compared with the resolved request once per role with its real schema and whitespace at the edges of the texts; 5 mutation rows (320 in all, all killed). Part c: a fatal error whose message cannot be read exits 3 with the replay hint (`cf0e51a`, three mutation rows, 323 in all); the comments on the unplaced lines say what the code does (`6457eb0`). Part d: the README's path bullet gave a rule and cases as examples (`0c911c8`; its rule sentence was found false in round B16, see the B16 row), pinned by one test of the rule over every committed git diff and two new real-git fixtures, a binary whose name holds a space and a binary under `diff.mnemonicPrefix` (`227a7fa`); no change under `src`. Closing commits: this row (`ea687f8`) and a mutation row whose lost space was restored (`2e98e11`) | the commits after `68489f6` |
| B16, the close-out of B15 (docs and tests only, no change under `src`) | done: the path bullet's fallback applies, as named in advance: the bullet now says the path is taken from the diff text as git printed it and is best effort, keeps one quoted-path example and the `--no-prefix` limit, and drops the rule sentence that was false for a file whose name starts with a space (`d7592b6`); README line 22 says the nodes go to the scheduler with no dependencies and that the parents in the trace record name the node whose output each was built from (`260dc60`); README says the `-- ` line that ends a `git format-patch` mail is read as one more removed line of the hunk it follows, pinned on two committed fixtures (`be9b735`); the domain boundary test is a text scan of the `.ts` files under `src/domain`: it fails on a plainly written import of anything but `zod` or another domain file, on a plainly written `import()` or `require()` call, and on the name `Bun`, with 15 must-catch and 8 must-pass samples (`28fba91`; its subject there says every import form, which was too much, and stays as written); part b: the README says the guard is a text scan made to catch a slip and that an import written to get past it (a comment inside the statement, a path that holds a space) is not caught, and the test pins three such samples as not caught (`675da36`); the word `then` goes from the path bullet and from its quote (`5fcd791`); this row (the commit that holds it) | the commits after `2e98e11` |

Deferred, with an owner and a slot. The owner is the controller. The slot is the recording plan for decisions A, B and C (section 11), written when this branch merges; each item is a named task there.

- A hunk whose body ends short of, or runs past, its header counts is reviewed as parsed and the run can be `success`. The first task of the recording plan corrects the three committed headers (the demo and two eval cases), re-records, switches the refusal on, adds its mutation row and rules on the format-patch trailer. The same task designs a second refusal for lines that follow a hunk whose counts are used up behind a blank line, and for a cut-short hunk followed by blank separator lines. `tests/integration/coverage.test.ts` pins today's result for both.
- A node that made no model call traces as `replay` under a live provider, the status rule keys on string tags, and a trace does not say why a run failed. Slot: the trace provenance task.
- A fixture recorded with `stopReason` `refusal` or `max_tokens` is served as a normal answer. Slot: the recorder task; the recorder must refuse to write one.
- A group's vote count and kept-by reasons are those of its first finding. Slot: the `category` identity task, where grouping is redesigned (decision B).
- An empty pooled aggregate prints 100%, 100% and 0%. Slot: the dataset task.

Not changed on this branch, and listed in the final report: dead code that predates it, and a few small items from review A.

This plan was reviewed twice by an independent reader. The first review's findings are folded in above: the CLI provider seam (decision 13), the wider `failed` rule and refused plan items (decisions 3 and 6), the reversal of title-gated votes (decision 8), the fixed row accounting for the mutation table, and the README region check (decision 11). The second review's findings are folded in too: the eval verdict count (7), the order-independent duplicate rule, the demo pin test, the strict fixture schema, the exit-code carve-out, and the row retargets.

Next step: the re-review of B10, then a final clean sweep by a fresh reader and the break-it stage; the controller's merge decision comes after them, then the recording plan.
