import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCompiler } from "../compilerRunner.js";

describe("compiler process robustness", () => {
  const temporaryRoots: string[] = [];

  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("R1 compiler timeout and stdin errors", async () => {
    const pythonCommand = findPythonCommand();
    const timeoutRoot = fakeCompilerRoot(`
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

Path('child.pid').write_text(str(os.getpid()), encoding='utf-8')
grandchild_code = "import os, signal, time; from pathlib import Path; signal.signal(signal.SIGTERM, signal.SIG_IGN); Path('grandchild.pid').write_text(str(os.getpid()), encoding='utf-8'); time.sleep(30)"
subprocess.Popen(
    [sys.executable, '-c', grandchild_code],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)

def compile_source(source, input_file, **_kwargs):
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    time.sleep(30)
    return source
`);
    const inputPath = join(timeoutRoot, "timeout.vl");
    const outputPath = join(timeoutRoot, "timeout.de1");
    const started = Date.now();
    const timedOut = await runCompiler(
      inputPath,
      outputPath,
      timeoutRoot,
      timeoutRoot,
      "module app { U0 main() { ret; } }",
      undefined,
      { pythonCommand, timeoutMs: 500 },
    );

    expect(timedOut).toMatchObject({ ok: false, exitCode: expect.any(Number), cancelled: false, timedOut: true });
    expect(timedOut.error).toContain("timed out after 500ms");
    expect(Date.now() - started).toBeLessThan(5_000);
    if (process.platform !== "win32") {
      expect(Date.now() - started).toBeGreaterThanOrEqual(500 + 200);
    }
    const childPid = Number(readFileSync(join(timeoutRoot, "child.pid"), "utf8"));
    const grandchildPid = Number(readFileSync(join(timeoutRoot, "grandchild.pid"), "utf8"));
    await expectProcessGone(childPid);
    await expectProcessGone(grandchildPid);

    const stdinRoot = mkdtempSync(join(tmpdir(), "vela-compiler-stdin-"));
    temporaryRoots.push(stdinRoot);
    mkdirSync(join(stdinRoot, "src"), { recursive: true });
    writeFileSync(join(stdinRoot, "src", "__init__.py"), "");
    writeFileSync(join(stdinRoot, "src", "errors.py"), [
      "import os",
      "import time",
      "os.close(0)",
      "time.sleep(0.5)",
      "class VelaError(Exception):",
      "    pass",
    ].join("\n"));
    writeFileSync(join(stdinRoot, "src", "main.py"), "def compile_source(source, input_file, **kwargs): return source\n");

    const stdinFailure = await runCompiler(
      join(stdinRoot, "stdin.vl"),
      join(stdinRoot, "stdin.de1"),
      stdinRoot,
      stdinRoot,
      "x".repeat(32 * 1024 * 1024),
      undefined,
      { pythonCommand, timeoutMs: 5_000 },
    );
    expect(stdinFailure).toMatchObject({ ok: false, exitCode: expect.any(Number), cancelled: false, timedOut: false });
    expect(stdinFailure.error).toMatch(/compiler stdin failed/i);

    const exitCodeRoot = fakeCompilerRoot(`
def compile_source(source, input_file, **_kwargs):
    raise SystemExit(17)
`);
    const exactExit = await runCompiler(
      join(exitCodeRoot, "exit-code.vl"),
      join(exitCodeRoot, "exit-code.de1"),
      exitCodeRoot,
      exitCodeRoot,
      "module app { U0 main() { ret; } }",
      undefined,
      { pythonCommand, timeoutMs: 5_000 },
    );
    expect(exactExit).toMatchObject({ ok: false, exitCode: 17, cancelled: false, timedOut: false });
    expect(exactExit.error).toBe("compiler exited with code 17");
  }, 15_000);

  function fakeCompilerRoot(mainModule: string): string {
    const root = mkdtempSync(join(tmpdir(), "vela-compiler-timeout-"));
    temporaryRoots.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "__init__.py"), "");
    writeFileSync(join(root, "src", "errors.py"), "class VelaError(Exception):\n    pass\n");
    writeFileSync(join(root, "src", "main.py"), mainModule.trimStart());
    return root;
  }
});

function findPythonCommand(): string {
  const candidates: { command: string; args: string[] }[] = process.platform === "win32"
    ? [{ command: "py", args: ["-3"] }, { command: "python", args: [] }]
    : [{ command: "python3", args: [] }, { command: "python", args: [] }];
  for (const candidate of candidates) {
    try {
      return execFileSync(candidate.command, [...candidate.args, "-c", "import sys; print(sys.executable)"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // Try the next conventional Python launcher.
    }
  }
  throw new Error("Python 3 is required for compiler process regression tests");
}

async function expectProcessGone(pid: number): Promise<void> {
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`compiler child ${pid} is still running`);
}
