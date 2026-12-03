import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { readFileSync } from "node:fs";
import { ReplayProvider } from "../../src/adapters/llm/replay-provider.ts";
import { DEFAULT_CONCURRENCY, DEFAULT_KEEP } from "../../src/config.ts";
import { runReview } from "../../src/domain/orchestrator.ts";
import { renderReportMarkdown, groupSameIssue } from "../../src/render/report-markdown.ts";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";
import type { Clock } from "../../src/domain/ports/clock.ts";
import { FatalProviderError, type LLMProvider, type LlmRequest, type LlmResult } from "../../src/domain/ports/llm-provider.ts";

const diff = parseDiff(
  [
    "diff --git a/app.ts b/app.ts",
    "--- a/app.ts",
    "+++ b/app.ts",
    "@@ -1,2 +1,2 @@",
    " const a = 1;",
    "-const b = 1;",
    "+const b = 2;",
  ].join("\n"),
);

function counterClock(): Clock {
  let t = 0;
  return { now: () => (t += 1000) };
}

/** A provider that answers by role and can be told to throw for matching requests. */
function scripted(
  opts: { failOn?: (req: LlmRequest) => boolean; error?: (msg: string) => Error; planItems?: unknown[]; reviewerLine?: number; onRequest?: (req: LlmRequest) => void } = {},
): LLMProvider {
  return {
    async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
      opts.onRequest?.(req);
      if (opts.failOn?.(req)) throw (opts.error ?? ((m) => new Error(m)))(`scripted failure for ${req.role}`);
      let parsed: unknown;
      if (req.role === "planner") {
        parsed = { items: opts.planItems ?? [{ file: "app.ts", hunkIndex: 0, concerns: ["correctness", "security"], reason: "x" }] };
      } else if (req.role === "reviewer") {
        parsed = { findings: [{ lineStart: opts.reviewerLine ?? 2, lineEnd: opts.reviewerLine ?? 2, severity: "high", title: "Issue", rationale: "r", suggestedFix: null, confidence: 0.9 }] };
      } else {
        parsed = { outcome: "upheld", confidence: 0.9, reasoning: "real" };
      }
      return {
        parsed: schema.parse(parsed),
        raw: JSON.stringify(parsed),
        usage: { inputTokens: 100, outputTokens: 20 },
        latencyMs: 5,
        model: req.role === "reviewer" ? "claude-sonnet-4-6" : "claude-opus-4-8",
        stopReason: "end_turn",
        attempts: 1,
        providerMode: "replay",
      };
    },
  };
}

const deps = () => ({
  provider: scripted(),
  cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
  concurrency: 4,
  runId: "run-test",
  clock: counterClock(),
});

describe("runReview — happy path", () => {
  test("produces a success report with the corroborated findings kept", async () => {
    const { report } = await runReview(diff, deps());
    expect(report.runStatus).toBe("success");
    expect(report.findings).toHaveLength(2); // correctness + security, each at line 2
    expect(report.findings.every((f) => f.lineStart === 2)).toBe(true);
    expect(new Set(report.findings.map((f) => f.concern))).toEqual(new Set(["correctness", "security"]));
    expect(report.failedNodes).toEqual([]);
  });

  test("emits a trace record per executed node (planner + 2 reviewers + 2 verifiers)", async () => {
    const { trace } = await runReview(diff, deps());
    const byType = trace.reduce<Record<string, number>>((m, r) => ({ ...m, [r.type]: (m[r.type] ?? 0) + 1 }), {});
    expect(byType["planner"]).toBe(1);
    expect(byType["reviewer"]).toBe(2);
    expect(byType["verifier"]).toBe(2);
    expect(trace.every((r) => r.runId === "run-test")).toBe(true);
  });

  test("reports cost from token usage", async () => {
    const { report } = await runReview(diff, deps());
    expect(report.cost.inputTokens).toBeGreaterThan(0);
    expect(report.cost.outputTokens).toBeGreaterThan(0);
    expect(report.cost.usd).toBeGreaterThan(0);
  });
});

