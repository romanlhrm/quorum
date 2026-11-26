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

describe("hexagonal boundary — the domain depends only inward", () => {
  test("there are domain files to check", () => {
    expect(domainFiles.length).toBeGreaterThan(5);
  });

  test("no domain file imports the Anthropic SDK", () => {
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toContain("@anthropic-ai/sdk");
    }
  });

  test("no domain file imports node:fs or other IO builtins", () => {
    const io = /from\s+["']node:(fs|os|path|crypto|http|https|net|child_process)["']/;
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(io);
    }
  });

  test("no domain file reaches out into adapters or render", () => {
    const outward = /from\s+["'][^"']*\/(adapters|render|cli)\//;
    for (const file of domainFiles) {
      expect(readFileSync(file, "utf8")).not.toMatch(outward);
    }
  });
});
