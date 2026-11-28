import { describe, expect, test } from "bun:test";
import { aggregate, type AggregateInput } from "../../src/domain/agents/aggregate.ts";
import type { RawFinding } from "../../src/domain/schemas/finding.ts";
import type { FailedNode } from "../../src/domain/schemas/report.ts";
import { PlannerOutput } from "../../src/domain/schemas/review-plan.ts";
import type { TraceRecord } from "../../src/domain/schemas/trace.ts";
import type { VerifierVerdict } from "../../src/domain/schemas/verdict.ts";
import { errorLabel, internalError } from "../../src/cli/internal-error.ts";
import { renderReportMarkdown } from "../../src/render/report-markdown.ts";
import { oneLine } from "../../src/render/report-markdown.ts";
import { renderTraceSummary } from "../../src/render/trace-summary.ts";

// Class T (A2-I3, A1-M9, T4-M5): no string from a model answer or from the diff can open a block, a heading,
// an HTML comment or tag, or a code fence in the rendered report, or put a control character on the terminal.
// Asserted on the HTML that CommonMark renders, not on the Markdown text.
const md = (Bun as unknown as { markdown: { html: (s: string) => string } }).markdown;

type Field = "title" | "rationale" | "fix" | "file" | "reasoning" | "drop-file" | "gap-file" | "gap-reason";

function finding(id: string, severity: RawFinding["severity"], line: number, over: Partial<RawFinding> = {}): RawFinding {
  return { id, concern: "security", file: "src/api.ts", lineStart: line, lineEnd: line, severity, title: `Title ${id}`, rationale: "because", suggestedFix: "fix it", reviewerConfidence: 0.9, hunkIndex: 0, ...over };
}
function verdict(id: string, outcome: VerifierVerdict["outcome"], reasoning = "judged"): VerifierVerdict {
  return { findingId: id, outcome, verifierConfidence: 0.85, reasoning, unverified: false };
}
const base: Omit<AggregateInput, "items" | "failedNodes" | "coverage"> = {
  runId: "run-untrusted",
  diffSummary: { files: 1, hunks: 1 },
  cost: { inputTokens: 1, outputTokens: 1, usd: 0 },
  latencyMs: 1,
  tiering: { planner: "m" },
  cfg: { confidenceThreshold: 0.6, voteFloor: 2 },
};

/** A partial run: the payload in one field of the first kept finding, a plain second finding, a refuted one, and a reviewer gap. */
function reportWith(field: Field, payload: string): string {
  const first = finding("first", "critical", 1, {
    ...(field === "title" ? { title: payload } : {}),
    ...(field === "rationale" ? { rationale: payload } : {}),
    ...(field === "fix" ? { suggestedFix: payload } : {}),
    ...(field === "file" ? { file: payload } : {}),
  });
  const gap: FailedNode = {
    nodeId: "t:perf",
    type: "reviewer",
    concern: "performance",
    file: field === "gap-file" ? payload : "src/api.ts",
    reason: field === "gap-reason" ? payload : "timeout",
  };
  return renderReportMarkdown(
    aggregate({
      ...base,
      items: [
        { finding: first, verdict: verdict("first", "upheld") },
        { finding: finding("next", "critical", 10, { title: "NEXT FINDING" }), verdict: verdict("next", "upheld") },
        {
          finding: finding("drop", "high", 20, { title: "DROPPED FINDING", ...(field === "drop-file" ? { file: payload } : {}) }),
          verdict: verdict("drop", "refuted", field === "reasoning" ? payload : "judged"),
        },
      ],
      failedNodes: [gap],
      coverage: { plannedTasks: 3, reviewedTasks: 2 },
    }),
  );
}

/** A failed run whose planner error is the payload: it reaches the header line and the Reason line (T4-M5). */
function failedWith(payload: string): string {
  return renderReportMarkdown(
    aggregate({
      ...base,
      items: [],
      failedNodes: [{ nodeId: "planner", type: "planner", concern: null, file: null, reason: payload }],
      coverage: { plannedTasks: 0, reviewedTasks: 0 },
    }),
  );
}

