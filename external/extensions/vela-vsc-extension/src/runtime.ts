import { spawn } from "node:child_process";
import * as nodePath from "node:path";
import { SuccessfulProbeCache } from "./probe-cache";

export type PythonMinimumVersion = readonly [major: number, minor: number];

const DEFAULT_MINIMUM_PYTHON_VERSION: PythonMinimumVersion = [3, 12];

export interface VelaCommandContext {
  uri?: string;
  projectRoot: string;
  stdlibPath?: string;
  pythonCommand?: string;
  workspaceEntry?: string;
  cpuSimulatorPath?: string;
}

export interface VelaCommandContextOptions {
  readonly uri?: string;
  readonly paths: ResolvedRuntimePaths;
  readonly pythonCommand: string;
  readonly cpuSimulatorPath?: string;
}

export interface RuntimePathOptions {
  resourcePath?: string;
  workspaceFolderPath?: string;
  configuredProjectRoot?: string;
  configuredStdlibPath?: string;
  defaultStdlibPath?: string;
  configuredWorkspaceEntry?: string;
  path?: PathOperations;
}

export interface ResolvedRuntimePaths {
  projectRoot: string;
  stdlibPath?: string;
  workspaceEntry?: string;
}

export interface PythonDiscoveryOptions {
  configuredCommand?: string;
  defaultInterpreterPath?: string;
  legacyInterpreterPath?: string;
  projectRoot: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  path?: PathOperations;
  minimumVersion?: PythonMinimumVersion;
}

export interface PythonCandidate {
  command: string;
  source: string;
  explicit: boolean;
}

export interface PythonProbeResult {
  ok: boolean;
  version?: string;
  executable?: string;
  reason?: string;
}

export interface PythonResolution {
  command?: string;
  version?: string;
  executable?: string;
  source?: string;
  attempts: Array<PythonCandidate & PythonProbeResult>;
  error?: string;
}

export interface ExecutableProbeResult {
  available: boolean;
  reason?: string;
}

export type PythonProbe = (command: string) => PythonProbeResult | Promise<PythonProbeResult>;

export class PythonRuntimeProbeCache {
  private readonly cache = new SuccessfulProbeCache<string, PythonProbeResult>((result) => result.ok);

  get(
    command: string,
    minimumVersion: PythonMinimumVersion = DEFAULT_MINIMUM_PYTHON_VERSION,
    probe: PythonProbe = probePython,
  ): Promise<PythonProbeResult> {
    const key = `${minimumVersion[0]}.${minimumVersion[1]}\0${command}`;
    return this.cache.get(key, async () => validatePythonVersion(await probe(command), minimumVersion));
  }

  clear(): void {
    this.cache.clear();
  }
}

interface PathOperations {
  dirname(path: string): string;
  isAbsolute(path: string): boolean;
  join(...paths: string[]): string;
  normalize(path: string): string;
  resolve(...paths: string[]): string;
}

export function resolveRuntimePaths(options: RuntimePathOptions): ResolvedRuntimePaths {
  const path = options.path ?? nodePath;
  const resourceDirectory = options.resourcePath ? path.dirname(options.resourcePath) : undefined;
  const baseDirectory = nonEmpty(options.workspaceFolderPath) ?? resourceDirectory;
  if (!baseDirectory) {
    throw new Error("A workspace folder or Vela source file is required to resolve the project root.");
  }

  const configuredProjectRoot = nonEmpty(options.configuredProjectRoot);
  const projectRoot = configuredProjectRoot
    ? resolveFrom(configuredProjectRoot, baseDirectory, path)
    : path.resolve(baseDirectory);
  const configuredStdlibPath = nonEmpty(options.configuredStdlibPath);
  const defaultStdlibPath = nonEmpty(options.defaultStdlibPath);
  const stdlibPath = configuredStdlibPath
    ? resolveFrom(configuredStdlibPath, projectRoot, path)
    : defaultStdlibPath
      ? path.resolve(defaultStdlibPath)
      : undefined;

  return {
    projectRoot,
    ...(stdlibPath ? { stdlibPath } : {}),
    ...(nonEmpty(options.configuredWorkspaceEntry)
      ? { workspaceEntry: options.configuredWorkspaceEntry!.trim() }
      : {}),
  };
}