describe("runReview — partial failure", () => {
  test("a failing reviewer yields Run=Partial with a report still produced", async () => {
    const provider = scripted({ failOn: (req) => req.role === "reviewer" && req.system.includes("security") });
    const { report, trace } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("partial");
    expect(report.failedNodes.some((n) => n.type === "reviewer" && n.concern === "security")).toBe(true);
    const failedReviewer = trace.find((r) => r.type === "reviewer" && r.status === "failed");
    expect(failedReviewer?.parentNodeIds, "a failed reviewer's record names the planner as its parent (C9-M-1)").toEqual(["planner"]);
    // the correctness finding survives on high severity (votes drop to 1)
    expect(report.findings.some((f) => f.concern === "correctness")).toBe(true);
  });

  test("a failed verifier keeps its finding", async () => {
    const planItems = [{ file: "app.ts", hunkIndex: 0, concerns: ["security"], reason: "x" }];
    const provider = scripted({ planItems, failOn: (req) => req.role === "verifier" });
    const { report, trace } = await runReview(diff, { ...deps(), provider });
    expect(report.findings.length).toBe(1);
    const failedVerifier = trace.find((r) => r.type === "verifier" && r.status === "failed");
    expect(failedVerifier?.parentNodeIds, "a failed verifier's record names the reviewer that raised its finding (C9-M-1)").toEqual(["t:app.ts#0:security"]);
    expect(report.findings[0]!.verdict.unverified).toBe(true);
    expect(report.findings[0]!.keptBy).toContain("unverified-fallback");
    expect(report.runStatus).toBe("partial");
  });
});

describe("runReview: a run that reviewed nothing is failed", () => {
  test("a planner that throws a plain Error gives runStatus failed, not a crash", async () => {
    const provider = scripted({ failOn: (req) => req.role === "planner" });
    const { report } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("failed");
    expect(report.findings).toEqual([]);
    expect(report.failedNodes.some((n) => n.type === "planner")).toBe(true);
    expect(report.coverage).toEqual({ plannedTasks: 0, reviewedTasks: 0 });
  });

  test("a run whose planner failed traces the aggregator as failed", async () => {
    const provider = scripted({ failOn: (req) => req.role === "planner" });
    const { trace } = await runReview(diff, { ...deps(), provider });
    expect(trace.find((r) => r.type === "aggregator")?.status).toBe("failed");
  });

  test("a run where every reviewer fails is failed, and the aggregator trace says so", async () => {
    const provider = scripted({ failOn: (req) => req.role === "reviewer" });
    const { report, trace } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("failed");
    expect(report.coverage).toEqual({ plannedTasks: 2, reviewedTasks: 0 });
    expect(report.failedNodes.filter((n) => n.type === "reviewer")).toHaveLength(2);
    expect(trace.find((r) => r.type === "aggregator")?.status).toBe("failed");
  });

  test("a plan item naming an unknown file is refused, listed as a coverage gap, and the run is failed when it was the only item", async () => {
    const provider = scripted({ planItems: [{ file: "ghost.ts", hunkIndex: 3, concerns: ["security"], reason: "x" }] });
    const { report, trace } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("failed");
    expect(report.coverage).toEqual({ plannedTasks: 0, reviewedTasks: 0 });
    const gaps = report.failedNodes.filter((n) => n.type === "plan-item");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.file).toBe("ghost.ts");
    expect(gaps[0]!.reason).toBe("plan item refused: no hunk 3 in ghost.ts");
    expect(trace.filter((r) => r.type === "reviewer")).toHaveLength(0);
  });

  test("a plan item naming an unknown hunk of a known file is refused, listed as a coverage gap, and the run is partial when another item was reviewed", async () => {
    const provider = scripted({
      planItems: [
        { file: "app.ts", hunkIndex: 0, concerns: ["correctness", "security"], reason: "x" },
        { file: "app.ts", hunkIndex: 7, concerns: ["security"], reason: "x" },
      ],
    });
    const { report } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("partial");
    expect(report.coverage).toEqual({ plannedTasks: 2, reviewedTasks: 2 });
    expect(report.failedNodes.filter((n) => n.type === "plan-item")).toHaveLength(1);
    expect(report.findings.length).toBeGreaterThan(0);
  });

  test("a hunkless section no longer shadows a later section on the same path: its hunk is reviewed", async () => {
    // Two file sections share one path: the first has no hunks, the second has one. The planner
    // lists the second's hunk as (app.ts, 0), and the reviewer gets that hunk from the same enumeration.
    const shadowed = parseDiff(
      [
        "diff --git a/app.ts b/app.ts",
        "old mode 100644",
        "new mode 100755",
        "diff --git a/app.ts b/app.ts",
        "--- a/app.ts",
        "+++ b/app.ts",
        "@@ -1,2 +1,2 @@",
        " const a = 1;",
        "-const b = 1;",
        "+const b = 2;",
      ].join("\n"),
    );
    const seen: string[] = [];
    const provider = scripted({ planItems: [{ file: "app.ts", hunkIndex: 0, concerns: ["security"], reason: "x" }], onRequest: (r) => r.role === "reviewer" && seen.push(r.user) });
    const { report, trace } = await runReview(shadowed, { ...deps(), provider });
    expect(report.coverage).toEqual({ plannedTasks: 1, reviewedTasks: 1 });
    expect(report.runStatus).toBe("success");
    expect(report.failedNodes).toEqual([]);
    expect(seen[0]).toContain("const b = 2;");
    expect(trace.find((r) => r.type === "reviewer")?.status).toBe("success");
  });

  test("a verifier failure alone leaves the run partial, because the reviewers did return", async () => {
    const provider = scripted({ failOn: (req) => req.role === "verifier" });
    const { report } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("partial");
    expect(report.coverage).toEqual({ plannedTasks: 2, reviewedTasks: 2 });
  });

  test("a planner that returns no items gives success and the report says the planner selected nothing", async () => {
    const provider = scripted({ planItems: [] });
    const { report, trace } = await runReview(diff, { ...deps(), provider });
    expect(report.runStatus).toBe("success");
    expect(report.coverage).toEqual({ plannedTasks: 0, reviewedTasks: 0 });
    expect(report.failedNodes).toEqual([]);
    expect(trace.find((r) => r.type === "aggregator")?.status).toBe("success");
    expect(renderReportMarkdown(report)).toContain("The planner selected nothing for review.");
  });
});

