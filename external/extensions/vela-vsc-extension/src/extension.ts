import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  State as LanguageClientState,
  TransportKind,
} from "vscode-languageclient/node";
import {
  buildVelaCommandContext,
  probePython,
  probeExecutable,
  ExecutableProbeResult,
  PythonMinimumVersion,
  PythonProbeResult,
  PythonRuntimeProbeCache,
  PythonResolution,
  ResolvedRuntimePaths,
  resolvePythonRuntime,
  resolveRuntimePaths,
  VelaCommandContext,
} from "./runtime";
import { ClientLifecycle, ClientLifecycleState, ManagedClientBundle } from "./client-lifecycle";
import { isCancellationFailure, withForwardedCancellation } from "./cancellation";
import { registerRecoveryCommand, suppressDynamicRecoveryCommand } from "./command-recovery";
import { SuccessfulProbeCache } from "./probe-cache";
import {
  VELA_TASK_TYPE,
  resolveCommandExitCode,
  VelaTaskCommandOutcome,
  VelaTaskProvider,
} from "./tasks";
import { workspaceExecutionDecision } from "./workspace-trust";

type CommandResult = Record<string, unknown> | unknown[] | string | number | boolean | null | undefined;

interface CommandExecutionOptions {
  readonly openAssembly?: boolean;
  readonly showOutput?: boolean;
  readonly cancellationToken?: vscode.CancellationToken;
}

interface CommandExecutionOutcome {
  readonly succeeded: boolean;
  readonly cancelled: boolean;
  readonly exitCode: number;
  readonly result?: CommandResult;
  readonly error?: string;
}

let clientLifecycle: ClientLifecycle<LanguageClient> | undefined;
let clientEnsureAttempt: Promise<boolean> | undefined;
let clientStopAttempt: Promise<void> | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
let output: vscode.LogOutputChannel | undefined;
const pythonProbeCache = new PythonRuntimeProbeCache();
const executableProbeCache = new SuccessfulProbeCache<string, ExecutableProbeResult>((result) => result.available);
let languageServerState = LanguageClientState.Stopped;
let statusBar: vscode.StatusBarItem | undefined;
let statusRefreshGeneration = 0;
let statusSnapshot: StatusSnapshot | undefined;
const CPU_MINIMUM_PYTHON_VERSION: PythonMinimumVersion = [3, 13];
const CPU_TOOL_COMMANDS = ["iverilog", "vvp"] as const;

interface ResolvedResourceRuntime {
  paths: ResolvedRuntimePaths;
  python: PythonResolution;
  cpuSimulatorPath?: string;
}

interface StatusSnapshot {
  lsp: LanguageClientState;
  resource?: vscode.Uri;
  runtime?: ResolvedResourceRuntime;
  runtimeError?: string;
  executionRestricted?: boolean;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionContext = context;
  output = vscode.window.createOutputChannel("Vela", { log: true });

  context.subscriptions.push(output);
  registerExtensionUi(context);
  context.subscriptions.push(registerRecoveryCommand(vscode.commands, () => restartClient()));
  context.subscriptions.push(vscode.tasks.registerTaskProvider(
    VELA_TASK_TYPE,
    new VelaTaskProvider(executeTaskCommand),
  ));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("vela.pythonPath")
      || event.affectsConfiguration("python.defaultInterpreterPath")
      || event.affectsConfiguration("python.pythonPath")) {
      pythonProbeCache.clear();
    }
    if (event.affectsConfiguration("vela") || event.affectsConfiguration("python")) {
      void refreshStatusBar();
    }
  }));
  registerVirtualLanguageAssignment(context);

  await startClient();
}

export async function deactivate(): Promise<void> {
  await stopClient();
  output?.dispose();
  output = undefined;
  statusBar = undefined;
  statusSnapshot = undefined;
  extensionContext = undefined;
}

async function startClient(): Promise<boolean> {
  if (clientStopAttempt) {
    await clientStopAttempt;
  }
  if (clientLifecycle?.runningClient) {
    return true;
  }
  if (!extensionContext || !output) {
    return false;
  }

  const serverModule = extensionContext.asAbsolutePath(path.join("ext", "vela-lsp", "dist", "server.js"));
  if (!fs.existsSync(serverModule)) {
    await stopClient();
    setLanguageServerState(LanguageClientState.StartFailed);
    reportMissingServer(serverModule);
    return false;
  }

  if (clientEnsureAttempt) {
    return clientEnsureAttempt;
  }

  const lifecycle = clientLifecycle ??= createClientLifecycle();
  const attempt = lifecycle.ensureRunning()
    .then(() => {
      output?.appendLine("Vela language server is running.");
      return true;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      output?.appendLine(`Failed to start Vela language server: ${message}`);
      vscode.window.showErrorMessage(`Vela language server failed to start: ${message}`);
      setLanguageServerState(LanguageClientState.StartFailed);
      return false;
    });
  clientEnsureAttempt = attempt;
  try {
    return await attempt;
  } finally {
    if (clientEnsureAttempt === attempt) {
      clientEnsureAttempt = undefined;
    }
  }
}

