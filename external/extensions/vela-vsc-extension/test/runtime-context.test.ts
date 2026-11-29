import { posix, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildPythonCandidates,
  buildVelaCommandContext,
  executableProbeInvocation,
  probeExecutable,
  PythonRuntimeProbeCache,
  pythonProbeInvocation,
  resolvePythonRuntime,
  resolveRuntimePaths,
} from "../src/runtime";
import { SuccessfulProbeCache } from "../src/probe-cache";

describe("resource-scoped command context paths", () => {
  it("resolves project, stdlib, and entry settings from the owning workspace folder", () => {
    expect(resolveRuntimePaths({
      resourcePath: "/work/second/src/main.vl",
      workspaceFolderPath: "/work/second",
      configuredProjectRoot: "packages/app",
      configuredStdlibPath: "../../shared/stdlib",
      defaultStdlibPath: "/extension/stdlib",
      configuredWorkspaceEntry: " src/main.vl ",
      path: posix,
    })).toEqual({
      projectRoot: "/work/second/packages/app",
      stdlibPath: "/work/second/shared/stdlib",
      workspaceEntry: "src/main.vl",
    });
  });

  it("does not use another root in a multi-root workspace", () => {
    expect(resolveRuntimePaths({
      resourcePath: "/work/two/src/file.vl",
      workspaceFolderPath: "/work/two",
      defaultStdlibPath: "/extension/stdlib",
      path: posix,
    })).toEqual({
      projectRoot: "/work/two",
      stdlibPath: "/extension/stdlib",
    });
  });

  it("uses the source directory for a loose file and supports Windows paths", () => {
    expect(resolveRuntimePaths({
      resourcePath: "C:\\code\\loose\\main.vl",
      configuredStdlibPath: ".\\vendor\\stdlib",
      path: win32,
    })).toEqual({
      projectRoot: "C:\\code\\loose",
      stdlibPath: "C:\\code\\loose\\vendor\\stdlib",
    });
  });

  it("requires a resource or workspace instead of falling back to process.cwd", () => {
    expect(() => resolveRuntimePaths({ path: posix })).toThrow(/workspace folder or Vela source file/u);
  });

  it("keeps CPU simulator overrides scoped to each multi-root command context", () => {
    const folderA = buildVelaCommandContext({
      uri: "file:///work/a/main.vl",
      paths: { projectRoot: "/work/a", workspaceEntry: "main.vl" },
      pythonCommand: "/work/a/.venv/bin/python",
      cpuSimulatorPath: "../cpu-a/run.py",
    });
    const folderB = buildVelaCommandContext({
      uri: "file:///work/b/main.vl",
      paths: { projectRoot: "/work/b", workspaceEntry: "src/main.vl" },
      pythonCommand: "/work/b/.venv/bin/python",
      cpuSimulatorPath: " C:\\CPU B\\run.py ",
    });

    expect(folderA).toMatchObject({
      projectRoot: "/work/a",
      cpuSimulatorPath: "../cpu-a/run.py",
    });
    expect(folderB).toMatchObject({
      projectRoot: "/work/b",
      cpuSimulatorPath: "C:\\CPU B\\run.py",
    });
    expect(folderA.cpuSimulatorPath).not.toBe(folderB.cpuSimulatorPath);
  });
});