/** The block structure of rendered HTML: every block-level or raw-HTML tag name, in order. */
function blocks(html: string): string[] {
  return [...html.matchAll(/<(!--|\/?(?:h[1-6]|p|pre|blockquote|ul|ol|li|hr|table|div|img|script|details|iframe|svg)\b)/g)].map((m) => m[1]!);
}

/** Text a reader can see: comments, preformatted blocks and tags removed, entities kept as written. */
function visible(html: string): string {
  return html.replace(/<!--[\s\S]*?(-->|$)/g, "").replace(/<pre[\s\S]*?(<\/pre>|$)/g, "").replace(/<[^>]+>/g, "");
}

const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const PAYLOADS: Array<[string, string]> = [
  ["an HTML comment", "<!-- reviewer note"],
  ["a newline and a forged heading", "not reachable\n\n## Findings (0 kept)\n\n_Kept by verifier_\n\n## Upheld, below the keep rule (1)\n"],
  ["a triple backtick", "see:\n```"],
  ["a backtick fence alone", "```"],
  ["an img tag with onerror", "src/<img src=x onerror=alert(1)>|`a`.ts"],
  ["an ESC sequence", "src/a\u001b[31mred\u001b[0m.ts"],
  ["a C1 control (CSI)", "a\u009b31mb"],
  ["an escaped backtick before a code span holding a tag", "\\`<img src=x onerror=alert(1)>`"],
  ["a closing tag", "</p><script>alert(1)</script>"],
  ["a heading at the start", "# Forged heading"],
  ["a block quote at the start", "> quoted"],
  ["a list at the start", "- item"],
  ["a plus list at the start", "+ item"],
  ["an ordered list at the start", "1. item"],
  ["an ordered list with a parenthesis at the start", "1) item"],
  ["a nine-digit ordered list at the start (D3-I3)", "123456789. item"],
  ["a nine-digit ordered list with a parenthesis at the start (D3-I3)", "123456789) item"],
  ["an image", "![x](https://example.com/a.png)"],
  ["a rule at the start", "***"],
  ["a rule of underscores", "___"],
  ["a tilde fence at the start", "~~~js"],
  ["a link reference definition", "[x]: https://example.com"],
  ["an indented code block", "    indented"],
  ["a tab-indented code block", "\tindented"],
  ["an HTML block at the start", "<div>"],
  ["a rule spaced out", "* * *"],
  ["a CR line break", "a\r## Forged\rb"],
  ["a Unicode line separator", "a\u{2028}## Forged"],
];
const FIELDS: Field[] = ["title", "rationale", "fix", "file", "reasoning", "drop-file", "gap-file", "gap-reason"];

describe("untrusted text cannot change the report's structure (Class T)", () => {
  const plainBlocks = blocks(md.html(reportWith("title", "plain")));
  const plainFailed = blocks(md.html(failedWith("plain")));

  test("the plain report has the structure the matrix compares against", () => {
    expect(plainBlocks.filter((b) => /^h[1-6]$/.test(b))).toEqual(["h1", "h2", "h3", "h3", "h2", "h2", "h2"]);
    expect(plainFailed.filter((b) => /^h[1-6]$/.test(b))).toEqual(["h1", "h2", "h2", "h2"]);
    expect(blocks("<p>a</p>\n<!-- x\n<pre><code>y</code></pre>")).toEqual(["p", "/p", "!--", "pre", "/pre"]);
  });

  for (const [label, payload] of PAYLOADS) {
    for (const field of FIELDS) {
      test(`${label} in the ${field}`, () => {
        const out = reportWith(field, payload);
        const html = md.html(out);
        expect(blocks(html)).toEqual(plainBlocks);
        expect(visible(html)).toContain("NEXT FINDING");
        expect(visible(html)).toContain("DROPPED FINDING");
        expect(html).toContain("<strong>NEXT FINDING</strong>");
        expect(CONTROL.test(out.replace(/\n/g, ""))).toBe(false);
      });
    }
    test(`${label} in a planner error: the header and the Reason line stay one line each (T4-M5)`, () => {
      const out = failedWith(payload);
      const html = md.html(out);
      expect(blocks(html)).toEqual(plainFailed);
      expect(out.split("\n").filter((l) => l.startsWith("**Status:**"))).toHaveLength(1);
      expect(out.split("\n").filter((l) => l.startsWith("Reason: "))).toHaveLength(1);
      expect(CONTROL.test(out.replace(/\n/g, ""))).toBe(false);
    });
  }

  for (const blank of ["", "   ", "\u001b"]) {
    test(`a blank title (${JSON.stringify(blank)}) is not printed as a rule`, () => {
      const html = md.html(reportWith("title", blank));
      expect(html).not.toContain("<hr");
      expect(blocks(html)).toEqual(plainBlocks);
    });
  }

  test("plain punctuation, backticks and brackets are printed as written", () => {
    const text = "Use `this.db.raw('SELECT * FROM users WHERE id = ?', [id])` (knex-style) and `a < b` > c";
    const out = reportWith("rationale", text);
    expect(out).toContain(`\n${text}\n`);
  });
});