async function stopClient(): Promise<void> {
  if (clientStopAttempt) {
    return clientStopAttempt;
  }
  const lifecycle = clientLifecycle;
  const operation = (async () => {
    if (lifecycle) {
      try {
        await lifecycle.stop();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output?.appendLine(`Failed to stop Vela language server cleanly: ${message}`);
      }
    }
    if (clientLifecycle === lifecycle) {
      clientLifecycle = undefined;
    }
    clientEnsureAttempt = undefined;
    setLanguageServerState(LanguageClientState.Stopped);
  })();
  clientStopAttempt = operation;
  try {
    await operation;
  } finally {
    if (clientStopAttempt === operation) {
      clientStopAttempt = undefined;
    }
  }
}

function createClientLifecycle(): ClientLifecycle<LanguageClient> {
  return new ClientLifecycle<LanguageClient>({
    create: createLanguageClient,
    state: (managedClient) => lifecycleState(managedClient.state),
    start: (managedClient) => managedClient.start(),
    stop: (managedClient) => managedClient.stop(),
    dispose: (managedClient) => managedClient.dispose(),
    forceDispose: (managedClient) => {
      const process = managedClient.serverProcess;
      if (process && process.exitCode === null && process.signalCode === null) {
        process.kill();
      }
    },
    onDidChangeState: (managedClient, listener) => managedClient.onDidChangeState((event) => {
      listener(lifecycleState(event.newState));
    }),
    onStateChanged: (state) => setLanguageServerState(languageClientState(state)),
  });
}

function createLanguageClient(): ManagedClientBundle<LanguageClient> {
  const context = extensionContext;
  const channel = output;
  if (!context || !channel) {
    throw new Error("The Vela extension is not active.");
  }
  const serverModule = context.asAbsolutePath(path.join("ext", "vela-lsp", "dist", "server.js"));
  if (!fs.existsSync(serverModule)) {
    throw new Error(`Vela language server was not found at ${serverModule}.`);
  }
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.stdio },
    debug: {
      module: serverModule,
      transport: TransportKind.stdio,
      options: { execArgv: ["--nolazy", "--inspect=6009"] },
    },
  };
  const fileWatcher = vscode.workspace.createFileSystemWatcher("**/*.vl");
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { language: "vela", scheme: "file" },
      { language: "vela", scheme: "vela-stdlib" },
      { language: "vela", scheme: "vela-builtin" },
    ],
    synchronize: { configurationSection: "vela", fileEvents: fileWatcher },
    outputChannel: channel,
    middleware: {
      executeCommand: (command, args, next) => executeVelaCommand(command, args, next),
    },
  };
  try {
    const managedClient = new LanguageClient("vela", "Vela", serverOptions, clientOptions);
    managedClient.registerProposedFeatures();
    suppressDynamicRecoveryCommand(managedClient.getFeature("workspace/executeCommand"));
    return { client: managedClient, disposables: [fileWatcher] };
  } catch (error) {
    fileWatcher.dispose();
    throw error;
  }
}

function lifecycleState(state: LanguageClientState): ClientLifecycleState {
  switch (state) {
    case LanguageClientState.Running:
      return "running";
    case LanguageClientState.Starting:
      return "starting";
    case LanguageClientState.StartFailed:
      return "startFailed";
    default:
      return "stopped";
  }
}

function languageClientState(state: ClientLifecycleState): LanguageClientState {
  switch (state) {
    case "running":
      return LanguageClientState.Running;
    case "starting":
      return LanguageClientState.Starting;
    case "startFailed":
      return LanguageClientState.StartFailed;
    default:
      return LanguageClientState.Stopped;
  }
}

async function restartClient(): Promise<void> {
  output?.appendLine("Restarting Vela language server.");
  await stopClient();
  const started = await startClient();
  if (started) {
    vscode.window.showInformationMessage("Vela language server restarted.");
  }
}