describe("runReview: a finding carries its hunk", () => {
  const twoHunks = parseDiff(
    [
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 1;",
      "+const b = 2;",
      "@@ -10,2 +10,3 @@",
      " const j = 9;",
      "+const k = 10;",
      " const l = 11;",
    ].join("\n"),
  );
  const hunk1Only = [{ file: "app.ts", hunkIndex: 1, concerns: ["security"], reason: "x" }];

  test("the verifier is shown the finding's own hunk and its trace names that hunk", async () => {
    const verifierPrompts: string[] = [];
    const provider = scripted({ planItems: hunk1Only, reviewerLine: 11, onRequest: (r) => r.role === "verifier" && verifierPrompts.push(r.user) });
    const { report, trace } = await runReview(twoHunks, { ...deps(), provider });
    expect(report.runStatus).toBe("success");
    expect(verifierPrompts).toHaveLength(1);
    expect(verifierPrompts[0]).toContain("@@ -10,2 +10,3 @@");
    expect(verifierPrompts[0]).not.toContain("@@ -1,2 +1,2 @@");
    expect(trace.find((r) => r.type === "verifier")?.target?.hunkIndex).toBe(1);
  });

  test("a finding citing a line outside its hunk gets no verifier call, one coverage gap, and the run is partial", async () => {
    let verifierCalls = 0;
    const provider = scripted({ planItems: hunk1Only, reviewerLine: 900, onRequest: (r) => r.role === "verifier" && (verifierCalls += 1) });
    const { report, trace } = await runReview(twoHunks, { ...deps(), provider });
    expect(verifierCalls).toBe(0);
    expect(report.runStatus).toBe("partial");
    expect(report.findings).toEqual([]);
    expect(report.coverage).toEqual({ plannedTasks: 1, reviewedTasks: 1 });
    const gaps = report.failedNodes.filter((n) => n.type === "finding");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.file).toBe("app.ts");
    expect(gaps[0]!.reason).toContain("900");
    expect(trace.find((r) => r.type === "reviewer")?.status).toBe("success");
  });
});

