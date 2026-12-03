import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, posix } from "node:path";

const domainFiles = [...new Glob("src/domain/**/*.ts").scanSync(".")];

describe("one home for location and identity", () => {
  const srcFiles = [...new Glob("src/**/*.ts").scanSync(".")].filter((f) => !/[\\/]same-issue\.ts$/.test(f));
  const defines = /function\s+(sameLocation|sameIssue|sameConcernOverlap|normTitle)\b/;

  test("there are source files to check", () => {
    expect(srcFiles.length).toBeGreaterThan(20);
  });

  test("only same-issue.ts defines the location and identity predicates or normalises a title", () => {
    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      expect({ file, defines: defines.test(text) }).toEqual({ file, defines: false });
      expect({ file, normalises: text.includes(".toLowerCase().replace(") }).toEqual({ file, normalises: false });
    }
  });
});

describe("one home for location and identity: no inline second definition (A2-I5)", () => {
  const srcFiles = [...new Glob("src/**/*.ts").scanSync(".")].filter((f) => !/[\\/]same-issue\.ts$/.test(f));
  // A relational comparison between the line ranges of two different objects (the same object's start and end may be compared).
  const rangeCompare = /\b((?:\w+\.)*\w+)\.line(?:Start|End)\b[^;&|?<>=]*?(?:<=|>=|<|>)[^;&|?]*?\b(?!\1\.line)(?:\w+\.)*\w+\.line(?:Start|End)\b/;
  // A title folded, trimmed, rewritten or compared.
  const titleNorm =
    /\.title\s*\??\.\s*(?:toLowerCase|toLocaleLowerCase|toUpperCase|toLocaleUpperCase|normalize|replace|replaceAll|trim|trimStart|trimEnd|localeCompare|startsWith|endsWith|includes)\s*\(|\.title\s*[!=]==?|[!=]==?\s*(?:\w+\.)*title\b/;
  // Allowed: the matcher's defect check, which compares a finding with a planted defect within a tolerance.
  const allowed = (file: string, text: string): string =>
    /[\\/]matcher\.ts$/.test(file) ? text.split("f.lineStart - tolerance <= d.lineEnd &&\n    d.lineStart <= f.lineEnd + tolerance").join("") : text;

  test("the patterns catch an inline second definition and let the one-object and allowed lines through", () => {
    const second = [
      "grp.some((o) => o.file === f.file && o.lineStart <= f.lineEnd && f.lineStart <= o.lineEnd && o.title.toLowerCase() === f.title.toLowerCase())",
      'const same = (a: FindingLike, b: FindingLike) => a.file === b.file && a.lineStart <= b.lineEnd && b.lineStart <= a.lineEnd && a.title.trim().toLowerCase() === b.title.trim().toLowerCase() && a.title.trim() !== "";',
      "Math.max(a.lineStart, b.lineStart) <= Math.min(a.lineEnd, b.lineEnd)",
      "node.finding.lineEnd >= other.finding.lineStart",
      "a.lineEnd > b.lineStart",
    ];
    for (const s of second) expect({ s, caught: rangeCompare.test(s) }).toEqual({ s, caught: true });
    for (const s of ["a.title === b.title", "x.title.toLowerCase()", "f.title?.normalize()", "if (t === f.title) return;", "a.title.startsWith(b.title)"]) {
      expect({ s, caught: titleNorm.test(s) }).toEqual({ s, caught: true });
    }
    const fine = [
      '.refine((f) => f.lineStart <= f.lineEnd, { message: "lineStart must be <= lineEnd" });',
      "hunk.lines.some((l) => l.newLineNo !== null && l.newLineNo >= f.lineStart && l.newLineNo <= f.lineEnd);",
      "return f.lineStart === f.lineEnd ? `${f.file}:${f.lineStart}` : `${f.file}:${f.lineStart}-${f.lineEnd}`;",
      "return a.lineStart - b.lineStart;",
      "lineEnd: Math.max(existing.lineEnd, finding.lineEnd),",
    ];
    for (const s of fine) expect({ s, caught: rangeCompare.test(s) }).toEqual({ s, caught: false });
    for (const s of ["title: f.title,", "inputSummary: node.finding.title,", "`**${f.title}**`"]) {
      expect({ s, caught: titleNorm.test(s) }).toEqual({ s, caught: false });
    }
    const matcher = "    f.lineStart - tolerance <= d.lineEnd &&\n    d.lineStart <= f.lineEnd + tolerance\n";
    expect(rangeCompare.test(matcher)).toBe(true);
    expect(rangeCompare.test(allowed("src/eval/matcher.ts", matcher))).toBe(false);
    expect(rangeCompare.test(allowed("src/render/report-markdown.ts", matcher))).toBe(true);
  });

  test("only same-issue.ts compares two line ranges or normalises a title (the matcher's defect check apart)", () => {
    expect(srcFiles.length).toBeGreaterThan(20);
    for (const file of srcFiles) {
      const text = allowed(file, readFileSync(file, "utf8"));
      expect({ file, compares: rangeCompare.test(text), normalises: titleNorm.test(text) }).toEqual({ file, compares: false, normalises: false });
    }
  });
});

describe("one definition of why a run failed (T4-M3) and of what survives the verifier step (T5-M3)", () => {
  const srcFiles = [...new Glob("src/**/*.ts").scanSync(".")];

  test("only aggregate.ts words why nothing was reviewed", () => {
    const words = ["no reviewer succeeded", "every plan item was refused", "nothing was reviewed (see Coverage gaps)"];
    expect(srcFiles.length).toBeGreaterThan(20);
    for (const file of srcFiles.filter((f) => !/[\\/]aggregate\.ts$/.test(f))) {
      const text = readFileSync(file, "utf8");
      expect({ file, words: words.filter((w) => text.includes(w)) }).toEqual({ file, words: [] });
    }
  });

  test("only verdict.ts compares a drop reason with a named reason", () => {
    const compares = /droppedBy\s*[!=]==?\s*["'`]/;
    expect(compares.test('vf.droppedBy !== "refuted"')).toBe(true);
    expect(compares.test("f.droppedBy === reason")).toBe(false);
    for (const file of srcFiles.filter((f) => !/[\\/]verdict\.ts$/.test(f))) {
      expect({ file, compares: compares.test(readFileSync(file, "utf8")) }).toEqual({ file, compares: false });
    }
  });
});

describe("one enumeration of reviewable hunks", () => {
  const srcFiles = [...new Glob("src/**/*.ts").scanSync(".")].filter((f) => !/[\\/](parse-diff|hunk-lookup)\.ts$/.test(f));
  // A read of a section's hunks or binary flag: property access, element access or destructuring.
  // The destructuring branch also takes a typed parameter: `({ hunks, binary }: Diff["files"][number]) =>`.
  const reads = /\.(hunks|binary)\b|\[\s*["'`](hunks|binary)["'`]\s*\]|\{[^{}]*\b(hunks|binary)\b[^{}]*\}\s*(:|=(?!=|>)|of\b|\)\s*=>)/;
  // Allowed: the orchestrator's count of parsed hunks, and reads of that count from the diff summary, in those two files only.
  const allowed = (file: string, text: string): string => {
    const t = /[\\/](orchestrator|report-markdown)\.ts$/.test(file) ? text.split("diffSummary.hunks").join("") : text;
    return /[\\/]orchestrator\.ts$/.test(file) ? t.split("(n, f) => n + f.hunks.length").join("") : t;
  };

  test("the pattern catches a second definition and lets the one count through", () => {
    const second = [
      "if (file.binary) continue;",
      "file.hunks.forEach((h, i) => {",
      "f.hunks.length > 0",
      "f.hunks[i]",
      "for (const h of f.hunks) {",
      "f.hunks.flatMap((h) => h.lines)",
      "f.hunks.reduce((n) => n, 0)",
      "const { hunks } = f;",
      "const { binary, hunks } = file;",
      "for (const { hunks } of diff.files) {",
      "diff.files.map(({ hunks }) => hunks)",
      'f["hunks"]',
      'export const countShown = ({ hunks, binary }: Diff["files"][number]): number => (binary ? 0 : hunks.length);',
      "const f = ({ hunks }: DiffFile) => hunks;",
    ];
    for (const s of second) expect({ s, caught: reads.test(s) }).toEqual({ s, caught: true });
    expect(reads.test(allowed("src/domain/orchestrator.ts", "hunks: diff.files.reduce((n, f) => n + f.hunks.length, 0),"))).toBe(false);
    expect(reads.test(allowed("src/render/report-markdown.ts", "**Hunks:** ${report.diffSummary.hunks} ·"))).toBe(false);
    expect(reads.test(allowed("src/render/report-markdown.ts", "hunks: diff.files.reduce((n, f) => n + f.hunks.length, 0),"))).toBe(true);
    // The summary allowance holds in no other file, so an alias named diffSummary elsewhere is caught.
    const alias = "for (const diffSummary of d.files) for (const _h of diffSummary.hunks) n++;";
    expect(reads.test(allowed("src/domain/agents/planner.ts", alias))).toBe(true);
    expect(reads.test(allowed("src/cli/review.ts", "const n = report.diffSummary.hunks;"))).toBe(true);
    // Known gaps, stated: the same alias inside the two allowed files, and a reflective read behind a variable name, are not caught.
    expect(reads.test(allowed("src/render/report-markdown.ts", alias))).toBe(false);
    expect(reads.test(allowed("src/cli/review.ts", 'Reflect.get(f, "binary")'))).toBe(false);
  });

  test("only hunk-lookup.ts reads a section's binary flag or walks its hunks", () => {
    expect(srcFiles.length).toBeGreaterThan(20);
    for (const file of srcFiles) {
      expect({ file, reads: reads.test(allowed(file, readFileSync(file, "utf8"))) }).toEqual({ file, reads: false });
    }
  });
});

describe("one definition of a fatal provider error (re-review C14, N-I-1)", () => {
  const srcFiles = [...new Glob("src/**/*.ts").scanSync(".")];
  const fatalTest = /\binstanceof\s+FatalProviderError\b/g;
  const count = (text: string) => text.match(fatalTest)?.length ?? 0;
  // The body of isFatal, from its signature to the first closing brace at the start of a line.
  const body = (text: string) => /export function isFatal\([^)]*\)[^{]*\{[\s\S]*?\n\}\n/.exec(text)?.[0] ?? "";

  test("the pattern catches the test however it is spaced, and the body is found", () => {
    for (const s of ["e instanceof FatalProviderError", "(e)instanceof  FatalProviderError)", "x instanceof\nFatalProviderError"]) expect({ s, n: count(s) }).toEqual({ s, n: 1 });
    expect(count("e instanceof FatalProviderErrorX || e instanceof Error")).toBe(0);
    const sample = "export function isFatal(e: unknown): e is X {\n  try {\n    return e instanceof FatalProviderError;\n  } catch {\n    return false;\n  }\n}\n\nexport interface Y {}\n";
    expect(count(body(sample))).toBe(1);
    expect(body(sample).endsWith("  }\n}\n")).toBe(true);
  });

  test("instanceof FatalProviderError occurs in src only inside isFatal, once", () => {
    expect(srcFiles.length).toBeGreaterThan(20);
    const hits = srcFiles.map((file) => {
      const text = readFileSync(file, "utf8");
      const inside = count(body(text));
      return { file: file.split("\\").join("/"), inside, outside: count(text) - inside };
    }).filter((h) => h.inside + h.outside > 0);
    expect(hits).toEqual([{ file: "src/domain/ports/llm-provider.ts", inside: 1, outside: 0 }]);
  });

  // Re-review C15, C15-I-1: a fatal error leaves the orchestrator as one the tool built, never as the provider's own object.
  const rawFatal = /\bthrow\s+e\s*;|\bfatal\s*\?\?=\s*e\s*;/g;
  test("the pattern catches the provider's object leaving a catch, and not the tool's own error", () => {
    for (const s of ["    if (isFatal(e)) throw e;", "throw  e ;", "      if (isFatal(e)) fatal ??= e;", "fatal??=e;"]) expect({ s, n: s.match(rawFatal)?.length ?? 0 }).toEqual({ s, n: 1 });
    for (const s of ["    if (isFatal(e)) throw ownFatal(e);", "      if (isFatal(e)) fatal ??= ownFatal(e);", "throw err;", "fatal ??= e2;"]) expect({ s, n: s.match(rawFatal)?.length ?? 0 }).toEqual({ s, n: 0 });
  });

  test("src/domain/orchestrator.ts holds no throw e; and no fatal ??= e;", () => {
    expect(readFileSync("src/domain/orchestrator.ts", "utf8").match(rawFatal) ?? []).toEqual([]);
  });
});

describe("hexagonal boundary — the domain depends only inward", () => {
  test("there are domain files to check", () => {
    expect(domainFiles.length).toBeGreaterThan(5);
  });

  test("no domain file imports the Anthropic SDK", () => {
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toContain("@anthropic-ai/sdk");
    }
  });

  test("no domain file imports node:fs or other IO builtins, with or without the node: prefix", () => {
    // A static import, a side-effect import, a dynamic import, `require`, and a subpath such as fs/promises.
    const io =
      /(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](?:node:)?(?:fs|os|path|crypto|http|https|net|child_process)(?:\/[\w./-]*)?["']/;
    expect('import { readFileSync } from "node:fs";').toMatch(io);
    for (const name of ["fs", "path", "os", "crypto", "http", "https", "net", "child_process"]) {
      expect(`import x from "${name}";`).toMatch(io);
      expect(`import x from '${name}';`).toMatch(io);
    }
    for (const sample of [
      "import { readFile } from 'node:fs/promises';",
      'import { readFile } from "fs/promises";',
      "const fs = require('fs');",
      'const { join } = require("node:path");',
      "import fs = require('node:fs');",
      'const fs = await import("node:fs");',
      "const fs = await import('fs');",
      'import "node:fs";',
      "import 'os';",
    ]) {
      expect({ sample, caught: io.test(sample) }).toEqual({ sample, caught: true });
    }
    for (const sample of [
      'import { z } from "zod";',
      "import { z } from 'zod';",
      'import { a } from "./fs-helpers.ts";',
      "import { a } from '../adapters/io/fs.ts';",
      'import x from "fs-extra";',
      "const required = true;",
    ]) {
      expect({ sample, caught: io.test(sample) }).toEqual({ sample, caught: false });
    }
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(io);
    }
  });

  test("no domain file reads the clock directly", () => {
    // A call with or without a space, `new Date` without parentheses, and a bare reference to Date.now.
    const clock = /\bDate\.now\b|\bnew Date\b/;
    for (const sample of ["const t = Date.now();", "const t = Date.now ();", "const now = Date.now;", "const d = new Date(0);", "const d = new Date;", "const d = new Date ();"]) {
      expect({ sample, caught: clock.test(sample) }).toEqual({ sample, caught: true });
    }
    for (const sample of ["deps.clock.now()", "const updated = 1;", "const f = new DateFormatter();", "const d = Dates.now();"]) {
      expect({ sample, caught: clock.test(sample) }).toEqual({ sample, caught: false });
    }
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(clock);
    }
  });

  test("no domain file reaches out into adapters or render", () => {
    // A domain file has no import( and no require(, no Bun global, and every static specifier (after `from`, or a bare `import "x"`) is zod or a relative path that stays inside src/domain.
    const SPEC = /(?:\bfrom\s*|\bimport\s*)(["'])([^"'\s]+)\1/g;
    const DYNAMIC = /\bimport\s*\(|\brequire\s*\(/;
    const BUN = /\bBun\b/;
    const violations = (file: string, text: string): string[] => {
      const out: string[] = [];
      if (DYNAMIC.test(text)) out.push("dynamic import or require");
      if (BUN.test(text)) out.push("Bun global");
      for (const m of text.matchAll(SPEC)) {
        const spec = m[2]!;
        if (spec === "zod") continue;
        if (!spec.startsWith(".")) { out.push(`outside specifier ${spec}`); continue; }
        const resolved = posix.normalize(posix.join(dirname(file).replaceAll("\\", "/"), spec));
        if (!resolved.startsWith("src/domain/")) out.push(`leaves the domain: ${spec}`);
      }
      return out;
    };
    const at = "src/domain/pipeline/x.ts";
    for (const sample of [
      'import { a } from "../../adapters/llm/make-provider.ts";',
      'import "../../adapters/llm/make-provider.ts";',
      "import '../../adapters/llm/make-provider.ts';",
      'const m = await import("../../adapters/llm/make-provider.ts");',
      'const m = require("../../adapters/llm/make-provider.ts");',
      'export { a } from "../../render/markdown.ts";',
      'export * from "../../cli/review.ts";',
      'import type { A } from "../../adapters/a.ts";',
      'import Anthropic from "@anthropic-ai/sdk";',
      'import { readFileSync } from "node:fs";',
      'import x from "fs-extra";',
      'await Bun.write("out.txt", "x");',
      'const f = Bun.file("x");',
      "const m = await import(name);",
      'import { a } from "../../../scripts/mutate.ts";',
    ]) {
      expect({ sample, caught: violations(at, sample).length > 0 }).toEqual({ sample, caught: true });
    }
    for (const sample of [
      'import { z } from "zod";',
      "import { z } from 'zod';",
      'import { a } from "./common.ts";',
      'import type { Diff } from "../diff/diff.types.ts";',
      'export { a } from "../schemas/finding.ts";',
      "const important = true; // an import of meaning",
      'const s = "adapters/";',
      "const required = true;",
    ]) {
      expect({ sample, violations: violations(at, sample) }).toEqual({ sample, violations: [] });
    }
    // Known limits of the scan, stated in the README: an import written to get past it is not caught.
    for (const sample of [
      'import { a } from /* c */ "../../adapters/llm/make-provider.ts";',
      'import /* c */ "../../adapters/llm/make-provider.ts";',
      'import { a } from "../../adapters/my adapter/make-provider.ts";',
    ]) {
      expect({ sample, violations: violations(at, sample) }).toEqual({ sample, violations: [] });
    }
    let specifiers = 0;
    for (const file of domainFiles) {
      const text = readFileSync(file, "utf8");
      specifiers += [...text.matchAll(SPEC)].length;
      expect({ file, violations: violations(file.replaceAll("\\", "/"), text) }).toEqual({ file, violations: [] });
    }
    expect(specifiers).toBeGreaterThan(50);
  });
});