function executeVelaCommand(command: string, args: unknown[], next: (command: string, args: unknown[]) => vscode.ProviderResult<unknown>): vscode.ProviderResult<unknown> {
  switch (command) {
    case "vela.compileCurrentFile":
      return commandSucceeded(runCurrentFileCommand("vela.compileCurrentFile", "Compiling Vela file", {}, args));
    case "vela.compileWorkspaceEntry":
      return commandSucceeded(runWorkspaceEntryCommand(args));
    case "vela.showAssembly":
      return commandSucceeded(runCurrentFileCommand("vela.showAssembly", "Generating Vela assembly", { openAssembly: true }, args));
    case "vela.runCurrentProgram":
      return commandSucceeded(runCurrentFileCommand("vela.runCurrentProgram", "Running Vela program", {}, args));
    case "vela.dumpSymbolIndex":
      return commandSucceeded(runServerCommand("vela.dumpSymbolIndex", args, "Dumping Vela symbol index", { showOutput: true }));
    default:
      return next(command, args);
  }
}

async function runCurrentFileCommand(
  command: string,
  title: string,
  options: CommandExecutionOptions = {},
  args: unknown[] = [],
): Promise<CommandExecutionOutcome> {
  const trustFailure = workspaceTrustFailure();
  if (trustFailure) {
    return trustFailure;
  }
  if (options.cancellationToken?.isCancellationRequested) {
    return cancelledCommandOutcome();
  }
  const uri = commandArgumentUri(args[0]) ?? activeVelaFileUri();
  if (!uri) {
    return failedCommandOutcome("No active local Vela file was selected.");
  }
  if (uri.scheme !== "file" || !uri.fsPath.toLowerCase().endsWith(".vl")) {
    const message = "Select a local .vl file before running this Vela command.";
    reportCommandConfigurationError(message);
    return failedCommandOutcome(message);
  }

  if (command === "vela.runCurrentProgram" && !await ensureCpuToolchain()) {
    return failedCommandOutcome("The CPU simulator toolchain is unavailable.");
  }
  if (options.cancellationToken?.isCancellationRequested) {
    return cancelledCommandOutcome();
  }

  const minimumPythonVersion = command === "vela.runCurrentProgram"
    ? CPU_MINIMUM_PYTHON_VERSION
    : undefined;
  const commandContext = await createCommandContext(uri, true, minimumPythonVersion);
  if (!commandContext) {
    return failedCommandOutcome("The Vela runtime configuration is invalid.");
  }
  return runServerCommand(command, [commandContext], title, options);
}

async function runWorkspaceEntryCommand(
  args: unknown[],
  options: CommandExecutionOptions = {},
): Promise<CommandExecutionOutcome> {
  const trustFailure = workspaceTrustFailure();
  if (trustFailure) {
    return trustFailure;
  }
  if (options.cancellationToken?.isCancellationRequested) {
    return cancelledCommandOutcome();
  }
  const resource = await workspaceCommandResource(args[0]);
  if (!resource) {
    return failedCommandOutcome("No Vela workspace entry resource was selected.");
  }
  const commandContext = await createCommandContext(resource, false);
  if (!commandContext) {
    return failedCommandOutcome("The Vela runtime configuration is invalid.");
  }

  const argumentEntry = workspaceEntryArgument(args[0]);
  if (argumentEntry) {
    commandContext.workspaceEntry = argumentEntry;
  }
  if (!commandContext.workspaceEntry) {
    const message = "Set vela.workspaceEntry for this workspace folder before compiling the workspace entry.";
    reportCommandConfigurationError(message);
    return failedCommandOutcome(message);
  }
  return runServerCommand(
    "vela.compileWorkspaceEntry",
    [commandContext],
    "Compiling Vela workspace entry",
    options,
  );
}

