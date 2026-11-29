import { describe, expect, test } from "bun:test";
import { parseDiff } from "../../src/domain/diff/parse-diff.ts";

// Round B14 (O-B12-2, D1-I-3): one row per entry of the parser's list of forms read as text outside every hunk
// (`BETWEEN` in src/domain/diff/parse-diff.ts, in the order of that list). A line of the form is placed (listed in
// `unplaced` by nobody) both before the first section and between two sections; removing the entry alone from the
// list makes its row fail. Each sample matches its own entry and no other, so a row cannot pass on a neighbour.
const HEX40 = "827b034af00deac10099b357f713586df258c69b";
const rows: Array<[entry: string, sample: string]> = [
  ["a space (an indented message, a diffstat line)", " indented message line"],
  ["a tab (a continuation)", "\tcontinued"],
  ["commit <hex>", `commit ${HEX40}`],
  ["Merge: ", "Merge: 1111111 2222222"],
  ["Author: ", "Author: T <t@example.invalid>"],
  ["AuthorDate: ", "AuthorDate: Fri Jan 2 03:04:05 2026 +0000"],
  ["Commit: ", "Commit: T <t@example.invalid>"],
  ["CommitDate: ", "CommitDate: Fri Jan 2 03:04:05 2026 +0000"],
  ["Date: ", "Date:   Fri Jan 2 03:04:05 2026 +0000"],
  ["tag ", "tag v2"],
  ["Tagger: ", "Tagger: T <t@example.invalid>"],
  ["Notes", "Notes:"],
  ["Reflog", "Reflog: HEAD@{0} (T <t@example.invalid>)"],
  ["From <40 hex> ", `From ${HEX40} Mon Sep 17 00:00:00 2001`],
  ["From: ", "From: T <t@example.invalid>"],
  ["Subject: ", "Subject: [PATCH] a change"],
  ["To: ", "To: someone@example.invalid"],
  ["Cc: ", "Cc: someone@example.invalid"],
  ["Message-Id: ", "Message-Id: <1@example.invalid>"],
  ["Message-ID: ", "Message-ID: <1@example.invalid>"],
  ["In-Reply-To: ", "In-Reply-To: <1@example.invalid>"],
  ["References: ", "References: <1@example.invalid>"],
  ["MIME-Version: ", "MIME-Version: 1.0"],
  ["Content-", "Content-Type: text/plain; charset=UTF-8"],
  ["X-", "X-Mailer: git"],
  ["--- (alone)", "---"],
  ["-- (and a space)", "-- "],
  ["a version line", "2.46.0.windows.1"],
  ["<7 to 40 hex> and a space (a one-line commit header)", "1234567 a one-line subject"],
];

const SECTION = (n: number): string[] => [`diff --git a/f${n}.ts b/f${n}.ts`, `--- a/f${n}.ts`, `+++ b/f${n}.ts`, "@@ -1 +1,2 @@", " x", "+y"];

describe("parseDiff: the list of placed forms outside every hunk, one row per entry (O-B12-2, D1-I-3)", () => {
  for (const [entry, sample] of rows) {
    test(`${entry}: a line of that form is placed before the first section and between two sections`, () => {
      const before = parseDiff([sample, ...SECTION(1)].join("\n") + "\n");
      const between = parseDiff([...SECTION(1), sample, ...SECTION(2)].join("\n") + "\n");
      expect({ before: [before.unplaced, before.files.length], between: [between.unplaced, between.files.length] }).toEqual({ before: [[], 1], between: [[], 2] });
    });
  }
  test("control: a line of no form on the list is not placed, at either position", () => {
    const before = parseDiff(["Reviewed-by: T", ...SECTION(1)].join("\n") + "\n");
    const between = parseDiff([...SECTION(1), "Reviewed-by: T", ...SECTION(2)].join("\n") + "\n");
    expect({ before: before.unplaced, between: between.unplaced }).toEqual({ before: [1], between: [7] });
  });
});