export function buildVelaCommandContext(options: VelaCommandContextOptions): VelaCommandContext {
  return {
    ...(options.uri ? { uri: options.uri } : {}),
    projectRoot: options.paths.projectRoot,
    ...(options.paths.stdlibPath ? { stdlibPath: options.paths.stdlibPath } : {}),
    pythonCommand: options.pythonCommand,
    ...(options.paths.workspaceEntry ? { workspaceEntry: options.paths.workspaceEntry } : {}),
    ...(nonEmpty(options.cpuSimulatorPath) ? { cpuSimulatorPath: options.cpuSimulatorPath!.trim() } : {}),
  };
}

export function buildPythonCandidates(options: PythonDiscoveryOptions): PythonCandidate[] {
  const path = options.path ?? nodePath;
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const candidates: PythonCandidate[] = [];

  addConfiguredCandidate(candidates, options.configuredCommand, "vela.pythonPath", true, options, environment, path);
  addConfiguredCandidate(candidates, options.defaultInterpreterPath, "python.defaultInterpreterPath", false, options, environment, path);
  addConfiguredCandidate(candidates, options.legacyInterpreterPath, "python.pythonPath", false, options, environment, path);

  for (const [variable, value] of [
    ["VIRTUAL_ENV", environment.VIRTUAL_ENV],
    ["CONDA_PREFIX", environment.CONDA_PREFIX],
    ["UV_PROJECT_ENVIRONMENT", environment.UV_PROJECT_ENVIRONMENT],
  ] as const) {
    const directory = nonEmpty(value);
    if (directory) {
      candidates.push({
        command: interpreterInEnvironment(resolveFrom(directory, options.projectRoot, path), platform, path),
        source: variable,
        explicit: false,
      });
    }
  }

  for (const directory of [".venv", "venv"]) {
    candidates.push({
      command: interpreterInEnvironment(path.join(options.projectRoot, directory), platform, path),
      source: `${directory} in the project root`,
      explicit: false,
    });
  }

  for (const command of platform === "win32" ? ["python.exe", "python3.exe", "py"] : ["python3", "python"]) {
    candidates.push({ command, source: "PATH", explicit: false });
  }

  return deduplicateCandidates(candidates, platform);
}

export async function resolvePythonRuntime(
  options: PythonDiscoveryOptions,
  probe: PythonProbe = probePython,
): Promise<PythonResolution> {
  const candidates = buildPythonCandidates(options);
  const attempts: Array<PythonCandidate & PythonProbeResult> = [];
  const minimumVersion = options.minimumVersion ?? DEFAULT_MINIMUM_PYTHON_VERSION;

  for (const candidate of candidates) {
    const probed = await probe(candidate.command);
    const result = validatePythonVersion(probed, minimumVersion);
    const attempt = { ...candidate, ...result };
    attempts.push(attempt);
    if (result.ok) {
      return {
        command: candidate.command,
        version: result.version,
        executable: result.executable,
        source: candidate.source,
        attempts,
      };
    }
    if (candidate.explicit) {
      return {
        attempts,
        error: `The interpreter configured in vela.pythonPath could not be used: ${result.reason ?? "probe failed"}.`,
      };
    }
  }

  const details = attempts
    .map((attempt) => `${attempt.command} (${attempt.source}): ${attempt.reason ?? "probe failed"}`)
    .join("; ");
  return {
    attempts,
    error: `Python ${formatMinimumVersion(minimumVersion)} or newer was not found.${details ? ` Tried ${details}` : ""}`,
  };
}

export function probePython(command: string): Promise<PythonProbeResult> {
  const invocation = pythonProbeInvocation(command);
  const child = spawn(invocation.command, invocation.args, invocation.options);

  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (result: PythonProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle({ ok: false, reason: "the version probe timed out after 5 seconds" });
    }, 5_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      settle({ ok: false, reason: `${error.code ?? error.name}: ${error.message}` });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        settle({ ok: false, reason: stderr.trim() || `exit code ${code ?? "unknown"}` });
        return;
      }
      settle(parsePythonProbeOutput(stdout));
    });
  });
}