async function runServerCommand(
  command: string,
  args: unknown[],
  title: string,
  options: CommandExecutionOptions = {},
): Promise<CommandExecutionOutcome> {
  if (!await ensureClient()) {
    return failedCommandOutcome("The Vela language server is unavailable.");
  }

  let result: CommandResult;
  let requestToken: vscode.CancellationToken | undefined;
  try {
    result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title,
        cancellable: true,
      },
      async (_progress, progressToken) => {
        const cancellation = new vscode.CancellationTokenSource();
        requestToken = cancellation.token;
        return withForwardedCancellation(
          options.cancellationToken ? [progressToken, options.cancellationToken] : [progressToken],
          cancellation,
          async (token) => {
          if (token.isCancellationRequested) {
            return { cancelled: true };
          }
          const runningClient = await runningLanguageClient();
          if (token.isCancellationRequested) {
            return { cancelled: true };
          }
          return await runningClient.sendRequest<CommandResult>(
            "workspace/executeCommand",
            { command, arguments: args },
            token,
          );
          },
        );
      },
    );
  } catch (error) {
    if (error instanceof vscode.CancellationError
      || isCancellationFailure(error, requestToken)
      || options.cancellationToken?.isCancellationRequested) {
      appendCommandCancellation(command);
      return cancelledCommandOutcome();
    }
    const message = error instanceof Error ? error.message : String(error);
    output?.appendLine("");
    output?.appendLine(`[${new Date().toISOString()}] ${command}`);
    output?.appendLine(`Request failed: ${message}`);
    output?.show(true);
    vscode.window.showErrorMessage(`Vela command failed: ${message}`);
    return failedCommandOutcome(message);
  }

  appendCommandResult(command, result);

  if (options.openAssembly && (!isRecord(result) || result.opened !== true)) {
    await openAssemblyDocument(command, result);
  }

  if (options.showOutput || commandResultNeedsAttention(result)) {
    output?.show(true);
  }
  return commandOutcome(result);
}

async function executeTaskCommand(
  command: string,
  args: readonly unknown[],
  token: vscode.CancellationToken,
): Promise<VelaTaskCommandOutcome> {
  let outcome: CommandExecutionOutcome;
  switch (command) {
    case "vela.compileCurrentFile":
      outcome = await runCurrentFileCommand(
        command,
        "Compiling Vela file",
        { cancellationToken: token },
        [...args],
      );
      break;
    case "vela.compileWorkspaceEntry":
      outcome = await runWorkspaceEntryCommand([...args], { cancellationToken: token });
      break;
    case "vela.runCurrentProgram":
      outcome = await runCurrentFileCommand(
        command,
        "Running Vela program",
        { cancellationToken: token },
        [...args],
      );
      break;
    default:
      outcome = failedCommandOutcome(`Unsupported Vela task command: ${command}`);
      break;
  }
  return taskCommandOutcome(outcome);
}

