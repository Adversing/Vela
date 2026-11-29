import { spawnSync } from "node:child_process";

/** The Python interpreter the tests drive directly: `py -3`/`python` on Windows, `python3`/`python` elsewhere. */
export function findPythonCommand(): string {
  const candidates: { command: string; args: string[] }[] = process.platform === "win32"
    ? [{ command: "py", args: ["-3"] }, { command: "python", args: [] }]
    : [{ command: "python3", args: [] }, { command: "python", args: [] }];
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, [...candidate.args, "-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status === 0 && result.stdout.trim()) {
      return result.stdout.trim();
    }
  }
  throw new Error("Python 3 is required for the tests that run the Python compiler or child processes");
}
