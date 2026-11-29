import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePythonRuntime } from "../src/runtime";

// PROMPT 3.4 acceptance against the real CPU: the packaged LSP runners, Icarus/vvp, no run.py.
const root = resolve(process.cwd());
const cpuRoot = resolve(root, "..", "..", "..", "..", "CPU");
const velaRoot = resolve(root, "..", "..", "..");
// The PROMPT 3.4 repro program.
const NON_TERMINATING = "module app { I16 main() { I16 x = 0; while (x < 1) { x = 0; } ret 0; } }";

interface Token {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}
interface CompileResult { ok: boolean; output: string; stderr: string; error?: string }
interface CpuResult { ok: boolean; stdout: string; stderr: string; error?: string; cancelled?: boolean }
type RunCompiler = (inputPath: string, outputPath: string, projectRoot: string, compilerRoot: string, sourceText?: string, token?: Token, options?: { pythonCommand?: string }) => Promise<CompileResult>;
type RunCpu = (cpuRoot: string, assemblyPath: string, timeoutMs?: number, token?: Token, pythonCommand?: string) => Promise<CpuResult>;

let runCompiler: RunCompiler;
let runCpuSimulator: RunCpu;
let python: string;
const temporaryRoots: string[] = [];

beforeAll(async () => {
  const moduleUrl = (path: string) => pathToFileURL(join(root, "ext", "vela-lsp", "dist", path)).href;
  ({ runCompiler } = await import(moduleUrl("compilerRunner.js")) as { runCompiler: RunCompiler });
  ({ runCpuSimulator } = await import(moduleUrl("cpuRunner.js")) as { runCpuSimulator: RunCpu });
  const runtime = await resolvePythonRuntime({ projectRoot: root, minimumVersion: [3, 13] });
  expect(runtime.command, runtime.error).toBeTruthy();
  python = runtime.command!;
  expect(existsSync(join(cpuRoot, "src", "cpu", "simulation", "runner.py")), "sibling CPU checkout must be available").toBe(true);
});

afterAll(() => {
  for (const directory of temporaryRoots.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporary(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryRoots.push(directory);
  return directory;
}

async function compile(directory: string, source: string): Promise<string> {
  const sourcePath = join(directory, "main.vl");
  const output = join(directory, "main.de1");
  const result = await runCompiler(sourcePath, output, directory, root, source, undefined, { pythonCommand: python });
  expect(result.ok, result.stderr || result.error).toBe(true);
  return result.output;
}

function vvpPids(): Set<number> {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const listing = execFileSync(join(systemRoot, "System32", "tasklist.exe"), ["/FI", "IMAGENAME eq vvp.exe", "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    return new Set([...listing.matchAll(/^"vvp\.exe","(\d+)"/gimu)].map((match) => Number(match[1])));
  }
  const listing = execFileSync("ps", ["-A", "-o", "pid=,comm="], { encoding: "utf8" });
  return new Set(listing.split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter(([, command]) => command !== undefined && basename(command) === "vvp")
    .map(([pid]) => Number(pid)));
}

function killPids(pids: Iterable<number>): void {
  for (const pid of pids) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    } else {
      try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  }
}

/** Runs `body` while recording every vvp started after the call, then checks that none survives it. */
async function expectNoSurvivingVvp<T>(body: (started: Set<number>) => Promise<T>): Promise<T> {
  const before = vvpPids();
  const started = new Set<number>();
  const watcher = setInterval(() => vvpPids().forEach((pid) => before.has(pid) || started.add(pid)), 200);
  try {
    const result = await body(started);
    clearInterval(watcher);
    // Positive control: the simulator really reached vvp before it was stopped.
    expect(started.size, "no vvp started during the run").toBeGreaterThan(0);
    const deadline = Date.now() + 2_000;
    let alive = [...started].filter((pid) => vvpPids().has(pid));
    while (alive.length > 0 && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      alive = [...started].filter((pid) => vvpPids().has(pid));
    }
    expect(alive, "vvp processes left running").toEqual([]);
    return result;
  } finally {
    clearInterval(watcher);
    killPids([...started].filter((pid) => vvpPids().has(pid)));
  }
}

describe("Run Current Program on the real CPU", () => {
  it("prints R0: 42 for examples/hello.vl from a dotted directory with a CPU checkout that has no run.py", async () => {
    const cleanCpu = temporary("vela-cpu-without-run-py-");
    for (const part of ["src", "hdl", "pyproject.toml"]) {
      cpSync(join(cpuRoot, part), join(cleanCpu, part), { recursive: true, filter: (path) => basename(path) !== "__pycache__" });
    }
    expect(existsSync(join(cleanCpu, "run.py"))).toBe(false);
    const directory = join(temporary("vela-run-"), "mario.rossi", "hello.v1");
    mkdirSync(directory, { recursive: true });
    const assembly = await compile(directory, readFileSync(join(velaRoot, "examples", "hello.vl"), "utf8"));

    const result = await runCpuSimulator(cleanCpu, assembly, 60_000, undefined, python);

    expect(result.error, result.stderr).toBeUndefined();
    const stdout = result.stdout.replace(/\r\n/gu, "\n");
    expect(stdout.startsWith(`--- Running ${assembly} ---\nSimulation Finished!\n\nRegisters:\n`), stdout).toBe(true);
    expect(stdout).toMatch(/^Registers:\n(?: {2}\S+: \S+\n)+\nLogs:\n(?: {2}.*\n)*$/mu);
    expect(stdout).toMatch(/^ {2}R0: 42$/mu);
  }, 120_000);

  it("times out a program that never terminates and leaves no vvp running", async () => {
    const assembly = await compile(temporary("vela-run-forever-"), NON_TERMINATING);
    const result = await expectNoSurvivingVvp(() => runCpuSimulator(cpuRoot, assembly, 8_000, undefined, python));

    expect(result).toMatchObject({ ok: false, error: "CPU simulator timed out after 8000ms" });
  }, 120_000);

  it("cancels a program that never terminates and leaves no vvp running", async () => {
    const assembly = await compile(temporary("vela-run-cancel-"), NON_TERMINATING);
    const result = await expectNoSurvivingVvp(async (started) => {
      const listeners: (() => void)[] = [];
      const token: Token = {
        isCancellationRequested: false,
        onCancellationRequested(listener) {
          listeners.push(listener);
          return { dispose: () => listeners.splice(listeners.indexOf(listener), 1) };
        },
      };
      const running = runCpuSimulator(cpuRoot, assembly, 60_000, token, python);
      const cancelOnVvp = setInterval(() => {
        if (started.size > 0) {
          clearInterval(cancelOnVvp);
          listeners.forEach((listener) => listener());
        }
      }, 100);
      try {
        return await running;
      } finally {
        clearInterval(cancelOnVvp);
      }
    });

    expect(result).toMatchObject({ ok: false, cancelled: true, error: "CPU simulator cancelled" });
  }, 120_000);
});