function taskCommandOutcome(outcome: CommandExecutionOutcome): VelaTaskCommandOutcome {
  const result = isRecord(outcome.result) ? outcome.result : undefined;
  const artifacts = result
    ? ["output", "assembly", "uri"]
      .map((key) => stringField(result, key))
      .filter((value, index, values): value is string => !!value && values.indexOf(value) === index)
    : [];
  const resultError = result ? stringField(result, "error") : undefined;
  return {
    exitCode: outcome.exitCode,
    ...(outcome.cancelled ? { cancelled: true } : {}),
    ...(result && stringField(result, "stdout") ? { stdout: stringField(result, "stdout") } : {}),
    ...(result && stringField(result, "stderr") ? { stderr: stringField(result, "stderr") } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(outcome.cancelled
      ? { message: "Vela command cancelled." }
      : outcome.error || resultError
        ? { message: outcome.error ?? resultError }
        : outcome.exitCode !== 0
          ? { message: `Vela command failed with exit code ${outcome.exitCode}.` }
          : {}),
  };
}

function commandSucceeded(operation: Promise<CommandExecutionOutcome>): Promise<boolean> {
  return operation.then((outcome) => outcome.succeeded);
}

function commandOutcome(result: CommandResult): CommandExecutionOutcome {
  const cancelled = isRecord(result) && result.cancelled === true;
  const succeeded = commandResultSucceeded(result);
  return {
    succeeded,
    cancelled,
    exitCode: resolveCommandExitCode(result, succeeded, cancelled),
    result,
  };
}

function cancelledCommandOutcome(): CommandExecutionOutcome {
  return { succeeded: false, cancelled: true, exitCode: 130, result: { cancelled: true } };
}

function failedCommandOutcome(error: string): CommandExecutionOutcome {
  return { succeeded: false, cancelled: false, exitCode: 1, error };
}

function workspaceTrustFailure(): CommandExecutionOutcome | undefined {
  const trust = workspaceExecutionDecision(vscode.workspace.isTrusted);
  if (trust.allowed) {
    return undefined;
  }
  const message = trust.message ?? "Vela execution is disabled in this workspace.";
  output?.appendLine(message);
  vscode.window.showWarningMessage(message);
  return failedCommandOutcome(message);
}

function appendCommandCancellation(command: string): void {
  output?.appendLine("");
  output?.appendLine(`[${new Date().toISOString()}] ${command}`);
  output?.appendLine("Request cancelled by the user.");
}

async function createCommandContext(
  resource: vscode.Uri,
  includeUri: boolean,
  minimumPythonVersion?: PythonMinimumVersion,
): Promise<VelaCommandContext | undefined> {
  let runtime: ResolvedResourceRuntime;
  try {
    runtime = await resolveResourceRuntime(resource, includeUri, minimumPythonVersion);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reportCommandConfigurationError(message);
    return undefined;
  }
  if (!runtime.python.command) {
    reportCommandConfigurationError(
      `${runtime.python.error ?? "Python could not be resolved."} Set vela.pythonPath to a Python ${(minimumPythonVersion ?? [3, 12]).join(".")}+ executable.`,
    );
    return undefined;
  }

  output?.debug(
    `Using Python ${runtime.python.version ?? "unknown"} from ${runtime.python.source ?? "unknown source"}: ${runtime.python.executable ?? runtime.python.command}`,
  );
  return buildVelaCommandContext({
    ...(includeUri ? { uri: resource.toString() } : {}),
    paths: runtime.paths,
    pythonCommand: runtime.python.command,
    ...(runtime.cpuSimulatorPath ? { cpuSimulatorPath: runtime.cpuSimulatorPath } : {}),
  });
}

async function resolveResourceRuntime(
  resource: vscode.Uri,
  includeUri: boolean,
  minimumPythonVersion?: PythonMinimumVersion,
): Promise<ResolvedResourceRuntime> {
  if (!extensionContext) {
    throw new Error("The Vela extension is not active.");
  }
  const trust = workspaceExecutionDecision(vscode.workspace.isTrusted);
  if (!trust.allowed) {
    throw new Error(trust.message);
  }
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(resource);
  const velaConfiguration = vscode.workspace.getConfiguration("vela", resource);
  const paths = resolveRuntimePaths({
    resourcePath: includeUri ? resource.fsPath : undefined,
    workspaceFolderPath: workspaceFolder?.uri.fsPath,
    configuredProjectRoot: velaConfiguration.get<string>("projectRoot"),
    configuredStdlibPath: velaConfiguration.get<string>("stdlibPath"),
    defaultStdlibPath: extensionContext.asAbsolutePath("stdlib"),
    configuredWorkspaceEntry: velaConfiguration.get<string>("workspaceEntry"),
  });
  const pythonConfiguration = vscode.workspace.getConfiguration("python", resource);
  const python = await resolvePythonRuntime(
    {
      configuredCommand: velaConfiguration.get<string>("pythonPath"),
      defaultInterpreterPath: pythonConfiguration.get<string>("defaultInterpreterPath"),
      legacyInterpreterPath: pythonConfiguration.get<string>("pythonPath"),
      projectRoot: paths.projectRoot,
      minimumVersion: minimumPythonVersion,
    },
    (command) => cachedPythonProbe(command, minimumPythonVersion),
  );
  const cpuSimulatorPath = velaConfiguration.get<string>("cpuSimulatorPath")?.trim();
  return { paths, python, ...(cpuSimulatorPath ? { cpuSimulatorPath } : {}) };
}

function cachedPythonProbe(command: string, minimumVersion?: PythonMinimumVersion): Promise<PythonProbeResult> {
  return pythonProbeCache.get(command, minimumVersion, probePython);
}

async function ensureCpuToolchain(): Promise<boolean> {
  const probes = await Promise.all(CPU_TOOL_COMMANDS.map(async (command) => ({
    command,
    result: await cachedExecutableProbe(command),
  })));
  const missing = probes.filter((probe) => !probe.result.available);
  if (missing.length === 0) {
    return true;
  }
  const details = missing
    .map((probe) => `${probe.command}${probe.result.reason ? ` (${probe.result.reason})` : ""}`)
    .join(", ");
  reportCommandConfigurationError(
    `Vela Run requires Icarus Verilog tools on PATH. Missing: ${details}. Install iverilog and vvp, then restart VS Code or Cursor so the workspace extension host inherits PATH.`,
  );
  return false;
}

function cachedExecutableProbe(command: string): Promise<ExecutableProbeResult> {
  return executableProbeCache.get(command, () => probeExecutable(command));
}

function registerExtensionUi(context: vscode.ExtensionContext): void {
  statusBar = vscode.window.createStatusBarItem("vela.status", vscode.StatusBarAlignment.Left, 50);
  statusBar.name = "Vela language and runtime status";
  statusBar.command = "vela.showStatus";
  context.subscriptions.push(
    statusBar,
    vscode.commands.registerCommand("vela.showStatus", () => showStatusDetails()),
    vscode.window.onDidChangeActiveTextEditor(() => void refreshStatusBar()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void refreshStatusBar()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void refreshStatusBar()),
  );
  void refreshStatusBar();
}

function setLanguageServerState(state: LanguageClientState): void {
  languageServerState = state;
  void refreshStatusBar();
}

async function refreshStatusBar(): Promise<void> {
  const bar = statusBar;
  if (!bar) {
    return;
  }
  if (!vscode.workspace.getConfiguration("vela").get<boolean>("statusBar.enabled", true)) {
    bar.hide();
    return;
  }

  const generation = ++statusRefreshGeneration;
  const resource = activeVelaResource();
  statusSnapshot = { lsp: languageServerState, ...(resource ? { resource } : {}) };
  renderStatusBar(statusSnapshot);
  bar.show();
  if (!resource) {
    return;
  }

  const trust = workspaceExecutionDecision(vscode.workspace.isTrusted);
  if (!trust.allowed) {
    statusSnapshot = {
      lsp: languageServerState,
      resource,
      executionRestricted: true,
      runtimeError: trust.message,
    };
    renderStatusBar(statusSnapshot);
    return;
  }

  try {
    const runtime = await resolveResourceRuntime(resource, true);
    if (generation !== statusRefreshGeneration || !statusBar) {
      return;
    }
    statusSnapshot = { lsp: languageServerState, resource, runtime };
  } catch (error) {
    if (generation !== statusRefreshGeneration || !statusBar) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    statusSnapshot = { lsp: languageServerState, resource, runtimeError: message };
  }
  renderStatusBar(statusSnapshot);
}

function renderStatusBar(snapshot: StatusSnapshot): void {
  if (!statusBar) {
    return;
  }
  const lsp = languageServerStatus(snapshot.lsp);
  const python = snapshot.runtime?.python;
  const runtimeText = snapshot.resource
    ? snapshot.executionRestricted
      ? " · restricted"
      : python?.command
      ? ` · Py ${python.version?.split(".").slice(0, 2).join(".") ?? "ready"}`
      : snapshot.runtime || snapshot.runtimeError
        ? " · Python missing"
        : " · Python…"
    : "";
  const icon = snapshot.executionRestricted
    ? "$(shield)"
    : snapshot.resource && !python?.command && (snapshot.runtime || snapshot.runtimeError)
    ? "$(warning)"
    : lsp.icon;
  statusBar.text = `${icon} Vela ${lsp.short}${runtimeText}`;
  statusBar.tooltip = [
    `Vela language server: ${lsp.detail}`,
    snapshot.resource ? `File: ${snapshot.resource.fsPath}` : "Open a Vela file to inspect the Python runtime.",
    snapshot.executionRestricted ? snapshot.runtimeError : undefined,
    snapshot.runtime?.paths.projectRoot ? `Project root: ${snapshot.runtime.paths.projectRoot}` : undefined,
    snapshot.executionRestricted
      ? undefined
      : python?.command
      ? `Python: ${python.version ?? "unknown"} (${python.executable ?? python.command})`
      : snapshot.runtimeError ?? python?.error,
    "Click for Vela actions and details.",
  ].filter((line): line is string => !!line).join("\n");
  statusBar.accessibilityInformation = {
    label: `Vela language server ${lsp.detail}${python?.command ? `, Python ${python.version ?? "available"}` : ""}`,
  };
}

async function showStatusDetails(): Promise<void> {
  await refreshStatusBar();
  const snapshot = statusSnapshot ?? { lsp: languageServerState };
  const lsp = languageServerStatus(snapshot.lsp);
  const python = snapshot.runtime?.python;
  const details = [
    `LSP: ${lsp.detail}.`,
    snapshot.executionRestricted
      ? snapshot.runtimeError
      : python?.command
      ? `Python: ${python.version ?? "unknown"} at ${python.executable ?? python.command}.`
      : snapshot.resource
        ? `Python: unavailable. ${snapshot.runtimeError ?? python?.error ?? "Set vela.pythonPath."}`
        : "Python: open a .vl file to inspect its resource-scoped runtime.",
  ].join(" ");
  const actions = snapshot.executionRestricted
    ? ["Restart LSP", "Show Output", "Manage Workspace Trust"]
    : snapshot.resource
    ? ["Compile", "Show Assembly", "Run", "Restart LSP", "Show Output"]
    : ["Restart LSP", "Show Output", "Configure Python"];
  const selected = await vscode.window.showInformationMessage(details, ...actions);
  const resourceArgument = snapshot.resource?.toString();
  switch (selected) {
    case "Compile":
      await vscode.commands.executeCommand("vela.compileCurrentFile", resourceArgument);
      break;
    case "Show Assembly":
      await vscode.commands.executeCommand("vela.showAssembly", resourceArgument);
      break;
    case "Run":
      await vscode.commands.executeCommand("vela.runCurrentProgram", resourceArgument);
      break;
    case "Restart LSP":
      await vscode.commands.executeCommand("vela.restartServer");
      break;
    case "Show Output":
      output?.show(true);
      break;
    case "Configure Python":
      await vscode.commands.executeCommand("workbench.action.openSettings", "vela.pythonPath");
      break;
    case "Manage Workspace Trust":
      await vscode.commands.executeCommand("workbench.trust.manage");
      break;
  }
}

function activeVelaResource(): vscode.Uri | undefined {
  const editor = vscode.window.activeTextEditor;
  return editor?.document.languageId === "vela" && editor.document.uri.scheme === "file"
    ? editor.document.uri
    : undefined;
}

function languageServerStatus(state: LanguageClientState): { icon: string; short: string; detail: string } {
  switch (state) {
    case LanguageClientState.Running:
      return { icon: "$(check)", short: "LSP", detail: "running" };
    case LanguageClientState.Starting:
      return { icon: "$(sync~spin)", short: "starting", detail: "starting" };
    case LanguageClientState.StartFailed:
      return { icon: "$(error)", short: "LSP failed", detail: "failed to start" };
    default:
      return { icon: "$(circle-slash)", short: "LSP stopped", detail: "stopped" };
  }
}

async function workspaceCommandResource(argument: unknown): Promise<vscode.Uri | undefined> {
  const argumentUri = commandArgumentUri(argument);
  if (argumentUri) {
    return argumentUri;
  }
  const editor = vscode.window.activeTextEditor;
  if (editor?.document.uri.scheme === "file" && editor.document.languageId === "vela") {
    return editor.document.uri;
  }

  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 1) {
    return folders[0].uri;
  }
  if (folders.length > 1) {
    const selected = await vscode.window.showQuickPick(
      folders.map((folder) => ({
        label: folder.name,
        description: folder.uri.fsPath,
        folder,
      })),
      { placeHolder: "Choose the Vela project to compile" },
    );
    return selected?.folder.uri;
  }

  reportCommandConfigurationError("Open a Vela project folder before compiling the workspace entry.");
  return undefined;
}