describe("cross-platform Python discovery", () => {
  it("prioritizes the Vela setting and expands workspace and environment variables", () => {
    const candidates = buildPythonCandidates({
      configuredCommand: '"${workspaceFolder}\\.tools\\python.exe"',
      defaultInterpreterPath: "${env:PYTHON_HOME}\\python.exe",
      projectRoot: "C:\\repo",
      platform: "win32",
      path: win32,
      environment: {
        PYTHON_HOME: "C:\\Python312",
        VIRTUAL_ENV: "C:\\repo\\.venv",
      },
    });

    expect(candidates.slice(0, 3)).toEqual([
      { command: "C:\\repo\\.tools\\python.exe", source: "vela.pythonPath", explicit: true },
      { command: "C:\\Python312\\python.exe", source: "python.defaultInterpreterPath", explicit: false },
      { command: "C:\\repo\\.venv\\Scripts\\python.exe", source: "VIRTUAL_ENV", explicit: false },
    ]);
    expect(candidates.map((candidate) => candidate.command)).toEqual(expect.arrayContaining([
      "C:\\repo\\venv\\Scripts\\python.exe",
      "python.exe",
      "python3.exe",
      "py",
    ]));
  });

  it("uses Unix virtual environments before PATH commands", () => {
    const commands = buildPythonCandidates({
      projectRoot: "/repo",
      platform: "linux",
      path: posix,
      environment: { UV_PROJECT_ENVIRONMENT: ".python" },
    }).map((candidate) => candidate.command);

    expect(commands).toEqual([
      "/repo/.python/bin/python",
      "/repo/.venv/bin/python",
      "/repo/venv/bin/python",
      "python3",
      "python",
    ]);
  });

  it("reports a broken explicit setting instead of silently ignoring it", async () => {
    const probe = vi.fn(() => ({ ok: false, reason: "ENOENT" }));
    const resolution = await resolvePythonRuntime({
      configuredCommand: "/missing/python",
      projectRoot: "/repo",
      platform: "linux",
      path: posix,
      environment: {},
    }, probe);

    expect(resolution.command).toBeUndefined();
    expect(resolution.error).toContain("vela.pythonPath");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("falls through automatic candidates and preserves the Windows py launcher token", async () => {
    const probe = vi.fn((command: string) => command === "py"
      ? { ok: true, version: "3.13.2", executable: "C:\\Windows\\py.exe" }
      : { ok: false, reason: "not found" });
    const resolution = await resolvePythonRuntime({
      projectRoot: "C:\\repo",
      platform: "win32",
      path: win32,
      environment: {},
    }, probe);

    expect(resolution).toMatchObject({
      command: "py",
      version: "3.13.2",
      source: "PATH",
    });
    expect(probe).toHaveBeenLastCalledWith("py");
  });

  it("keeps py, virtualenv, and spaced Windows executables as single shell-free tokens", () => {
    const spaced = pythonProbeInvocation("C:\\Users\\Vela Dev\\.venv\\Scripts\\python.exe", "win32");
    expect(spaced.command).toBe("C:\\Users\\Vela Dev\\.venv\\Scripts\\python.exe");
    expect(spaced.args[0]).toBe("-c");
    expect(spaced.options).toMatchObject({ shell: false, windowsHide: true });

    const launcher = pythonProbeInvocation("py", "win32");
    expect(launcher.command).toBe("py");
    expect(launcher.args.slice(0, 2)).toEqual(["-3", "-c"]);
    expect(launcher.options.shell).toBe(false);

    expect(executableProbeInvocation("C:\\Tools With Spaces\\iverilog.exe")).toEqual({
      command: "C:\\Tools With Spaces\\iverilog.exe",
      args: ["-V"],
      options: { shell: false, stdio: "ignore", windowsHide: true },
    });
  });

  it("validates the same raw interpreter version against command-specific minimums", async () => {
    const probe = vi.fn(() => ({
      ok: true,
      version: "3.12.9",
      executable: "/usr/bin/python3.12",
    }));
    const options = {
      configuredCommand: "/usr/bin/python3.12",
      projectRoot: "/repo",
      platform: "linux" as const,
      path: posix,
      environment: {},
    };

    const compiler = await resolvePythonRuntime(options, probe);
    const simulator = await resolvePythonRuntime({ ...options, minimumVersion: [3, 13] }, probe);

    expect(compiler.command).toBe("/usr/bin/python3.12");
    expect(simulator.command).toBeUndefined();
    expect(simulator.error).toContain("older than 3.13");
  });

  it("retries an outdated cached interpreter and accepts its upgraded version on the same path", async () => {
    const cache = new PythonRuntimeProbeCache();
    const probe = vi.fn()
      .mockResolvedValueOnce({ ok: true, version: "3.11.9", executable: "/venv/bin/python" })
      .mockResolvedValueOnce({ ok: true, version: "3.13.2", executable: "/venv/bin/python" });

    await expect(cache.get("/venv/bin/python", [3, 12], probe)).resolves.toMatchObject({
      ok: false,
      version: "3.11.9",
    });
    await expect(cache.get("/venv/bin/python", [3, 12], probe)).resolves.toMatchObject({
      ok: true,
      version: "3.13.2",
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe("external CPU tool discovery", () => {
  it("checks executable tokens directly without shell parsing", async () => {
    await expect(probeExecutable(process.execPath)).resolves.toEqual({ available: true });
    await expect(probeExecutable("__vela_missing_executable_for_test__")).resolves.toMatchObject({
      available: false,
    });
  });

  it("retries negative Python, iverilog, and vvp probes instead of caching absence", async () => {
    const pythonCache = new SuccessfulProbeCache<string, { ok: boolean }>((result) => result.ok);
    const toolCache = new SuccessfulProbeCache<string, { available: boolean }>((result) => result.available);
    const pythonProbe = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    const iverilogProbe = vi.fn()
      .mockResolvedValueOnce({ available: false })
      .mockResolvedValueOnce({ available: true });
    const vvpProbe = vi.fn()
      .mockRejectedValueOnce(new Error("transient PATH lookup failure"))
      .mockResolvedValueOnce({ available: true });

    await expect(pythonCache.get("python", pythonProbe)).resolves.toEqual({ ok: false });
    await expect(pythonCache.get("python", pythonProbe)).resolves.toEqual({ ok: true });
    await expect(toolCache.get("iverilog", iverilogProbe)).resolves.toEqual({ available: false });
    await expect(toolCache.get("iverilog", iverilogProbe)).resolves.toEqual({ available: true });
    await expect(toolCache.get("vvp", vvpProbe)).rejects.toThrow("transient PATH lookup failure");
    await expect(toolCache.get("vvp", vvpProbe)).resolves.toEqual({ available: true });

    expect(pythonProbe).toHaveBeenCalledTimes(2);
    expect(iverilogProbe).toHaveBeenCalledTimes(2);
    expect(vvpProbe).toHaveBeenCalledTimes(2);
  });
});
