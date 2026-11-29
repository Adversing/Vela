import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pythonInvocation, runProcess, type ProcessCancellationToken } from "../pythonProcess.js";
import { findPythonCommand } from "./python.js";

// A Python child starts a Python grandchild (as the CPU runner starts vvp) that rewrites `heartbeat`
// every 50 ms. Stopping only the child (the old cpuRunner behaviour) leaves the grandchild writing.
// Python rather than Node: Node puts its own children in a kill-on-close job on Windows.
const GRANDCHILD = [
  "import os, sys, time",
  "beat = 0",
  "while True:",
  "    beat += 1",
  "    with open(sys.argv[1], 'w') as out: out.write(f'{os.getpid()} {beat}')",
  "    time.sleep(0.05)",
].join("\n");
const CHILD = [
  "import subprocess, sys, time",
  `subprocess.Popen([sys.executable, '-c', ${JSON.stringify(GRANDCHILD)}, sys.argv[1]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)`,
  "while True:",
  "    time.sleep(1)",
].join("\n");
const python = findPythonCommand();

const roots: string[] = [];
const survivors: number[] = [];
afterEach(() => {
  for (const pid of survivors.splice(0)) {
    if (isAlive(pid)) process.kill(pid);
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function heartbeat(file: string): { pid: number; beat: number } | undefined {
  if (!existsSync(file)) return undefined;
  // A read can race a write and see a truncated file; that sample is skipped.
  const [pid, beat] = readFileSync(file, "utf8").split(" ").map(Number);
  return pid && beat ? { pid, beat } : undefined;
}

async function until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

async function expectTreeStopped(file: string): Promise<void> {
  let last: { pid: number; beat: number } | undefined;
  expect(await until(() => (last = heartbeat(file)) !== undefined, 1_000)).toBe(true);
  // Positive control: the grandchild really ran before the stop.
  expect(last!.beat).toBeGreaterThanOrEqual(3);
  survivors.push(last!.pid);
  expect(await until(() => !isAlive(last!.pid), 3_000), `grandchild ${last!.pid} still running`).toBe(true);
  const settled = readFileSync(file, "utf8");
  // Observation window of six heartbeat periods: absence of writes is the property under test.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(readFileSync(file, "utf8")).toBe(settled);
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "vela-process-tree-"));
  roots.push(root);
  return { root, file: join(root, "heartbeat") };
}

describe("shared Python process runner (PROMPT 3.4)", () => {
  it("terminates the whole process tree on timeout", async () => {
    const { root, file } = workspace();
    const result = await runProcess(python, ["-c", CHILD, file], root, "CPU simulator", 3_000);

    expect(result).toMatchObject({ timedOut: true, cancelled: false });
    await expectTreeStopped(file);
  }, 20_000);

  it("terminates the whole process tree on cancellation", async () => {
    const { root, file } = workspace();
    const listeners: (() => void)[] = [];
    const token: ProcessCancellationToken & { cancel(): void } = {
      isCancellationRequested: false,
      onCancellationRequested(listener) {
        listeners.push(listener);
        return { dispose: () => listeners.splice(listeners.indexOf(listener), 1) };
      },
      cancel() {
        listeners.forEach((listener) => listener());
      },
    };
    const running = runProcess(python, ["-c", CHILD, file], root, "CPU simulator", 60_000, undefined, token);
    expect(await until(() => (heartbeat(file)?.beat ?? 0) >= 3, 10_000)).toBe(true);
    token.cancel();

    expect(await running).toMatchObject({ cancelled: true, timedOut: false });
    await expectTreeStopped(file);
  }, 20_000);

  it("reports a missing interpreter as a start failure and keeps the interpreter rules", async () => {
    const { root } = workspace();
    const missing = await runProcess(join(root, "missing-python"), [], root, "CPU simulator", 5_000);
    expect(missing.code).toBe(-1);
    expect(missing.stderr).toContain("ENOENT");

    expect(pythonInvocation("py")).toEqual({ command: "py", args: ["-3"] });
    expect(pythonInvocation(" C:\\Python\\py.exe ")).toEqual({ command: "C:\\Python\\py.exe", args: ["-3"] });
    expect(pythonInvocation("/usr/bin/python3")).toEqual({ command: "/usr/bin/python3", args: [] });
  });
});
