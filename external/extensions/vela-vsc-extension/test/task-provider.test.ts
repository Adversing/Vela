import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => {
  class EventEmitter<T> {
    readonly listeners = new Set<(value: T) => void>();
    readonly event = (listener: (value: T) => void): { dispose(): void } => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    readonly fire = vi.fn((value: T) => {
      for (const listener of [...this.listeners]) {
        listener(value);
      }
    });
    readonly dispose = vi.fn(() => this.listeners.clear());

    constructor() {
      emitters.push(this as EventEmitter<unknown>);
    }
  }

  class CancellationTokenSource {
    private cancelled = false;
    private readonly listeners = new Set<() => void>();
    readonly token: {
      readonly isCancellationRequested: boolean;
      onCancellationRequested(listener: () => void): { dispose(): void };
    };
    readonly cancel = vi.fn(() => {
      if (this.cancelled) {
        return;
      }
      this.cancelled = true;
      for (const listener of [...this.listeners]) {
        listener();
      }
    });
    readonly dispose = vi.fn(() => this.listeners.clear());

    constructor() {
      const source = this;
      this.token = {
        get isCancellationRequested(): boolean {
          return source.cancelled;
        },
        onCancellationRequested: (listener: () => void): { dispose(): void } => {
          source.listeners.add(listener);
          return { dispose: () => source.listeners.delete(listener) };
        },
      };
      sources.push(this);
    }
  }

  class CustomExecution {
    constructor(readonly callback: () => Promise<unknown>) {}
  }

  class Task {
    detail: string | undefined;
    group: unknown;
    presentationOptions: unknown;
    constructor(
      readonly definition: Record<string, unknown>,
      readonly scope: unknown,
      readonly name: string,
      readonly source: string,
      readonly execution: CustomExecution,
      readonly problemMatchers: readonly string[],
    ) {}
  }

  const sources: CancellationTokenSource[] = [];
  const emitters: Array<EventEmitter<unknown>> = [];
  const workspace = {
    isTrusted: true,
    workspaceFolders: undefined as undefined | unknown[],
  };
  return {
    EventEmitter,
    CancellationTokenSource,
    CustomExecution,
    Task,
    sources,
    emitters,
    workspace,
    api: {
      EventEmitter,
      CancellationTokenSource,
      CustomExecution,
      Task,
      workspace,
      TaskScope: { Workspace: 1 },
      TaskGroup: { Build: { id: "build" } },
      TaskRevealKind: { Always: 1 },
      TaskPanelKind: { Shared: 1 },
      Uri: {},
    },
  };
});

vi.mock("vscode", () => vscodeMock.api);

import {
  VelaCommandTerminal,
  resolveCommandExitCode,
  VelaTaskCommandOutcome,
  VelaTaskProvider,
} from "../src/tasks";

const root = resolve(process.cwd());
const source = readFileSync(join(root, "src", "tasks.ts"), "utf8");

describe("Vela TaskProvider", () => {
  beforeEach(() => {
    vscodeMock.workspace.isTrusted = true;
    vscodeMock.workspace.workspaceFolders = undefined;
    vscodeMock.sources.splice(0);
    vscodeMock.emitters.splice(0);
  });

  it("provides all actions only in a trusted workspace", () => {
    const provider = new VelaTaskProvider(vi.fn());
    const token = { isCancellationRequested: false } as never;
    const tasks = provider.provideTasks(token);
    expect(tasks.map((task) => task.definition.action)).toEqual([
      "compileCurrent",
      "runCurrent",
      "compileWorkspace",
    ]);

    vscodeMock.workspace.isTrusted = false;
    expect(provider.provideTasks(token)).toEqual([]);
    expect(provider.resolveTask(tasks[0])).toBeUndefined();
  });

  it("prints structured output and closes with the exact command exit code", async () => {
    expect(resolveCommandExitCode({ exitCode: 17 }, false, false)).toBe(17);
    expect(resolveCommandExitCode({ code: 23 }, false, false)).toBe(23);
    expect(resolveCommandExitCode({ cancelled: true }, false, true)).toBe(130);
    const result = deferred<VelaTaskCommandOutcome>();
    const execute = vi.fn(() => result.promise);
    const terminal = new VelaCommandTerminal(
      { type: "vela", action: "runCurrent" },
      1,
      execute,
    );
    const writes: string[] = [];
    const closes: number[] = [];
    terminal.onDidWrite((value) => writes.push(value));
    terminal.onDidClose((value) => closes.push(value));

    terminal.open();
    result.resolve({
      exitCode: 17,
      stdout: "program output\nsecond line",
      stderr: "simulator warning",
      message: "Simulator exited with code 17.",
      artifacts: ["C:\\repo with spaces\\main.de1"],
    });
    await vi.waitFor(() => expect(closes).toEqual([17]));

    expect(writes.join("")).toContain("program output\r\nsecond line");
    expect(writes.join("")).toContain("simulator warning");
    expect(writes.join("")).toContain("C:\\repo with spaces\\main.de1");
    expect(writes.join("")).toContain("Simulator exited with code 17.");
    expect(vscodeMock.sources[0].dispose).toHaveBeenCalledTimes(1);
    expect(vscodeMock.emitters).toHaveLength(2);
    for (const emitter of vscodeMock.emitters) {
      expect(emitter.dispose).toHaveBeenCalledTimes(1);
    }
  });

  it("cancels the executor token when the task terminal is closed and disposes once", async () => {
    let observedCancellation = false;
    const execute = vi.fn(async (_command, _args, token): Promise<VelaTaskCommandOutcome> => {
      await new Promise<void>((resolvePromise) => {
        if (token.isCancellationRequested) {
          observedCancellation = true;
          resolvePromise();
          return;
        }
        token.onCancellationRequested(() => {
          observedCancellation = true;
          resolvePromise();
        });
      });
      return { exitCode: 130, cancelled: true };
    });
    const terminal = new VelaCommandTerminal(
      { type: "vela", action: "compileCurrent" },
      1,
      execute,
    );

    terminal.open();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    terminal.close();
    terminal.close();
    await vi.waitFor(() => expect(observedCancellation).toBe(true));

    expect(vscodeMock.sources[0].cancel).toHaveBeenCalledTimes(1);
    expect(vscodeMock.sources[0].dispose).toHaveBeenCalledTimes(1);
    for (const emitter of vscodeMock.emitters) {
      expect(emitter.dispose).toHaveBeenCalledTimes(1);
    }
  });

  it("uses CustomExecution and validates workspace-relative task files", () => {
    expect(source).toContain("new vscode.CustomExecution");
    expect(source).not.toContain("ShellExecution");
    expect(source).not.toContain("ProcessExecution");
    expect(source).toContain("path.relative(path.resolve(folder.uri.fsPath), path.resolve(candidate.fsPath))");
    expect(source).toContain("Relative Vela task files must stay inside");
    expect(source).toContain('uri.scheme !== "file"');
  });
});

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}