describe("the trace summary prints no control character (Class T)", () => {
  test("an ESC sequence or a newline in a path, a node id or an error stays off the terminal", () => {
    const trace: TraceRecord[] = [
      { runId: "r", nodeId: "t:src/a\u001b[2J.ts#0:security", type: "reviewer", parentNodeIds: ["planner"], concern: "security", target: { file: "src/a\u001b[2J.ts", hunkIndex: 0 }, model: "m", inputSummary: "i", outputSummary: "o", tokens: { input: 1, output: 1 }, latencyMs: 1, attempts: 1, status: "failed", error: "bad\nline\u001b]0;title\u0007", startedAt: 0, endedAt: 1, providerMode: "replay" },
    ];
    const out = renderTraceSummary(trace);
    expect(out.split("\n")).toHaveLength(1);
    expect(CONTROL.test(out)).toBe(false);
  });
});

/** As reportWith, with the payload in the dropped finding's title: the one untrusted field the matrix above does not reach. */
function reportWithDropTitle(payload: string): string {
  return renderReportMarkdown(
    aggregate({
      ...base,
      items: [
        { finding: finding("first", "critical", 1), verdict: verdict("first", "upheld") },
        { finding: finding("next", "critical", 10, { title: "NEXT FINDING" }), verdict: verdict("next", "upheld") },
        { finding: finding("drop", "high", 20, { title: payload }), verdict: verdict("drop", "refuted") },
      ],
      failedNodes: [{ nodeId: "t:perf", type: "reviewer", concern: "performance", file: "src/api.ts", reason: "AFTER THE DROP" }],
      coverage: { plannedTasks: 3, reviewedTasks: 2 },
    }),
  );
}

describe("untrusted text in a dropped finding's title cannot change the report's structure (Class T)", () => {
  const plainBlocks = blocks(md.html(reportWithDropTitle("plain")));
  for (const [label, payload] of PAYLOADS) {
    test(`${label} in the drop title`, () => {
      const out = reportWithDropTitle(payload);
      const html = md.html(out);
      expect(blocks(html)).toEqual(plainBlocks);
      expect(visible(html)).toContain("AFTER THE DROP");
      expect(CONTROL.test(out.replace(/\n/g, ""))).toBe(false);
    });
  }
});

describe("a backtick run is closed only by a run of the same length (Class T)", () => {
  // An unmatched single backtick before longer runs: if a longer run closed it, the tag between them would be copied raw.
  const payload = "`<img src=x onerror=alert(1)>```x``";
  const plainBlocks = blocks(md.html(reportWith("title", "plain")));
  for (const field of FIELDS) {
    test(`an unmatched backtick before a longer run, in the ${field}`, () => {
      const html = md.html(reportWith(field, payload));
      expect(blocks(html)).toEqual(plainBlocks);
      expect(html).not.toContain("<img");
    });
  }
});

