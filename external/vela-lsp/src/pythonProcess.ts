import { spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";

/** Shared launcher for the Python compiler and CPU simulator: interpreter choice, stdio, timeout and tree-wide termination. */

export interface ProcessCancellationToken {
  readonly isCancellationRequested: boolean;
  readonly onCancellationRequested?: (listener: () => void) => { dispose(): void };
}

export interface ProcessResult {
  /** Exit code; -1 when the process could not start or did not close after termination. */
  code: number | null;
  stdout: string;
  stderr: string;
  cancelled: boolean;
  timedOut: boolean;
  failure?: string;
}

const TERMINATION_GRACE_MS = 250;

export function pythonInvocation(configured?: string): { command: string; args: string[] } {
  const command = configured?.trim() || process.env.VELA_PYTHON?.trim() || (process.platform === "win32" ? "py" : "python3");
  const executable = command.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  return { command, args: executable === "py" || executable === "py.exe" ? ["-3"] : [] };
}

export function runProcess(
  command: string,
  args: string[],
  cwd: string,
  label: string,
  timeoutMs: number,
  input?: string,
  token?: ProcessCancellationToken,
): Promise<ProcessResult> {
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
          failure ??= `${label} process did not close after termination`;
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
    // Decoded as streams, so a UTF-8 character split between two chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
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
      failure = `${label} stdin failed: ${error.message}`;
      appendStderr(error.message);
      terminate();
    });
    try {
      child.stdin.end(input ?? "");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failure = `${label} stdin failed: ${message}`;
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
