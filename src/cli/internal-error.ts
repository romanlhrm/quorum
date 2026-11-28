/**
 * A short label for an error: its system code (EEXIST, EISDIR) when it looks
 * like one, else its name. A label holding a slash, a backslash or a line
 * break is withheld as "unknown", so it can name no local path.
 */
export function errorLabel(e: unknown): string {
  if (!(e instanceof Error)) return typeof e;
  const label = "code" in e && typeof e.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(e.code) ? e.code : String(e.name);
  return /[\\/\r\n]/.test(label) ? "unknown" : label;
}

/**
 * Exit 4: an unexpected throw in a CLI, a bug rather than a usage or fixture
 * error. It prints ONE stderr line and no stack trace. The message is shown
 * only when it holds no slash or backslash, so no local path (an install, home
 * or temp folder) reaches a CI log. It never throws: an error whose message or
 * name cannot be read prints "internal error (unknown)".
 */
export function internalError(e: unknown): number {
  let line: string;
  try {
    const first = e instanceof Error ? (String(e.message).split(/\r?\n/, 1)[0] ?? "") : "";
    const shown = /[\\/]/.test(first) ? "(message withheld: it may name a local path)" : first;
    line = `internal error (${errorLabel(e)}): ${shown}`;
  } catch {
    line = "internal error (unknown)";
  }
  process.stderr.write(`${line}\n`);
  return 4;
}
