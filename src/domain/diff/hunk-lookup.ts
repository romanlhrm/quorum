import type { Diff, DiffFile, Hunk } from "./diff.types.ts";

function fileByPath(diff: Diff, path: string): DiffFile | undefined {
  return diff.files.find((f) => (f.newPath ?? f.oldPath) === path);
}

/** The nth hunk of a file (as the planner enumerated them). */
export function hunkByIndex(diff: Diff, path: string, hunkIndex: number): Hunk | undefined {
  return fileByPath(diff, path)?.hunks[hunkIndex];
}
