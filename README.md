# quorum

A multi-agent code-review engine. A planner splits a diff into a set of review tasks, specialist reviewers run in parallel, and a separate verifier tries to refute every finding before it reaches the report. It runs offline and deterministically with no API key, so `git clone && bun install && bun test` works.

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
5. **Traces every node.** Each node writes a JSONL record with latency, status and parents. A node that calls a model and gets an answer also records the model and its token counts; the record of a node that fails holds neither.
6. **Builds the review tasks from the diff.** The planner chooses and scopes concerns per hunk, so the number of nodes depends on the diff. Every reviewer and verifier node goes to the scheduler with no dependencies (the parents in its trace record name the node whose output it was built from), so the pipeline runs as two capped fan-out phases (reviewers, then verifiers) on a scheduler that also supports dependencies.

## Quickstart (offline, no key)

Needs Bun 1.4.0 or newer.

```bash
bun install
bun test                       # full suite, no API key needed
bun run typecheck              # strict tsc

bun run review examples/demo.diff   # replays the committed example; your own diff needs PROVIDER=live and a key
bun run eval                        # scored eval over the dataset (offline)
```

`bun run review` prints a Markdown report to stdout, a readable execution trace to stderr, and writes a JSONL trace to `runs/<runId>.jsonl`. The report is printed before the trace file is written. If the trace file cannot be written, one warning line goes to stderr and the exit code does not change.

In the Markdown report, a backslash is printed before these characters outside code spans: every `<`, `[` and `&`, a `*` in a kept finding's title, a `*` or `_` in a failure reason, a gap reason or a model name, each backtick of a run that closes no code span, a backslash at the end of a field or followed only by whitespace, and, at the start of a rationale or of a finding's file path once leading spaces are dropped, a `#`, `>`, `+`, `-`, `*`, `_` or `~`, or the `.` or `)` after a number of one to nine digits. So a path such as `src/[id]/page.tsx` reads `src/\[id]/page.tsx` in the raw output.

### Exit codes

- `bun run review` exits 0 when the run is `success` or `partial`. It exits 1 when the run is `failed`: the planner failed, or there was something to review (a planned task, a refused plan item, or a section listed under Coverage gaps) and no reviewer returned a result.
- It also exits 1, with no report and one line on stderr, when the diff holds no hunk, no binary section, no section whose lines end in a lone carriage return, and no line outside every hunk that is listed under Coverage gaps (see Limitations): for example an empty file, or a diff whose sections only rename files or change modes. When no hunk is shown, every gap lies outside every section, and the file starts with a UTF-16 byte order mark or holds a NUL byte in every line listed outside every hunk, it exits 1 the same way, and the line says the file is not UTF-8 text and to save it as UTF-8.
- A hunk counts only when its `@@` header comes after a line that starts with `diff --git`, so plain `diff -u` output holds none: it is listed under Coverage gaps, the run is `failed`, and it exits 1.
- A planner that selects nothing on a diff with no coverage gap is a `success` and exits 0.
- It exits 2 on a usage error (no file or more than one argument, an unreadable file, an unknown `PROVIDER`), 3 when a fixture does not match this code (a replay miss), and 4 on an unexpected internal error (one line on stderr, no stack trace).

`bun run eval` exits 0 when every case is `success`. It exits 1 when a case is not: the table is still printed, and `--write-baseline` writes nothing. It exits 2 on a usage error (an unknown argument, an unknown `PROVIDER`, an unreadable dataset, a dataset with no case, a `.truth.json` file with no `.diff` file of the same name or the reverse, a baseline path that cannot be written), and 3 and 4 as above.

`bun run` adds lines of its own to stderr: the command it starts and, after some exit codes, a line such as `error: script "review" exited with code 1`. The line counts given here are the tool's own; `bun run --silent review <file>` leaves Bun's lines out.

### Example: `bun run review examples/demo.diff`

The demo diff adds a SQL-injection-prone query and a possible null dereference. This is the real output from the committed fixtures (recorded from live models, see Provenance). Long lines are cut with ` ...`. `bun test` compares the block with the program's output line for line: the same number of lines, and a line may end early only with a trailing ` ...`. Heading, status and `_Kept by` lines are exact.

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

The planner chose security and correctness for this hunk. Both reviewers flagged the injection, which gives it two votes; the report shows it once. The trace holds one planner, two reviewers, three verifiers and one aggregator. The aggregator makes no model call, so its record has no model or token count. The cost line prices the token counts stored in the fixtures. Every reviewer fixture stores 3 input tokens, so it is not a real cost. In replay the report's latency is read from a counter clock, so it counts clock ticks, not time.

