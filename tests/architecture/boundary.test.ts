import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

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

describe("one enumeration of reviewable hunks", () => {
  const srcFiles = [...new Glob("src/**/*.ts").scanSync(".")].filter((f) => !/[\\/](parse-diff|hunk-lookup)\.ts$/.test(f));
  // A read of a section's hunks or binary flag: property access, element access or destructuring.
  const reads = /\.(hunks|binary)\b|\[\s*["'`](hunks|binary)["'`]\s*\]|\{[^{}]*\b(hunks|binary)\b[^{}]*\}\s*(=(?!=|>)|of\b|\)\s*=>)/;
  // Allowed: the orchestrator's count of parsed hunks, and reads of that count from the diff summary.
  const allowed = (file: string, text: string): string => {
    const t = text.split("diffSummary.hunks").join("");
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
    ];
    for (const s of second) expect({ s, caught: reads.test(s) }).toEqual({ s, caught: true });
    expect(reads.test(allowed("src/domain/orchestrator.ts", "hunks: diff.files.reduce((n, f) => n + f.hunks.length, 0),"))).toBe(false);
    expect(reads.test(allowed("src/render/report-markdown.ts", "**Hunks:** ${report.diffSummary.hunks} ·"))).toBe(false);
    expect(reads.test(allowed("src/render/report-markdown.ts", "hunks: diff.files.reduce((n, f) => n + f.hunks.length, 0),"))).toBe(true);
  });

  test("only hunk-lookup.ts reads a section's binary flag or walks its hunks", () => {
    expect(srcFiles.length).toBeGreaterThan(20);
    for (const file of srcFiles) {
      expect({ file, reads: reads.test(allowed(file, readFileSync(file, "utf8"))) }).toEqual({ file, reads: false });
    }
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
    const io = /from\s+["'](node:)?(fs|os|path|crypto|http|https|net|child_process)["']/;
    expect('import { readFileSync } from "node:fs";').toMatch(io);
    for (const name of ["fs", "path", "os", "crypto", "http", "https", "net", "child_process"]) {
      expect(`import x from "${name}";`).toMatch(io);
    }
    expect('import { z } from "zod";').not.toMatch(io);
    expect('import { a } from "./fs-helpers.ts";').not.toMatch(io);
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(io);
    }
  });

  test("no domain file reads the clock directly", () => {
    const clock = /\bDate\.now\(|\bnew Date\(/;
    expect("const t = Date.now();").toMatch(clock);
    expect("const d = new Date(0);").toMatch(clock);
    expect("deps.clock.now()").not.toMatch(clock);
    expect("const updated = 1;").not.toMatch(clock);
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(clock);
    }
  });

  test("no domain file reaches out into adapters or render", () => {
    const outward = /from\s+["'][^"']*\/(adapters|render|cli)\//;
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(outward);
    }
  });
});
