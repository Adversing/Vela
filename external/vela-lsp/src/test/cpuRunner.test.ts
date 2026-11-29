import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCpuSimulator } from "../cpuRunner.js";
import { findPythonCommand } from "./python.js";

// A CPU checkout reduced to the public API the runner imports: src/cpu/simulation/runner.py.
function fakeCpuRoot(runner: string): string {
  const root = mkdtempSync(join(tmpdir(), "vela-lsp-cpu-runner-"));
  roots.push(root);
  mkdirSync(join(root, "src", "cpu", "simulation"), { recursive: true });
  writeFileSync(join(root, "src", "cpu", "simulation", "runner.py"), runner);
  return root;
}

function program(directory: string): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "program.de1");
  writeFileSync(path, "HLT\n");
  return path;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});
const python = findPythonCommand();

describe("CPU simulator runner", () => {
  it("times out simulator processes and releases the working directory", async () => {
    const cpuRoot = fakeCpuRoot("import time\ntime.sleep(30)\n");
    const result = await runCpuSimulator(cpuRoot, program(cpuRoot), 100, undefined, python);

    expect(result).toMatchObject({ ok: false, cancelled: false, error: "CPU simulator timed out after 100ms" });
  });

  it("calls run_snapshot without run.py and prints the run.py format, even under a dotted directory", async () => {
    const cpuRoot = fakeCpuRoot([
      "def run_snapshot(program_text, mem_start=0, mem_end=255):",
      "    assert (mem_start, mem_end) == (0, 128), (mem_start, mem_end)",
      "    return {'registers': {'R0': {'dec': 42, 'hex': '0x2A'}, 'R1': {'dec': -1}}, 'log': 'first\\nprogram ' + program_text.strip()}",
    ].join("\n"));
    const assembly = program(join(cpuRoot, "mario.rossi", "out.v2"));
    const result = await runCpuSimulator(cpuRoot, assembly, 30_000, undefined, python);

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.stdout.replace(/\r\n/gu, "\n")).toBe([
      `--- Running ${assembly} ---`,
      "Simulation Finished!",
      "",
      "Registers:",
      "  R0: 42",
      "  R1: -1",
      "",
      "Logs:",
      "  first",
      "  program HLT",
      "",
    ].join("\n"));
  });

  it("reports simulator failures as 'Error: <message>' on stderr with a nonzero exit", async () => {
    const cpuRoot = fakeCpuRoot("def run_snapshot(program_text, mem_start=0, mem_end=255):\n    raise ValueError('program does not fit')\n");
    const result = await runCpuSimulator(cpuRoot, program(cpuRoot), 30_000, undefined, python);

    expect(result).toMatchObject({ ok: false, error: "CPU simulator exited with code 1" });
    expect(result.stderr.trim()).toBe("Error: program does not fit");

    const notACheckout = mkdtempSync(join(tmpdir(), "vela-lsp-cpu-runner-"));
    roots.push(notACheckout);
    const missingApi = await runCpuSimulator(notACheckout, program(notACheckout), 30_000, undefined, python);
    expect(missingApi).toMatchObject({ ok: false, error: "CPU simulator exited with code 1" });
    expect(missingApi.stderr.trim()).toBe("Error: No module named 'src'");
  });

  it("rejects a missing assembly file before starting Python", async () => {
    const cpuRoot = fakeCpuRoot("raise SystemExit(3)\n");
    const missing = join(cpuRoot, "missing.de1");
    expect(await runCpuSimulator(cpuRoot, missing, 30_000, undefined, python)).toEqual({
      ok: false, stdout: "", stderr: "", error: `compiled assembly file not found: ${missing}`,
    });
  });
});
