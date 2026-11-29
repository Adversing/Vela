import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export interface CompilerRunResult {
  ok: boolean;
  exitCode: number;
  output: string;
  stdout: string;
  stderr: string;
  error?: string;
  cancelled?: boolean;
  timedOut?: boolean;
}

export interface CompilerRuntimeOptions {
  pythonCommand?: string;
  stdlibRoot?: string;
  projectRoots?: string[];
  /** Maximum compiler runtime before the child is terminated. */
  timeoutMs?: number;
}

interface ProcessCancellationToken {
  readonly isCancellationRequested: boolean;
  readonly onCancellationRequested?: (listener: () => void) => { dispose(): void };
}

const DEFAULT_COMPILER_TIMEOUT_MS = 60_000;
const TERMINATION_GRACE_MS = 250;

export async function runCompiler(
  inputPath: string,
  outputPath: string,
  projectRoot: string,
  compilerRoot: string,
  sourceText?: string,
  token?: ProcessCancellationToken,
  options: CompilerRuntimeOptions = {},
): Promise<CompilerRunResult> {
  if (!inputPath || (sourceText === undefined && !existsSync(inputPath))) {
    return { ok: false, exitCode: -1, output: outputPath, stdout: "", stderr: "", error: `Vela source file not found: ${inputPath}` };
  }
  const mode = sourceText === undefined ? "--disk" : "--stdin";
  const python = pythonInvocation(options.pythonCommand);
  const result = await runProcess(
    python.command,
    [...python.args, "-c", compileScript(), inputPath, outputPath, projectRoot, options.stdlibRoot ?? "", JSON.stringify(options.projectRoots ?? [projectRoot]), mode],
    compilerRoot,
    sourceText,
    token,
    compilerTimeout(options.timeoutMs),
  );
  return {
    ok: result.code === 0 && !result.cancelled && !result.timedOut && !result.failure,
    exitCode: result.code ?? -1,
    output: outputPath,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.cancelled
      ? "compiler cancelled"
      : result.timedOut
        ? `compiler timed out after ${compilerTimeout(options.timeoutMs)}ms`
        : result.failure
          ? result.failure
      : result.code === 0
        ? undefined
        : result.code === -1
          ? `could not start Python command '${python.command}'; set vela.pythonPath to Python 3.12 or newer`
          : `compiler exited with code ${result.code}`,
    cancelled: result.cancelled,
    timedOut: result.timedOut,
  };
}

function compilerTimeout(configured: number | undefined): number {
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? Math.max(1, Math.trunc(configured))
    : DEFAULT_COMPILER_TIMEOUT_MS;
}

function compileScript(): string {
  return [
    "import sys",
    "from pathlib import Path",
    "from src.errors import VelaError",
    "from src.main import compile_source",
    "import json",
    "input_file, output_file, project_root, stdlib_root, project_roots_json, mode = sys.argv[1:7]",
    "project_roots = json.loads(project_roots_json)",
    "source = sys.stdin.read() if mode == '--stdin' else Path(input_file).read_text(encoding='utf-8')",
    "try:",
    "    asm = compile_source(source, input_file, project_root=project_root, stdlib_root=stdlib_root or None, project_roots=project_roots)",
    "except VelaError as error:",
    "    print(str(error), file=sys.stderr)",
    "    sys.exit(1)",
    "Path(output_file).parent.mkdir(parents=True, exist_ok=True)",
    "Path(output_file).write_text(asm, encoding='utf-8')",
    "print(f'[velac] Compiled {input_file} -> {output_file}')",
  ].join("\n");
}

function pythonInvocation(configured?: string): { command: string; args: string[] } {
  const command = configured?.trim() || process.env.VELA_PYTHON?.trim() || (process.platform === "win32" ? "py" : "python3");
  const executable = command.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  return { command, args: executable === "py" || executable === "py.exe" ? ["-3"] : [] };
}