function commandArgumentUri(argument: unknown): vscode.Uri | undefined {
  if (isRecord(argument) && typeof argument.uri === "string") {
    return parseCommandUri(argument.uri);
  }
  if (typeof argument === "string") {
    return parseCommandUri(argument);
  }
  if (isRecord(argument)
    && typeof argument.scheme === "string"
    && typeof argument.toString === "function") {
    return parseCommandUri(String(argument.toString()));
  }
  return undefined;
}

function parseCommandUri(value: string): vscode.Uri | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    if (path.isAbsolute(trimmed)) {
      return vscode.Uri.file(trimmed);
    }
    if (/^[A-Za-z][A-Za-z\d+.-]*:/u.test(trimmed)) {
      return vscode.Uri.parse(trimmed, true);
    }
  } catch {
    // An invalid command argument falls back to the active editor or workspace.
  }
  return undefined;
}

function workspaceEntryArgument(argument: unknown): string | undefined {
  if (isRecord(argument) && typeof argument.workspaceEntry === "string" && argument.workspaceEntry.trim()) {
    return argument.workspaceEntry.trim();
  }
  if (typeof argument === "string" && !commandArgumentUri(argument) && argument.trim()) {
    return argument.trim();
  }
  return undefined;
}

function reportCommandConfigurationError(message: string): void {
  output?.appendLine(message);
  output?.show(true);
  vscode.window.showErrorMessage(message);
}

