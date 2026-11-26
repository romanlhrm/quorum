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