describe("runReview: the committed demo", () => {
  test("replaying examples/demo.diff gives success, 3 kept findings in 2 groups, votes [2, 2, 1] and today's keptBy", async () => {
    const demo = parseDiff(readFileSync("examples/demo.diff", "utf8"));
    const { report } = await runReview(demo, {
      provider: new ReplayProvider("fixtures/llm"),
      cfg: DEFAULT_KEEP,
      concurrency: DEFAULT_CONCURRENCY,
      runId: "run-demo-pin",
      clock: counterClock(),
    });
    expect(report.runStatus).toBe("success");
    expect(report.findings).toHaveLength(3);
    expect(groupSameIssue(report.findings)).toHaveLength(2);
    expect(report.findings.map((f) => f.reviewerVotes)).toEqual([2, 2, 1]);
    expect(report.findings.map((f) => f.keptBy)).toEqual([
      ["verifier", "votes>=2", "high-severity"],
      ["verifier", "votes>=2", "high-severity"],
      ["verifier", "high-severity"],
    ]);
    expect(report.coverage.plannedTasks).toBeGreaterThan(0);
    expect(report.coverage.reviewedTasks).toBe(report.coverage.plannedTasks);
    expect(report.failedNodes).toEqual([]);
    expect(report.droppedFindings).toEqual([]);
    expect(report.findings.map((f) => [f.file, f.lineStart, f.lineEnd, f.concern, f.title, f.reviewerVotes, f.keptBy])).toEqual([
      ["src/users.ts", 11, 11, "security", "SQL Injection via string concatenation", 2, ["verifier", "votes>=2", "high-severity"]],
      ["src/users.ts", 11, 11, "correctness", "SQL injection via string concatenation", 2, ["verifier", "votes>=2", "high-severity"]],
      ["src/users.ts", 15, 16, "correctness", "Null/undefined dereference when cache miss returns null or undefined", 1, ["verifier", "high-severity"]],
    ]);
  });
});

describe("runReview: fatal provider errors end the run", () => {
  const fatal = (m: string) => new FatalProviderError(m);

  for (const role of ["planner", "reviewer", "verifier"] as const) {
    test(`runReview rejects on FatalProviderError in the ${role} phase`, async () => {
      const provider = scripted({ failOn: (req) => req.role === role, error: fatal });
      const run = runReview(diff, { ...deps(), provider });
      await expect(run).rejects.toBeInstanceOf(FatalProviderError);
      await expect(run).rejects.toThrow(`scripted failure for ${role}`);
    });

    test(`a plain Error in the ${role} phase still degrades without rejecting`, async () => {
      const provider = scripted({ failOn: (req) => req.role === role });
      const { report } = await runReview(diff, { ...deps(), provider });
      // a dead planner or a dead reviewer phase reviewed nothing; a dead verifier leaves the reviewed findings kept
      expect(report.runStatus).toBe(role === "verifier" ? "partial" : "failed");
      expect(report.failedNodes.some((n) => n.type === role)).toBe(true);
    });
  }
});

describe("runReview: a fatal error ends the run as an error the tool built (re-review C15, C15-I-1)", () => {
  test("in each phase, the rejection is not the provider's object, it is fatal, and its message is a string", async () => {
    const rows: unknown[] = [];
    for (const role of ["planner", "reviewer", "verifier"] as const) {
      const held = Object.defineProperty(new FatalProviderError("x"), "message", { value: 42 });
      const provider = scripted({ failOn: (req) => req.role === role, error: () => held });
      const e: unknown = await runReview(diff, { ...deps(), provider }).then(() => "resolved", (x: unknown) => x);
      rows.push({ role, same: e === held, fatal: e instanceof FatalProviderError, message: e instanceof Error ? e.message : "(not an Error)" });
    }
    expect(rows).toEqual(["planner", "reviewer", "verifier"].map((role) => ({ role, same: false, fatal: true, message: "unknown error" })));
  });
});