async function ensureClient(): Promise<boolean> {
  return startClient();
}

async function runningLanguageClient(): Promise<LanguageClient> {
  if (!await ensureClient()) {
    throw new Error("Vela language server is not running.");
  }
  const running = clientLifecycle?.runningClient;
  if (!running || running.state !== LanguageClientState.Running) {
    throw new Error("Vela language server did not reach the Running state.");
  }
  return running;
}

function activeVelaFileUri(): vscode.Uri | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== "vela" || editor.document.uri.scheme !== "file") {
    const message = "Open a .vl file before running this Vela command.";
    output?.appendLine(message);
    vscode.window.showErrorMessage(message);
    return undefined;
  }
  return editor.document.uri;
}

function reportMissingServer(serverModule: string): void {
  const lines = [
    "Vela language server was not found.",
    `Expected: ${serverModule}`,
    "Run this command from Vela/external/extensions/vela-vsc-extension:",
    "npm run build",
    "The build script builds ../../vela-lsp and copies the server plus runtime assets into the extension.",
  ];
  output?.appendLine(lines.join("\n"));
  output?.show(true);
  vscode.window.showErrorMessage("Vela language server is missing. Run npm run build in the Vela VS Code extension directory.");
}

function appendCommandResult(command: string, result: CommandResult): void {
  if (!output) {
    return;
  }
  output.appendLine("");
  output.appendLine(`[${new Date().toISOString()}] ${command}`);
  if (isRecord(result)) {
    const stdout = stringField(result, "stdout");
    const stderr = stringField(result, "stderr");
    if (stdout) {
      output.appendLine("stdout:");
      output.appendLine(stdout.trimEnd());
    }
    if (stderr) {
      output.appendLine("stderr:");
      output.appendLine(stderr.trimEnd());
    }
    output.appendLine(JSON.stringify(compactResultForLog(result), null, 2));

    const error = commandErrorMessage(command, result);
    if (result.cancelled === true) {
      output.appendLine("Command cancelled by the user.");
    } else if (error) {
      vscode.window.showErrorMessage(error);
    } else if (result.ok === false) {
      vscode.window.showErrorMessage(`Vela command ${command} did not complete successfully. See the Vela output channel.`);
    }
    return;
  }
  output.appendLine(String(result));
}

