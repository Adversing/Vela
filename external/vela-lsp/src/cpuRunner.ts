import { existsSync } from "node:fs";
import { pythonInvocation, runProcess, type ProcessCancellationToken } from "./pythonProcess.js";

export interface CpuRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
  cancelled?: boolean;
}

/**
 * Runs a compiled `.de1` on the RTL simulator of a CPU checkout (`cpuRoot` contains
 * `src/cpu/simulation/runner.py`). The output keeps the format of the CPU's local `run.py`.
 */
export async function runCpuSimulator(
  cpuRoot: string,
  assemblyPath: string,
  timeoutMs = 60_000,
  token?: ProcessCancellationToken,
  pythonCommand?: string,
): Promise<CpuRunResult> {
  if (!existsSync(assemblyPath)) {
    return { ok: false, stdout: "", stderr: "", error: `compiled assembly file not found: ${assemblyPath}` };
  }
  const python = pythonInvocation(pythonCommand);
  const result = await runProcess(python.command, [...python.args, "-c", simulateScript(), assemblyPath], cpuRoot, "CPU simulator", timeoutMs, undefined, token);
  return {
    ok: result.code === 0 && !result.cancelled && !result.timedOut && !result.failure,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.cancelled
      ? "CPU simulator cancelled"
      : result.timedOut
        ? `CPU simulator timed out after ${timeoutMs}ms`
        : result.failure
          ? result.failure
          : result.code === 0
            ? undefined
            : result.code === -1
              ? `could not start Python command '${python.command}'; set vela.pythonPath to a compatible Python interpreter`
              : `CPU simulator exited with code ${result.code}`,
    cancelled: result.cancelled,
  };
}

function simulateScript(): string {
  return [
    "import sys",
    "from pathlib import Path",
    "sys.stdout.reconfigure(encoding='utf-8')",
    "sys.stderr.reconfigure(encoding='utf-8')",
    "path = sys.argv[1]",
    "try:",
    "    from src.cpu.simulation.runner import run_snapshot",
    "    program = Path(path).read_text(encoding='utf-8')",
    "    print(f'--- Running {path} ---', flush=True)",
    "    snapshot = run_snapshot(program, mem_start=0, mem_end=128)",
    "except Exception as error:",
    "    print(f'Error: {error}', file=sys.stderr)",
    "    sys.exit(1)",
    "print('Simulation Finished!')",
    "print('\\nRegisters:')",
    "for reg, val in snapshot.get('registers', {}).items():",
    "    print(f\"  {reg}: {val['dec']}\")",
    "print('\\nLogs:')",
    "log = snapshot.get('log', '')",
    "for line in (log.splitlines() if isinstance(log, str) else list(log)):",
    "    print('  ' + line)",
  ].join("\n");
}