describe("runReview: dedupe reads the findings in task order, not in reviewer completion order", () => {
  const twoHunks = parseDiff(
    [
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 1;",
      "+const b = 2;",
      "@@ -10,2 +10,3 @@",
      " const j = 9;",
      "+const k = 10;",
      " const l = 11;",
    ].join("\n"),
  );

  /**
   * One security task per hunk. Hunk 0's reviewer cites 2-11 (partly outside its hunk: kept, and cut to 2-2) and
   * hunk 1's cites 11, so the two stay apart. Both reviewer calls are held until both have arrived, then released one at a time:
   * `first` finishes, its node completes (a macrotask drains every microtask), then the other one.
   */
  async function run(first: 0 | 1): Promise<{ verifierUsers: string[]; hunkIndexes: number[] }> {
    const verifierUsers: string[] = [];
    const release: Array<() => void> = [];
    let bothArrived!: () => void;
    const arrived = new Promise<void>((r) => (bothArrived = r));
    const provider: LLMProvider = {
      async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
        let parsed: unknown;
        if (req.role === "planner") {
          parsed = { items: [0, 1].map((hunkIndex) => ({ file: "app.ts", hunkIndex, concerns: ["security"], reason: "x" })) };
        } else if (req.role === "reviewer") {
          const hunk = req.user.includes("@@ -1,2 +1,2 @@") ? 0 : 1;
          await new Promise<void>((r) => {
            release[hunk] = r;
            if (release.filter(Boolean).length === 2) bothArrived();
          });
          const finding = hunk === 0 ? { lineStart: 2, lineEnd: 11, title: "A", rationale: "from hunk 0" } : { lineStart: 11, lineEnd: 11, title: "B", rationale: "from hunk 1" };
          parsed = { findings: [{ ...finding, severity: "high", suggestedFix: null, confidence: 0.9 }] };
        } else {
          verifierUsers.push(req.user);
          parsed = { outcome: "upheld", confidence: 0.9, reasoning: "r" };
        }
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    const pending = runReview(twoHunks, { ...deps(), provider, concurrency: 6 });
    await arrived;
    release[first]!();
    await new Promise((r) => setTimeout(r, 0));
    release[1 - first]!();
    const { report } = await pending;
    return { verifierUsers, hunkIndexes: [...report.findings, ...report.droppedFindings].map((f) => f.hunkIndex) };
  }

  test("two reviewers finishing in either order give the same two verifier requests in task order: findings of two hunks never merge", async () => {
    const a = await run(0);
    const b = await run(1);
    expect(a.verifierUsers).toHaveLength(2);
    expect(b.verifierUsers).toEqual(a.verifierUsers);
    expect(a.verifierUsers[0]).toContain("  title: A\n  lines: 2-2 (new file)\n");
    expect(a.verifierUsers[1]).toContain("  title: B\n  lines: 11-11 (new file)\n");
    expect(a.hunkIndexes).toEqual([0, 1]);
    expect(b.hunkIndexes).toEqual([0, 1]);
  });
});

describe("runReview: a finding's range is cut to the hunk it was raised on (sweep D2, I2)", () => {
  // git diff -U0: two one-line hunks two lines apart, at new lines 10 and 12.
  const u0 = (line12: string) => parseDiff(["diff --git a/w.ts b/w.ts", "index 1111111..2222222 100644", "--- a/w.ts", "+++ b/w.ts", "@@ -10 +10 @@", "-old10", "+new10", "@@ -12 +12 @@", "-old12", `+${line12}`].join("\n"));
  type Cite = { lineStart: number; lineEnd: number; severity: string; title: string };

  /** Plans concerns[h] on hunk h; each hunk's reviewer returns cites[h]; the verifier refutes the titles in `refute`. */
  function provider(concerns: [string, string], cites: [Cite, Cite], refute: string[], verifierUsers: string[]): LLMProvider {
    return {
      async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
        let parsed: unknown;
        if (req.role === "planner") {
          parsed = { items: [0, 1].map((hunkIndex) => ({ file: "w.ts", hunkIndex, concerns: [concerns[hunkIndex]], reason: "x" })) };
        } else if (req.role === "reviewer") {
          const cite = cites[req.user.includes("Hunk: @@ -10 +10 @@") ? 0 : 1];
          parsed = { findings: [{ ...cite, rationale: "r", suggestedFix: null, confidence: 0.9 }] };
        } else {
          verifierUsers.push(req.user);
          parsed = { outcome: refute.some((t) => req.user.includes(`  title: ${t}\n`)) ? "refuted" : "upheld", confidence: 0.9, reasoning: "r" };
        }
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
  }

  test("a finding citing two lines past its hunk no longer hides the next hunk's finding from the verifier", async () => {
    const verifierUsers: string[] = [];
    const cites: [Cite, Cite] = [{ lineStart: 10, lineEnd: 12, severity: "high", title: "A" }, { lineStart: 12, lineEnd: 12, severity: "high", title: "B eval of user input" }];
    const { report } = await runReview(u0("eval(userInput)"), { ...deps(), provider: provider(["security", "security"], cites, ["A"], verifierUsers) });
    expect(verifierUsers).toHaveLength(2);
    expect(verifierUsers.filter((u) => u.includes("  title: B eval of user input\n") && u.includes("+ eval(userInput)"))).toHaveLength(1);
    expect(report.findings.map((f) => [f.title, f.severity, f.lineStart, f.lineEnd])).toEqual([["B eval of user input", "high", 12, 12]]);
    expect(report.droppedFindings.map((f) => [f.title, f.lineStart, f.lineEnd, f.droppedBy])).toEqual([["A", 10, 10, "refuted"]]);
  });

  test("a finding citing lines past its hunk no longer votes for a finding of the next hunk", async () => {
    const verifierUsers: string[] = [];
    const cites: [Cite, Cite] = [{ lineStart: 10, lineEnd: 12, severity: "medium", title: "C" }, { lineStart: 12, lineEnd: 12, severity: "medium", title: "S" }];
    const { report } = await runReview(u0("new12"), { ...deps(), provider: provider(["correctness", "security"], cites, [], verifierUsers) });
    expect(report.findings).toEqual([]);
    expect(report.droppedFindings.map((f) => [f.title, f.lineStart, f.lineEnd, f.reviewerVotes])).toEqual([["C", 10, 10, 1], ["S", 12, 12, 1]]);
  });
});

describe("runReview: dedupe reads each task id's findings once", () => {
  test("a plan item that repeats a concern is planned as one task, and the merged rationale reaches the verifier once", async () => {
    const verifierUsers: string[] = [];
    const provider: LLMProvider = {
      async complete<T>(req: LlmRequest, schema: z.ZodType<T>): Promise<LlmResult<T>> {
        let parsed: unknown;
        if (req.role === "planner") {
          parsed = { items: [{ file: "app.ts", hunkIndex: 0, concerns: ["security", "security"], reason: "x" }] };
        } else if (req.role === "reviewer") {
          parsed = {
            findings: [
              { lineStart: 1, lineEnd: 2, severity: "high", title: "A", rationale: "first-rationale", suggestedFix: null, confidence: 0.9 },
              { lineStart: 2, lineEnd: 2, severity: "high", title: "B", rationale: "second-rationale", suggestedFix: null, confidence: 0.9 },
            ],
          };
        } else {
          verifierUsers.push(req.user);
          parsed = { outcome: "upheld", confidence: 0.9, reasoning: "r" };
        }
        return { parsed: schema.parse(parsed), raw: JSON.stringify(parsed), usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, model: "m", stopReason: "end_turn", attempts: 1, providerMode: "replay" };
      },
    };
    await runReview(diff, { ...deps(), provider });
    expect(verifierUsers).toHaveLength(1);
    expect(verifierUsers[0]!.split("first-rationale")).toHaveLength(2);
    expect(verifierUsers[0]!.split("second-rationale")).toHaveLength(2);
  });
});

describe("runReview: a fatal error in the reviewer phase stops the run before any verifier call", () => {
  test("the security reviewer is fatal while the correctness reviewer returns a finding: rejects, zero verifier calls", async () => {
    const isSecurity = (req: LlmRequest): boolean => req.role === "reviewer" && req.system.includes("specialising in security");
    let siblingCalls = 0;
    let verifierCalls = 0;
    const provider = scripted({
      failOn: isSecurity,
      error: (m) => new FatalProviderError(m),
      onRequest: (req) => {
        if (req.role === "reviewer" && !isSecurity(req)) siblingCalls += 1;
        if (req.role === "verifier") verifierCalls += 1;
      },
    });
    await expect(runReview(diff, { ...deps(), provider })).rejects.toBeInstanceOf(FatalProviderError);
    expect(siblingCalls).toBe(1);
    expect(verifierCalls).toBe(0);
  });
});

describe("runReview: the aggregator trace of a partial run", () => {
  test("a finding refused for its location makes the run partial, and the aggregator record says partial", async () => {
    const { report, trace } = await runReview(diff, { ...deps(), provider: scripted({ reviewerLine: 900 }) });
    expect(report.runStatus).toBe("partial");
    expect(trace.find((r) => r.type === "aggregator")?.status).toBe("partial");
  });
});

describe("runReview: a node the scheduler ended failed with nothing on record is still listed (BI5-B1, BI5-B2 backstops)", () => {
  /** The counter clock, except that its `n`th call throws. */
  function clockThrowingOnCall(n: number): Clock {
    let calls = 0;
    let t = 0;
    return {
      now: () => {
        calls += 1;
        if (calls === n) throw new Error(`clock call ${n}`);
        return (t += 1000);
      },
    };
  }
  // Calls 1 to 3: the run's start, the planner's start and end. Then each node's `start`, read before its `try`, in node order.
  // The failure handlers read the clock only after the failure is on record, so a throw there needs no backstop.

  test("a reviewer whose start throws (call 5, the security reviewer) is listed: partial, 1 of 2, one gap", async () => {
    const { report } = await runReview(diff, { ...deps(), clock: clockThrowingOnCall(5) });
    expect(report.runStatus).toBe("partial");
    expect(report.coverage).toEqual({ plannedTasks: 2, reviewedTasks: 1 });
    expect(report.failedNodes).toEqual([{ nodeId: "t:app.ts#0:security", type: "reviewer", concern: "security", file: "app.ts", reason: "reviewer failed: no reason was recorded" }]);
  });

  test("a verifier whose start throws (call 8: calls 6 and 7 are the reviewers' ends) keeps its finding unverified and is listed", async () => {
    const { report } = await runReview(diff, { ...deps(), clock: clockThrowingOnCall(8) });
    expect(report.runStatus).toBe("partial");
    expect(report.failedNodes).toEqual([{ nodeId: "v:t:app.ts#0:correctness#0", type: "verifier", concern: "correctness", file: "app.ts", reason: "verifier failed: no reason was recorded" }]);
    expect(report.findings.map((f) => [f.concern, f.verdict.unverified, f.keptBy.includes("unverified-fallback")])).toEqual([
      ["correctness", true, true],
      ["security", false, false],
    ]);
  });

  test("a reviewer whose failure handler's clock throws (call 5) is listed once, with its own reason", async () => {
    const planItems = [{ file: "app.ts", hunkIndex: 0, concerns: ["security"], reason: "x" }];
    const provider = scripted({ planItems, failOn: (req) => req.role === "reviewer" });
    const { report, trace } = await runReview(diff, { ...deps(), provider, clock: clockThrowingOnCall(5) });
    expect(report.failedNodes).toEqual([{ nodeId: "t:app.ts#0:security", type: "reviewer", concern: "security", file: "app.ts", reason: "scripted failure for reviewer" }]);
    // The handler's clock threw: the failure is on record, the reviewer's trace record never written.
    expect(trace.filter((r) => r.type === "reviewer")).toEqual([]);
  });
});