export function pythonProbeInvocation(command: string, platform: NodeJS.Platform = process.platform): {
  command: string;
  args: string[];
  options: {
    shell: false;
    stdio: ["ignore", "pipe", "pipe"];
    windowsHide: true;
  };
} {
  const launcherArguments = platform === "win32" && /^py(?:\.exe)?$/iu.test(command)
    ? ["-3"]
    : [];
  const args = [
    ...launcherArguments,
    "-c",
    "import os,sys; print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}|{os.path.realpath(sys.executable)}')",
  ];
  return {
    command,
    args,
    options: {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  };
}

export function probeExecutable(command: string): Promise<ExecutableProbeResult> {
  const invocation = executableProbeInvocation(command);
  return new Promise((resolvePromise) => {
    const child = spawn(invocation.command, invocation.args, invocation.options);
    let settled = false;
    const settle = (result: ExecutableProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle({ available: false, reason: "version check timed out after 5 seconds" });
    }, 5_000);
    child.on("error", (error: NodeJS.ErrnoException) => {
      settle({ available: false, reason: `${error.code ?? error.name}: ${error.message}` });
    });
    // Reaching close proves that the executable token resolved and launched.
    // Some compatible wrappers use a non-zero status for an unsupported -V.
    child.on("close", () => settle({ available: true }));
  });
}

export function executableProbeInvocation(command: string): {
  command: string;
  args: string[];
  options: { shell: false; stdio: "ignore"; windowsHide: true };
} {
  return {
    command,
    args: ["-V"],
    options: {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    },
  };
}

function parsePythonProbeOutput(stdout: string): PythonProbeResult {
  const [version, executable] = stdout.trim().split("|", 2);
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version ?? "");
  if (!match) {
    return { ok: false, reason: "the version probe returned unexpected output" };
  }
  return { ok: true, version, executable };
}

export function validatePythonVersion(
  probe: PythonProbeResult,
  minimumVersion: PythonMinimumVersion,
): PythonProbeResult {
  if (!probe.ok) {
    return probe;
  }
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/u.exec(probe.version ?? "");
  if (!match) {
    return { ...probe, ok: false, reason: "the Python probe did not report a valid version" };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < minimumVersion[0] || major === minimumVersion[0] && minor < minimumVersion[1]) {
    return {
      ...probe,
      ok: false,
      reason: `Python ${probe.version} is older than ${formatMinimumVersion(minimumVersion)}`,
    };
  }
  return probe;
}

function formatMinimumVersion(version: PythonMinimumVersion): string {
  return `${version[0]}.${version[1]}`;
}

function addConfiguredCandidate(
  candidates: PythonCandidate[],
  value: string | undefined,
  source: string,
  explicit: boolean,
  options: PythonDiscoveryOptions,
  environment: NodeJS.ProcessEnv,
  path: PathOperations,
): void {
  const configured = nonEmpty(value);
  if (!configured) {
    return;
  }
  candidates.push({
    command: expandInterpreterCommand(configured, options.projectRoot, environment, path),
    source,
    explicit,
  });
}

function expandInterpreterCommand(
  value: string,
  projectRoot: string,
  environment: NodeJS.ProcessEnv,
  path: PathOperations,
): string {
  let expanded = stripWrappingQuotes(value.trim())
    .replaceAll("${workspaceFolder}", projectRoot)
    .replace(/\$\{env:([^}]+)\}/gu, (match, name: string) => environment[name] ?? match);

  if (looksLikePath(expanded, path)) {
    expanded = resolveFrom(expanded, projectRoot, path);
  }
  return expanded;
}

function interpreterInEnvironment(directory: string, platform: NodeJS.Platform, path: PathOperations): string {
  return platform === "win32"
    ? path.join(directory, "Scripts", "python.exe")
    : path.join(directory, "bin", "python");
}

function resolveFrom(value: string, baseDirectory: string, path: PathOperations): string {
  return path.normalize(path.isAbsolute(value) ? value : path.resolve(baseDirectory, value));
}

function looksLikePath(value: string, path: PathOperations): boolean {
  return path.isAbsolute(value)
    || value.startsWith(".")
    || value.includes("/")
    || value.includes("\\")
    || /^[A-Za-z]:/u.test(value);
}

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2 && (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function deduplicateCandidates(candidates: PythonCandidate[], platform: NodeJS.Platform): PythonCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = platform === "win32" ? candidate.command.toLowerCase() : candidate.command;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
