/** A short label for an error: its system code (EEXIST, EISDIR) when it has one, else its name. */
export function errorLabel(e: unknown): string {
  if (e instanceof Error) return "code" in e && typeof e.code === "string" ? e.code : e.name;
  return typeof e;
}

/**
 * Exit 4: an unexpected throw in a CLI, a bug rather than a usage or fixture
 * error. It prints ONE stderr line and no stack trace. The message is shown
 * only when it holds no slash or backslash, so no local path (an install, home
 * or temp folder) reaches a CI log.
 */
export function internalError(e: unknown): number {
  const first = e instanceof Error ? (String(e.message).split(/\r?\n/, 1)[0] ?? "") : "";
  const shown = /[\\/]/.test(first) ? "(message withheld: it may name a local path)" : first;
  process.stderr.write(`internal error (${errorLabel(e)}): ${shown}\n`);
  return 4;
}