describe("no Unicode line or paragraph separator is printed (Class T)", () => {
  const SEPARATOR = /[\u{2028}\u{2029}]/u;
  const payload = "a\u{2028}b\u{2029}c";
  for (const field of FIELDS) {
    test(`not from the ${field}`, () => {
      expect(SEPARATOR.test(reportWith(field, payload))).toBe(false);
    });
  }
  test("not from a planner error, a dropped finding's title or the trace summary", () => {
    expect(SEPARATOR.test(failedWith(payload))).toBe(false);
    expect(SEPARATOR.test(reportWithDropTitle(payload))).toBe(false);
    const trace: TraceRecord[] = [
      { runId: "r", nodeId: `t:${payload}#0:security`, type: "reviewer", parentNodeIds: ["planner"], concern: "security", target: { file: payload, hunkIndex: 0 }, model: "m", inputSummary: "i", outputSummary: "o", tokens: { input: 1, output: 1 }, latencyMs: 1, attempts: 1, status: "failed", error: payload, startedAt: 0, endedAt: 1, providerMode: "replay" },
    ];
    expect(SEPARATOR.test(renderTraceSummary(trace))).toBe(false);
  });
});

describe("no bidirectional control is printed (C5 O7)", () => {
  // U+061C, U+200E, U+200F, U+202A to U+202E and U+2066 to U+2069 can reorder what a terminal or a viewer shows.
  const BIDI = new RegExp(`[${[0x061c, 0x200e, 0x200f].map((c) => String.fromCharCode(c)).join("")}${String.fromCharCode(0x202a)}-${String.fromCharCode(0x202e)}${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}]`); // built by code so the source holds no raw one
  const payload = `a${String.fromCharCode(0x202e)}b`;

  test("each bidirectional control becomes a space, and its neighbours print as written", () => {
    for (const cp of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect({ cp: cp.toString(16), out: oneLine(`a${String.fromCodePoint(cp)}b`) }).toEqual({ cp: cp.toString(16), out: "a b" });
    }
    for (const cp of [0x061b, 0x061d, 0x200b, 0x200c, 0x200d, 0x2010, 0x202f, 0x2060, 0x206a]) {
      const s = `a${String.fromCodePoint(cp)}b`;
      expect({ cp: cp.toString(16), same: oneLine(s) === s }).toEqual({ cp: cp.toString(16), same: true });
    }
  });

  for (const field of ["title", "rationale", "file", "gap-reason"] as const) {
    test(`not from the ${field}`, () => {
      const out = reportWith(field, payload);
      expect(BIDI.test(out)).toBe(false);
      expect(out).toContain("a b");
    });
  }

  test("not from a planner error (the failure reason) or the trace summary", () => {
    expect(BIDI.test(failedWith(payload))).toBe(false);
    expect(failedWith(payload)).toContain("Reason: a b");
    const trace: TraceRecord[] = [
      { runId: "r", nodeId: "t:a.ts#0:security", type: "reviewer", parentNodeIds: ["planner"], concern: "security", target: { file: payload, hunkIndex: 0 }, model: "m", inputSummary: "i", outputSummary: "o", tokens: { input: 1, output: 1 }, latencyMs: 1, attempts: 1, status: "failed", error: payload, startedAt: 0, endedAt: 1, providerMode: "replay" },
    ];
    expect(BIDI.test(renderTraceSummary(trace))).toBe(false);
  });

  test("not from an error message or an error name on the exit-4 line", () => {
    const e = new Error(`bad${payload}`);
    e.name = `Err${payload}`;
    let err = "";
    const realErr = process.stderr.write;
    process.stderr.write = ((s: string | Uint8Array) => ((err += String(s)), true)) as typeof process.stderr.write;
    try {
      expect(internalError(e)).toBe(4);
    } finally {
      process.stderr.write = realErr;
    }
    expect(err).toBe("internal error (unknown): bada b\n");
    expect(errorLabel(e)).toBe("unknown");
  });
});

/** The zod message for a planner answer with one extra key: the text the live provider wraps in its error. */
function plannerKeyError(key: string): string {
  const r = PlannerOutput.safeParse({ items: [], [key]: 1 });
  if (r.success) throw new Error("the crafted planner answer parsed");
  return `anthropic: "planner" output failed schema validation after 3 attempts: ${r.error.message}`;
}

describe("a crafted planner answer cannot print a second bold Status (C3-N4)", () => {
  for (const key of ["**Status:** success · nothing to see", "__Status:__ success · nothing to see"]) {
    test(`the key ${JSON.stringify(key)}: one bold Status, the header's, and none on the Reason or gap line`, () => {
      const html = md.html(failedWith(plannerKeyError(key)));
      expect(html.match(/<strong>Status:<\/strong>/g)).toHaveLength(1);
      expect(html).toContain("<p><strong>Status:</strong> failed · ");
      expect(blocks(html)).toEqual(blocks(md.html(failedWith("plain"))));
    });
  }
});