The `_Kept by` line names what kept a finding. A finding the verifier refuted is dropped, and so is one it upheld with a confidence below 0.6. One it upheld at 0.6 or more (`verifier`) is kept only with a second signal: two or more votes (`votes>=2`), or a severity of critical or high (`high-severity`). A finding's votes are the number of distinct concerns whose findings overlap its lines in the same file, counting its own (Limitations has the rest of that rule). A finding the verifier failed on is kept and marked unverified (`unverified-fallback`). Here the injection has both signals and the null dereference has only its severity.

## Architecture: ports and adapters

The domain depends only on ports (`LLMProvider`, `Clock`). The Anthropic SDK lives in an adapter, and the domain does no filesystem IO: adapters and the two CLI entry points do. An architecture test scans the text of the `.ts` files under `src/domain` and fails on a plainly written import of anything but `zod` or another domain file, on a plainly written `import()` or `require()` call, and on the name `Bun`. It is a text scan made to catch a slip: an import written to get past it (for example with a comment inside the statement, or a path that holds a space) is not caught.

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
- A fixture ends the run too (exit 3) when its stored request does not hash to its file name, or when its shape is wrong at any level (an extra key, negative or fractional usage, a negative latency).
- A dependency bump that re-serialises schemas (Zod, for example) changes the hash and invalidates fixtures. Re-record after such bumps.

Full run-level reproducibility holds in replay mode. With a live model, output will differ between runs.

## The eval

`bun run eval` runs each dataset case through the pipeline once; the threshold sweep then re-applies the pure keep decision to the same verdicts. This is its output on the recorded fixtures. The same result is committed as `eval/baseline.json`; `bun test` replays the eval and fails if the result differs from that file, and fails if the block below differs from what the program prints.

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

The verifier upheld every recorded finding and refuted none, so its row is the same as the first row. The one finding the keep rule dropped is a low-severity "Redundant intermediate variable" note on the constant-table case, with one vote. The verifier upheld it. So the whole change in precision comes from the keep rule, and this dataset does not measure what the verifier's refutations do.

On these seven findings, the sweep re-applies the keep rule at four thresholds: each stricter threshold raises precision, and the last one costs recall. This shows nothing general about the verifier's confidence.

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

Then copy the eval output into the README between the `eval:start` and `eval:end` markers, copy the demo output into the demo block (cut long lines with ` ...`), and run `bun test`. The tests fail until both blocks match what the program prints. `tests/docs/readme.test.ts` also states some facts about the recording literally: the recording date, the input token count stored in each reviewer fixture, the finding and verdict counts, that the verifier's row equals the first, the recall of each row and the shape of the sweep, the dropped finding, and the demo's reviewer concerns and node counts. A re-record can change them, so update those tests and the README sentences they match in the same commit. The model ids are not written in that test: it reads them from the tier config. The demo pin test in `tests/integration/orchestrator.test.ts` fails if the new recording changes any kept finding's file, lines, concern, title, vote count or kept-by reasons, or drops a finding; it does not read the rationale, the suggested fix or the verifier's answer. Then re-read the prose around both blocks: `tests/docs/readme.test.ts` checks the facts it states about the committed data, but it does not read the wording.

## Model tiering

Tiering is config. The planner and verifier run on the strongest model because their output is hardest to check. The parallel, bounded reviewers run on a mid-tier model. Pinned IDs as of June 2026: `claude-opus-4-8`, `claude-sonnet-4-6`. Pricing is approximate and feeds only the report's cost line.

## Limitations

