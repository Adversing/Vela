import * as path from "node:path";
import * as vscode from "vscode";

export const VELA_TASK_TYPE = "vela";

export type VelaTaskAction = "compileCurrent" | "compileWorkspace" | "runCurrent";

export interface VelaTaskDefinition extends vscode.TaskDefinition {
  type: typeof VELA_TASK_TYPE;
  action: VelaTaskAction;
  file?: string;
}

export interface VelaTaskCommandOutcome {
  readonly exitCode: number;
  readonly cancelled?: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly message?: string;
  readonly artifacts?: readonly string[];
}

export type VelaTaskCommandExecutor = (
  command: string,
  args: readonly unknown[],
  token: vscode.CancellationToken,
) => Promise<VelaTaskCommandOutcome>;

export function resolveCommandExitCode(result: unknown, succeeded: boolean, cancelled: boolean): number {
  if (isRecord(result)) {
    for (const key of ["exitCode", "code"] as const) {
      const value = result[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        return value;
      }
    }
  }
  if (typeof result === "number" && Number.isSafeInteger(result) && result >= 0) {
    return result;
  }
  return cancelled ? 130 : succeeded ? 0 : 1;
}

interface TaskActionDetails {
  command: string;
  name: string;
  detail: string;
  build: boolean;
}

const TASK_ACTIONS: Record<VelaTaskAction, TaskActionDetails> = {
  compileCurrent: {
    command: "vela.compileCurrentFile",
    name: "Compile current file",
    detail: "Compile the active Vela source file",
    build: true,
  },
  compileWorkspace: {
    command: "vela.compileWorkspaceEntry",
    name: "Compile workspace entry",
    detail: "Compile vela.workspaceEntry for this project",
    build: true,
  },
  runCurrent: {
    command: "vela.runCurrentProgram",
    name: "Run current program",
    detail: "Compile and run the active Vela source with the configured CPU simulator",
    build: false,
  },
};

export class VelaTaskProvider implements vscode.TaskProvider {
  constructor(private readonly execute: VelaTaskCommandExecutor) {}

  provideTasks(token: vscode.CancellationToken): vscode.Task[] {
    if (token.isCancellationRequested || !vscode.workspace.isTrusted) {
      return [];
    }

    const tasks = [
      createTask({ type: VELA_TASK_TYPE, action: "compileCurrent" }, vscode.TaskScope.Workspace, this.execute),
      createTask({ type: VELA_TASK_TYPE, action: "runCurrent" }, vscode.TaskScope.Workspace, this.execute),
    ];
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      tasks.push(createTask(
        { type: VELA_TASK_TYPE, action: "compileWorkspace" },
        vscode.TaskScope.Workspace,
        this.execute,
      ));
    } else {
      for (const folder of folders) {
        tasks.push(createTask(
          { type: VELA_TASK_TYPE, action: "compileWorkspace" },
          folder,
          this.execute,
          folders.length > 1 ? `Compile workspace entry (${folder.name})` : undefined,
        ));
      }
    }
    return tasks;
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    if (!vscode.workspace.isTrusted) {
      return undefined;
    }
    const definition = normalizeDefinition(task.definition);
    if (!definition) {
      return undefined;
    }
    return createTask(definition, task.scope ?? vscode.TaskScope.Workspace, this.execute, task.name);
  }
}

function createTask(
  definition: VelaTaskDefinition,
  scope: vscode.WorkspaceFolder | vscode.TaskScope,
  execute: VelaTaskCommandExecutor,
  name?: string,
): vscode.Task {
  const details = TASK_ACTIONS[definition.action];
  const task = new vscode.Task(
    definition,
    scope,
    name ?? details.name,
    "Vela",
    new vscode.CustomExecution(async () => new VelaCommandTerminal(definition, scope, execute)),
    [],
  );
  task.detail = details.detail;
  if (details.build) {
    task.group = vscode.TaskGroup.Build;
  }
  task.presentationOptions = {
    reveal: vscode.TaskRevealKind.Always,
    panel: vscode.TaskPanelKind.Shared,
    clear: true,
  };
  return task;
}