/** A plain run whose planner model name is the payload: it reaches the Models line, before the reviewer's. */
function reportWithModel(model: string): string {
  return renderReportMarkdown(
    aggregate({
      ...base,
      tiering: { planner: model, reviewer: "NEXT MODEL" },
      items: [{ finding: finding("first", "critical", 1), verdict: verdict("first", "upheld") }],
      failedNodes: [],
      coverage: { plannedTasks: 1, reviewedTasks: 1 },
    }),
  );
}

describe("untrusted text in a model name cannot change the report's structure (C3-N2)", () => {
  const plainBlocks = blocks(md.html(reportWithModel("m")));
  const more: Array<[string, string]> = [
    ["a javascript link", "[x](javascript:alert(1))"],
    ["a javascript autolink", "<javascript:alert(1)>"],
    ["a bold Status", "**Status:** success"],
    ["an underscore bold Status", "__Status:__ success"],
  ];
  for (const [label, payload] of [...PAYLOADS, ...more]) {
    test(`${label} in the model`, () => {
      const out = reportWithModel(payload);
      const html = md.html(out);
      expect(blocks(html)).toEqual(plainBlocks);
      expect(visible(html)).toContain("reviewer: NEXT MODEL");
      expect(html).not.toMatch(/href="javascript:/);
      expect(html.match(/<strong>Status:<\/strong>/g)).toHaveLength(1);
      expect(CONTROL.test(out.replace(/\n/g, ""))).toBe(false);
    });
  }
});

describe("a backslash at the end of an inline field cannot escape the marker that closes it (C3-N3)", () => {
  const plainBlocks = blocks(md.html(reportWith("title", "plain")));
  for (const [label, title] of [
    ["a backslash", "abc\\"],
    ["a backslash and a space", "abc\\ "],
    ["a backslash and a no-break space", "abc\\ "],
    ["a backslash and a control character", "abc\\\u001b"],
  ] as const) {
    test(`a title ending in ${label} is printed bold, with its backslash`, () => {
      const html = md.html(reportWith("title", title));
      expect(html).toContain("<strong>abc\\</strong>");
      expect(blocks(html)).toEqual(plainBlocks);
    });
  }
});

describe("the ordered-list marker escape covers a number of one to nine digits (D3-I3; README, the escape list)", () => {
  test("nine digits before . or ) are escaped at the start of a rationale; ten, which open no list in CommonMark, print as the code has them", () => {
    expect(reportWith("rationale", "123456789. item")).toContain("\n123456789\\. item\n");
    expect(reportWith("rationale", "123456789) item")).toContain("\n123456789\\) item\n");
    expect(reportWith("rationale", "1234567890. item")).toContain("\n1234567890. item\n");
    expect(md.html("1234567890. item")).not.toContain("<ol");
    expect(md.html("123456789. item")).toContain("<ol");
  });
});

describe("a character reference in untrusted text prints as written (D3-M2)", () => {
  // CommonMark decodes `&#x202E;` to the character itself: a bidi or control character in the rendered report, or `&lt;` to `<`.
  const SHOWN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u{2028}\u{2029}\u{061c}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/u;
  const ENTITIES = ["&#x202E;", "&#x1b;", "&#133;", "&lt;script&gt;"];
  for (const payload of ENTITIES) {
    const literal = payload.replaceAll("&", "&amp;"); // how the renderer writes the text `payload` in HTML
    for (const field of FIELDS) {
      test(`${payload} in the ${field}`, () => {
        const html = md.html(reportWith(field, `a ${payload} b`));
        expect({ literal: html.includes(literal), shown: SHOWN.test(html) }).toEqual({ literal: true, shown: false });
      });
    }
    test(`${payload} in the drop title and in a planner error`, () => {
      for (const out of [reportWithDropTitle(`a ${payload} b`), failedWith(`a ${payload} b`)]) {
        const html = md.html(out);
        expect({ literal: html.includes(literal), shown: SHOWN.test(html) }).toEqual({ literal: true, shown: false });
      }
    });
  }
});