function runProcess(
  command: string,
  args: string[],
  cwd: string,
  input?: string,
  token?: ProcessCancellationToken,
  timeoutMs = DEFAULT_COMPILER_TIMEOUT_MS,
): Promise<{ code: number | null; stdout: string; stderr: string; cancelled: boolean; timedOut: boolean; failure?: string }> {
  return new Promise((resolvePromise) => {
    if (token?.isCancellationRequested) {
      resolvePromise({ code: null, stdout: "", stderr: "", cancelled: true, timedOut: false });
      return;
    }
    const child = spawn(command, args, { cwd, shell: false, detached: process.platform !== "win32", windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let failure: string | undefined;
    let terminationRequested = false;
    let escalationComplete = false;
    let childClosed = false;
    let childCode: number | null = null;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let forceSettleTimer: NodeJS.Timeout | undefined;
    let windowsTerminator: ReturnType<typeof spawn> | undefined;

    const clearLifecycleTimers = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = undefined;
      }
    };

    const appendStderr = (message: string): void => {
      stderr += `${stderr ? "\n" : ""}${message}`;
    };

    const settle = (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearLifecycleTimers();
      cancellation?.dispose();
      resolvePromise({ code, stdout, stderr, cancelled, timedOut, failure });
    };

    const maybeSettle = (): void => {
      if (!childClosed || (terminationRequested && !escalationComplete)) {
        return;
      }
      settle(failure ? -1 : childCode);
    };

    const completeEscalation = (): void => {
      if (escalationComplete) {
        return;
      }
      escalationComplete = true;
      maybeSettle();
    };

    const killUnixProcessGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (!pid) {
        try {
          child.kill(signal);
        } catch (error) {
          appendStderr(error instanceof Error ? error.message : String(error));
        }
        return;
      }
      try {
        process.kill(-pid, signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH") {
          appendStderr(error instanceof Error ? error.message : String(error));
        }
        if (!childClosed) {
          try {
            child.kill(signal);
          } catch {
            // The process exited between the group and direct kill attempts.
          }
        }
      }
    };

    const terminateWindowsTree = (): void => {
      const pid = child.pid;
      if (!pid) {
        try {
          child.kill("SIGKILL");
        } catch {
          // A failed spawn has no process tree to terminate.
        }
        completeEscalation();
        return;
      }
      let terminatorFinished = false;
      const finishTerminator = (code: number | null, error?: Error): void => {
        if (terminatorFinished) {
          return;
        }
        terminatorFinished = true;
        if (error) {
          appendStderr(`taskkill failed: ${error.message}`);
        } else if (code !== 0) {
          appendStderr(`taskkill exited with code ${code ?? "unknown"}`);
        }
        if (error || code !== 0) {
          try {
            child.kill("SIGKILL");
          } catch {
            // The parent may already have exited; taskkill's nonzero status is
            // retained in stderr for the caller.
          }
        }
        completeEscalation();
      };
      windowsTerminator = spawn(windowsTaskkillPath(), ["/pid", String(pid), "/t", "/f"], {
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      windowsTerminator.stderr?.on("data", (chunk: Buffer) => appendStderr(chunk.toString().trim()));
      windowsTerminator.once("error", (error) => finishTerminator(null, error));
      windowsTerminator.once("close", (code) => finishTerminator(code));
    };

    const terminate = (): void => {
      if (settled || terminationRequested) {
        return;
      }
      terminationRequested = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (process.platform === "win32") {
        terminateWindowsTree();
      } else {
        killUnixProcessGroup("SIGTERM");
        forceKillTimer = setTimeout(() => {
          forceKillTimer = undefined;
          // Always target the process group after the grace period. The parent
          // may already be closed while descendants that ignored SIGTERM live.
          killUnixProcessGroup("SIGKILL");
          completeEscalation();
        }, TERMINATION_GRACE_MS);
      }
      forceSettleTimer = setTimeout(() => {
        forceSettleTimer = undefined;
        if (!escalationComplete) {
          if (process.platform === "win32") {
            windowsTerminator?.kill();
            try {
              child.kill("SIGKILL");
            } catch {
              // The child may already have closed while taskkill was pending.
            }
          } else {
            killUnixProcessGroup("SIGKILL");
          }
          completeEscalation();
        }
        if (!childClosed) {
          failure ??= "compiler process did not close after termination";
          settle(null);
        }
      }, TERMINATION_GRACE_MS * 8);
    };

    const cancellation = token?.onCancellationRequested?.(() => {
      if (settled) {
        return;
      }
      cancelled = true;
      terminate();
    });
    timeoutTimer = setTimeout(() => {
      if (settled || cancelled) {
        return;
      }
      timedOut = true;
      terminate();
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      appendStderr(error.message);
      childClosed = true;
      childCode = -1;
      if (terminationRequested) {
        maybeSettle();
      } else {
        settle(-1);
      }
    });
    child.on("close", (code) => {
      childClosed = true;
      childCode = code;
      maybeSettle();
    });
    child.stdin.on("error", (error) => {
      if (settled) {
        return;
      }
      failure = `compiler stdin failed: ${error.message}`;
      appendStderr(error.message);
      terminate();
    });
    try {
      child.stdin.end(input ?? "");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failure = `compiler stdin failed: ${message}`;
      appendStderr(message);
      terminate();
    }
  });
}

function windowsTaskkillPath(): string {
  const configuredRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim();
  const windowsRoot = configuredRoot && isAbsolute(configuredRoot) ? configuredRoot : "C:\\Windows";
  return join(windowsRoot, "System32", "taskkill.exe");
}