function compactResultForLog(result: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (key === "content" && typeof value === "string") {
      copy[key] = `[${value.length} characters]`;
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

function commandResultNeedsAttention(result: CommandResult): boolean {
  return isRecord(result)
    && result.cancelled !== true
    && (result.ok === false || typeof result.error === "string" || typeof result.stderr === "string" && result.stderr.length > 0);
}

function commandResultSucceeded(result: CommandResult): boolean {
  return !isRecord(result)
    || (result.ok !== false && result.cancelled !== true && typeof result.error !== "string");
}

function commandErrorMessage(command: string, result: Record<string, unknown>): string | undefined {
  const error = stringField(result, "error");
  const stderr = stringField(result, "stderr");
  if (command !== "vela.runCurrentProgram" || !error || !stderr) {
    return error;
  }
  const detail = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .reverse()
    .find((line) => line.length > 0 && !line.startsWith("File ") && line !== "Traceback (most recent call last):");
  return detail && !error.includes(detail) ? `${error}: ${detail}` : error;
}

async function openAssemblyDocument(command: string, result: CommandResult): Promise<void> {
  if (!isRecord(result) || typeof result.uri !== "string" || !result.uri.startsWith("vela-asm:")) {
    return;
  }
  try {
    const uri = vscode.Uri.parse(result.uri);
    const document = await vscode.workspace.openTextDocument(uri);
    const assemblyDocument = document.languageId === "vela-asm"
      ? document
      : await vscode.languages.setTextDocumentLanguage(document, "vela-asm");
    await vscode.window.showTextDocument(assemblyDocument, { preview: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output?.appendLine(`Failed to open Vela assembly document for ${command}: ${message}`);
    output?.show(true);
    vscode.window.showErrorMessage(`Vela assembly document could not be opened: ${message}`);
  }
}

function registerVirtualLanguageAssignment(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((document) => {
    void assignVirtualDocumentLanguage(document);
  }));
  for (const document of vscode.workspace.textDocuments) {
    void assignVirtualDocumentLanguage(document);
  }
}

async function assignVirtualDocumentLanguage(document: vscode.TextDocument): Promise<void> {
  const language = virtualLanguageId(document.uri);
  if (!language || document.languageId === language) {
    return;
  }
  try {
    await vscode.languages.setTextDocumentLanguage(document, language);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output?.appendLine(`Failed to assign ${language} language mode to ${document.uri.toString()}: ${message}`);
  }
}

function virtualLanguageId(uri: vscode.Uri): string | undefined {
  if (uri.scheme === "vela-asm") {
    return "vela-asm";
  }
  if (uri.scheme === "vela-stdlib" || uri.scheme === "vela-builtin") {
    return "vela";
  }
  return undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