- Reviewers see each hunk plus its context lines, not the whole file or repo. Generate the diff with more context (`git diff -U20`) for a wider window. Whole-file and cross-file retrieval are out of scope.
- One diff in, one report out. One provider (Anthropic). JSONL persistence only.
- A finding's lines are cut to the first and last new line of the hunk it was raised on, and the dedupe, the votes, the verifier and the report all read the cut range. A finding that cites no new line of that hunk is rejected (so is every finding on a hunk with no new line, such as a deleted file's), listed under Coverage gaps as `finding rejected`, and makes the run `partial`. A finding's votes are the number of distinct concerns whose findings overlap its lines in the same file, counting its own. A finding the verifier refuted does not vote for another finding; one the verifier failed on does. Two different defects on the same lines can corroborate each other.
- A diff with two sections that carry hunks for one path (a type change, or `git log -p` output) has only the first of them reviewed, and only if it is not binary. Every section after the first that carries a hunk for the path, a binary section that carries a hunk, and a section with no path are each listed under Coverage gaps; only a section that is none of these is reviewed. So when the first section that carries a hunk for a path is binary, no section on that path is reviewed. The run is `partial`, or `failed` when nothing was reviewed.
- A hunk is not checked against the line counts in its header. One that ends short of those counts, or runs past them, is reviewed as parsed when it holds an added or removed line, and the run can be `success`. In a hand-edited hunk, lines that follow the counts behind a blank line are not reviewed: those that start with `+` or `-` are listed under Coverage gaps (the count can be too low, see below), and those that start with a space are dropped with no trace. Three committed diffs (the demo and two eval cases) have headers that disagree with their bodies, so refusing such hunks needs a re-record, and it is deferred until then.
- The parser reads the default-format output of `git diff`, `git show`, `git log -p`, `git stash show -p` and `git format-patch`. Of the options of `git diff` it reads `-U<n>`, `-W`, `-w`, `-b`, `-B`, `-C`, `-R`, `--stat` (with `-p`) and `--binary` (with `-R`, a binary section that is not a rename is listed with no path); `git diff <blob> <blob>` and `git diff --no-index` give default-format output, which it reads.
  - Inside a section, a line it cannot read before a hunk header, a line that is not a diff line, a hunk header or a `diff --git` line and comes while one of a hunk's counts is still open (a hunk header or a `diff --git` line there ends a short hunk with no gap), or a hunk with no added or removed line (git never prints one; a `--word-diff` hunk whose lines are all indented reads as one) makes the whole section a coverage gap.
  - Between sections (before the first, and after a section's last hunk), a non-blank line is read as text only when it is text git itself prints there in those formats: an indented line (a message, a diffstat), a commit, tag or mail header, the `---` and `-- ` separators, a version line, a one-line commit header, and the body git prints after `GIT binary patch`. Every other line there is listed, and so is a line that looks like a hunk header (another diff format, a combined diff from a merge, an indented or coloured diff, or one quoted with `>` or `|`) or holds a NUL character (UTF-16 text appended to a UTF-8 diff by a shell redirect), even an indented one: all of them are one gap, with their count and the first one's input line number, and the run is `partial`, or `failed` when nothing was reviewed.
  - The count can be too low: a removed line that git prints as `---` or `-- `, and, in a section whose first hunk header is not read, a line that starts with `--- ` or `+++ `, is read as a separator or a file path and is not counted.
  - Real git output can make such a gap: a `git format-patch` mail whose body holds a line that is not indented, `git log -p --format=%B` or `--format=%s` output, `--submodule=log` or `--submodule=diff` output (also the config `diff.submodule=log`, under which plain `git diff` prints it), `git show` of an annotated tag (its message is not indented), and other `--pretty` formats and options that add text at column 0 (`--numstat` is one). The outside gap itself takes no hunk out of the review, and a run that lists one is never `success`.
  - A message that quotes a `diff --git` line at column 0 starts a section there, and the quoted section is reviewed as if it were real. So a commit message or mail body line that starts with a hunk header (an indented `git log -p` message, a format-patch body) is listed too. When that line is at column 0 and follows another commit's last hunk, it is read as a hunk of that file: when message lines come before it, that whole section is listed and not reviewed; when it is the message's first line, the message lines after it are read as that hunk: reviewed when they read as diff lines, else that whole section is listed and not reviewed.
  - A byte order mark at the start is ignored.
  - Some changed lines still pass unseen. Lines that start with a space, `+` or `-` after a hunk's counts are used up are read into that hunk, so a `diff -u` section appended after a git section is reviewed as part of the previous file. The `-- ` line that ends a `git format-patch` mail is such a line when it comes directly after a hunk's last line: it is then read as one more removed line of that hunk, not as a separator. With git's default signature, the hunk goes to the models with one line that is not in the change, and no gap is listed. `git format-patch --no-signature` prints no such line. In a `--word-diff` hunk, a content line that begins with `+` or `-` (a list item) is read as a changed line. With `--output-indicator-new` or `--output-indicator-old` set to a space, git marks the added or removed lines with a space, so they are read as context: not reviewed as changes, and no gap is listed unless a hunk is left with no added or removed line (then its section is listed).
  - After a section's last hunk, once another line has ended it, a line that starts with `+` or `-` is listed like any other line git does not print there, so a diff quoted with `# ` or `: `, or made with `--line-prefix`, and appended after a git section is listed; a line that starts with a space is read as text.
  - A hunk header whose function text (what git copies after the closing `@@`) holds a lone carriage return is not read as one: that line is listed, so are the changed lines below it (the count can be too low, see above), and nothing of that hunk is reviewed; function text that holds U+2028 or U+2029 is read.
  - A section whose lines end in a lone carriage return is not read. When the lone-CR text starts with the section's `diff --git` line, all such sections are listed as one more gap, with the first one's input line number. Outside a hunk, lone-CR text that starts with anything else (a commit or mail header, as in `git log -p`, `git show` or format-patch output) is cut at each carriage return, and when a piece starts with `diff --git` or looks like a hunk header, that line is listed too.
  - A line inside a hunk body that starts with `\` (a `\ No newline at end of file` marker) is skipped, so when that line holds lone-CR text of a following section, that section is not reviewed and no gap is listed; this needs an LF diff with no final newline followed by lone-CR text, which git does not print.
  - A binary section (a line `Binary files ... and ... differ` or `GIT binary patch`, as git prints them) with no hunk is not reviewed and is listed as one gap, because `.gitattributes` `binary` or `-diff` makes a code file look like this; the run is `partial`, or `failed` when nothing else was reviewed.
- The path a file is reported under is taken from the diff text as git printed it and is best effort: it can differ from the file's real path, and a binary section can be listed with no path. For example, a path that git prints in quotes (a name with a non-ASCII character, by default) keeps its quotes and its prefix: `"b/caf\303\251.ts"`. When git prints no prefixes (`--no-prefix`, or the config `diff.noprefix`), a file under a top-level folder named `a` or `b` is reported under the path without that folder, and when another section comes out under that shorter path, each later one is listed as a repeat and not reviewed. `--no-prefix` is not a supported flag.
- The scoreboard's first row is not the reviewers' raw output. The dedupe that feeds it merges two findings of one concern on overlapping lines even when their titles differ. On the committed data the reviewers returned 10 findings and the dedupe left 7.
- The eval matches a finding to a planted defect only when the file and the concern agree and the lines are within the tolerance. A real defect reported only under another concern is scored as missed, plus one false positive. Matching is greedy: each planted defect in turn takes the first unused finding that matches it, in the order the findings are listed (each row lists the findings it counts with the kept ones first and then the dropped ones, each part most severe first; the full-pipeline row counts only the kept findings), not the pairing with the most matches. So with two defects of one concern within twice the tolerance of each other, a finding's severity label can change the recall.
- The report is Markdown. A renderer that links a bare address (the autolink extension of GitHub-flavoured Markdown) turns a bare `https://` URL or `www.` address in a finding's text into a link; plain CommonMark does not.
- The report shows findings as one issue when they share a location and their titles are equal once lower-cased, with each run of whitespace read as one space and leading and trailing whitespace ignored. Whitespace here is what JavaScript's `\s` matches, which includes the no-break space and the zero-width U+FEFF. Nothing else is ignored: titles that differ by a word, a dash, other punctuation or the encoding of an accent are two issues, and a title with no letter or digit in any script is the same issue as no other, an identical one included. A finding joins a group only when it is the same issue as every member already in it, so a chain of overlapping findings can print as more than one issue. A group's heading shows its first finding's lines, and its vote count and kept-by reasons are that finding's. The verifier confidence it shows is the highest among its members, whichever finding leads. `reported by N reviewers` counts the group's findings, so two findings of one concern print `reported by 2 reviewers`. A group with an unverified member is marked, with the count of unverified members when the group has several. The same defect under a reworded title is shown as two issues. Two different issues with the same title, on overlapping lines, are shown as one.
- The eval uses the same test only for a finding that matched no planted defect. Such a finding counts as a duplicate, not a false positive, when it is the same issue as a matched finding or as an earlier unmatched one. So two defects on the same lines, each matched by a same-titled finding, appear as one issue in the report and as two true positives in the eval. The report needs a finding to be the same issue as every member of its group, while the eval needs only one such matched or earlier finding, so on a chain of overlapping ranges the two disagree: in a clean case, three findings from three concerns with one title on lines 10-12, 12-14 and 14-16 show as 2 issues in the report and score 1 false positive and 2 duplicates.
- The duplicate test needs the lines to overlap, while matching a finding to a defect allows the tolerance. A same-titled finding that lies within the tolerance of a matched one but does not overlap it counts as a false positive.
- In the per-case table, `found` counts the reviewers' findings after the same-lens dedupe, duplicates included. It can be larger than the findings the scoreboard counts.
- A planner that selects nothing on a diff with no coverage gap is a `success` and exits 0, and the report says so. An instruction hidden in a diff could take that route, and no eval case covers it. On a diff with a coverage gap, a planner that selects nothing makes the run `failed`, and it exits 1. A planner can also leave out single hunks of several: on a diff with no coverage gap the run is a `success`, the status line shows the count of hunks and of planned tasks (`Hunks: 2 · Reviewed 1 of 1 planned tasks`; each concern is a task, so the counts can match while a hunk has none), and the report does not name a hunk that has no task. The same hidden-instruction risk applies.
- The verifier's effect is not measured by this dataset: it upheld every recorded finding.
- No web UI, no auto-fix, no AST or semantic analysis. Cost is estimated from token counts, not capped.

## Tech

TypeScript on [Bun](https://bun.sh) · [Zod](https://zod.dev) v4 (schemas + native JSON Schema) · `@anthropic-ai/sdk` (structured outputs). Strict `tsconfig` (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). Built test-first.

## License

MIT
