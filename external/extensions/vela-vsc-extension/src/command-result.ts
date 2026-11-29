/** Pure helpers for LSP command results, kept free of the vscode API so they can be unit-tested. */

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The message shown when a command fails. For Run, the last meaningful stderr line (the CPU
 * script's `Error: <message>`, or a Python exception) is appended to the generic error.
 */
export function commandErrorMessage(command: string, result: Record<string, unknown>): string | undefined {
  const error = stringField(result, "error");
  const stderr = stringField(result, "stderr");
  if (command !== "vela.runCurrentProgram" || !error || !stderr) {
    return error;
  }
  const detail = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .reverse()
    .find((line) => line.length > 0 && !line.startsWith("File ") && line !== "Traceback (most recent call last):");
  return detail && !error.includes(detail) ? `${error}: ${detail}` : error;
}