export class VelaCommandTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number>();
  private readonly cancellation = new vscode.CancellationTokenSource();
  private opened = false;
  private closedByHost = false;
  private finished = false;
  private disposed = false;

  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;

  constructor(
    private readonly definition: VelaTaskDefinition,
    private readonly scope: vscode.WorkspaceFolder | vscode.TaskScope,
    private readonly executeCommand: VelaTaskCommandExecutor,
  ) {}

  open(): void {
    if (this.opened || this.finished || this.closedByHost) {
      return;
    }
    this.opened = true;
    void this.execute();
  }

  close(): void {
    if (this.finished || this.closedByHost) {
      return;
    }
    this.closedByHost = true;
    this.cancellation.cancel();
    this.disposeResources();
  }

  private async execute(): Promise<void> {
    const details = TASK_ACTIONS[this.definition.action];
    this.write(`${details.name}...`);
    try {
      const args = taskCommandArguments(this.definition, this.scope);
      const outcome = await this.executeCommand(details.command, args, this.cancellation.token);
      if (this.closedByHost) {
        return;
      }
      this.writeOutcome(outcome);
      this.finish(outcome.exitCode);
    } catch (error) {
      if (this.closedByHost) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.write(`Vela task failed: ${message}`);
      this.finish(1);
    }
  }

  private write(message: string): void {
    if (!this.finished && !this.closedByHost && message.length > 0) {
      this.writeEmitter.fire(`${terminalLines(message)}\r\n`);
    }
  }

  private writeOutcome(outcome: VelaTaskCommandOutcome): void {
    if (outcome.stdout?.trim()) {
      this.write(`stdout:\n${outcome.stdout.trimEnd()}`);
    }
    if (outcome.stderr?.trim()) {
      this.write(`stderr:\n${outcome.stderr.trimEnd()}`);
    }
    for (const artifact of outcome.artifacts ?? []) {
      this.write(`Output: ${artifact}`);
    }
    if (outcome.message) {
      this.write(outcome.message);
    } else if (outcome.cancelled) {
      this.write("Vela command cancelled.");
    } else if (outcome.exitCode === 0) {
      this.write("Vela command completed.");
    } else {
      this.write(`Vela command failed with exit code ${outcome.exitCode}.`);
    }
  }

  private finish(code: number): void {
    if (this.finished || this.closedByHost) {
      return;
    }
    this.finished = true;
    this.closeEmitter.fire(code);
    this.disposeResources();
  }

  private disposeResources(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancellation.dispose();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }
}

function terminalLines(value: string): string {
  return value.replace(/\r?\n/gu, "\r\n");
}

function taskCommandArguments(
  definition: VelaTaskDefinition,
  scope: vscode.WorkspaceFolder | vscode.TaskScope,
): unknown[] {
  if (definition.action === "compileWorkspace") {
    return isWorkspaceFolder(scope) ? [{ uri: scope.uri.toString() }] : [];
  }
  if (!definition.file?.trim()) {
    return [];
  }
  return [taskFileUri(definition.file.trim(), scope).toString()];
}

function taskFileUri(file: string, scope: vscode.WorkspaceFolder | vscode.TaskScope): vscode.Uri {
  if (path.isAbsolute(file)) {
    return vscode.Uri.file(file);
  }
  if (/^[A-Za-z][A-Za-z\d+.-]*:/u.test(file)) {
    const uri = vscode.Uri.parse(file, true);
    if (uri.scheme !== "file") {
      throw new Error(`Vela task files must use the file scheme: ${file}`);
    }
    return uri;
  }
  if (isWorkspaceFolder(scope)) {
    return workspaceRelativeFileUri(file, scope);
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 1) {
    return workspaceRelativeFileUri(file, folders[0]);
  }
  throw new Error("A relative Vela task file requires a workspace-folder task scope.");
}

function workspaceRelativeFileUri(file: string, folder: vscode.WorkspaceFolder): vscode.Uri {
  const candidate = vscode.Uri.joinPath(folder.uri, file);
  const relative = path.relative(path.resolve(folder.uri.fsPath), path.resolve(candidate.fsPath));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Relative Vela task files must stay inside ${folder.name}: ${file}`);
  }
  return candidate;
}

function normalizeDefinition(definition: vscode.TaskDefinition): VelaTaskDefinition | undefined {
  if (definition.type !== VELA_TASK_TYPE || !isVelaTaskAction(definition.action)) {
    return undefined;
  }
  return definition as VelaTaskDefinition;
}

function isVelaTaskAction(value: unknown): value is VelaTaskAction {
  return typeof value === "string" && value in TASK_ACTIONS;
}

function isWorkspaceFolder(value: vscode.WorkspaceFolder | vscode.TaskScope): value is vscode.WorkspaceFolder {
  return typeof value === "object" && value !== null && "uri" in value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
