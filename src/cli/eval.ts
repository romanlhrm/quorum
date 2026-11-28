import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeProvider, resolveMode } from "../adapters/llm/make-provider.ts";
import { systemClock } from "../adapters/system-clock.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_FIXTURES_DIR, DEFAULT_KEEP } from "../config.ts";
import { parseDiff } from "../domain/diff/parse-diff.ts";
import type { Clock } from "../domain/ports/clock.ts";
import { FatalProviderError, type LLMProvider } from "../domain/ports/llm-provider.ts";
import { TruthManifest } from "../domain/schemas/eval.ts";
import { runEval, type EvalCase, type EvalResult } from "../eval/run-eval.ts";
import { renderEvalTable } from "../render/eval-table.ts";
import { CONTROL, oneLine } from "../render/report-markdown.ts";
import { errorLabel, internalError } from "./internal-error.ts";

const DATASET_DIR = "eval/dataset";
const BASELINE_PATH = "eval/baseline.json";
export const MATCH_TOLERANCE = 3; // a finding matches within ±3 lines; concern must match
const REPLAY_HINT =
  "Replay mode only knows the committed fixtures. To run the eval live: PROVIDER=live ANTHROPIC_API_KEY=<key> bun run eval";

export function loadCases(dir: string): EvalCase[] {
  const files = readdirSync(dir);
  const names = files
    .filter((f) => f.endsWith(".diff"))
    .map((f) => f.slice(0, -".diff".length))
    .sort();
  // A truth file with no diff, or no case at all, would score as a clean run and could become the baseline.
  const orphan = files.find((f) => f.endsWith(".truth.json") && !names.includes(f.slice(0, -".truth.json".length)));
  if (orphan !== undefined) throw new Error(`${orphan} has no matching .diff file`);
  if (names.length === 0) throw new Error("it holds no case (no .diff file)");
  return names.map((name) => ({
    name,
    diff: parseDiff(readFileSync(join(dir, `${name}.diff`), "utf8")),
    truth: TruthManifest.parse(JSON.parse(readFileSync(join(dir, `${name}.truth.json`), "utf8"))),
  }));
}

/** The baseline's JSON with each character of the report's control class as a \u escape, line by line so the layout's newlines stay: `cat` or `git diff` of the file prints none raw, and it parses to the same value. */
function baselineJson(result: EvalResult): string {
  return JSON.stringify(result, null, 2).split("\n").map((l) => l.replace(CONTROL, (run) => [...run].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""))).join("\n");
}

function counterClock(): Clock {
  let t = 0;
  return { now: () => (t += 1) };
}

async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: { provider?: LLMProvider },
): Promise<number> {
  const unknown = argv.find((a) => a !== "--write-baseline");
  if (unknown !== undefined) {
    process.stderr.write(`usage: eval [--write-baseline]   (unknown argument: ${oneLine(unknown)})\n`);
    return 2;
  }
  let mode: ReturnType<typeof resolveMode>;
  try {
    mode = resolveMode(env);
  } catch (e) {
    process.stderr.write(`${oneLine(e instanceof Error ? e.message : String(e))}\n`);
    return 2;
  }
  const datasetDir = env["DATASET_DIR"] ?? DATASET_DIR;
  let cases: EvalCase[];
  try {
    cases = loadCases(datasetDir);
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim();
    process.stderr.write(`${oneLine(`cannot read the eval dataset in ${datasetDir}: ${why}`)}\n`);
    return 2;
  }
  const provider = deps.provider ?? makeProvider({ mode, fixturesDir: env["FIXTURES_DIR"] ?? DEFAULT_FIXTURES_DIR });
  const clock = mode === "replay" ? counterClock() : systemClock;

  let result: EvalResult;
  try {
    result = await runEval(
      cases,
      { provider, cfg: DEFAULT_KEEP, concurrency: DEFAULT_CONCURRENCY, clock },
      MATCH_TOLERANCE,
    );
  } catch (e) {
    if (e instanceof FatalProviderError) {
      process.stderr.write(`${oneLine(e.message)}\n${REPLAY_HINT}\n`);
      return 3;
    }
    throw e;
  }

  // A case that did not run clean must neither pass nor become the baseline: the paid recording pass would publish a degraded run.
  const unclean = result.perCase.filter((c) => c.runStatus !== "success");
  const writeBaseline = argv.includes("--write-baseline");
  // The table goes out first: a baseline that cannot be written costs the write, never the table.
  process.stdout.write(renderEvalTable(result));
  if (writeBaseline && unclean.length === 0) {
    const path = env["BASELINE_PATH"] ?? BASELINE_PATH;
    try {
      writeFileSync(path, `${baselineJson(result)}\n`);
    } catch (e) {
      process.stderr.write(`cannot write the baseline to ${oneLine(path)} (${errorLabel(e)})\n`);
      return 2;
    }
    process.stderr.write(`baseline written to ${oneLine(path)}\n`);
  }
  process.stderr.write(`\n${cases.length} case(s) · provider=${mode}\n`);
  if (unclean.length > 0) {
    const named = unclean.map((c) => `${c.name} (${c.runStatus})`).join(", ");
    process.stderr.write(`not every case ran clean: ${oneLine(named)}${writeBaseline ? "; baseline not written" : ""}\n`);
    return 1;
  }
  return 0;
}

/** Exit codes: 0 every case success, 1 a case not success, 2 usage, 3 fixtures do not match this code, 4 internal error. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: { provider?: LLMProvider } = {},
): Promise<number> {
  try {
    return await run(argv, env, deps);
  } catch (e) {
    return internalError(e);
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), process.env));
}
