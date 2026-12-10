import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd());

describe("command registration", () => {
  it("uses a language client build that registers server commands and virtual content providers", () => {
    const executeCommandFeature = readFileSync(join(root, "node_modules", "vscode-languageclient", "lib", "common", "executeCommand.js"), "utf8");
    const textDocumentContentFeature = readFileSync(join(root, "node_modules", "vscode-languageclient", "lib", "common", "textDocumentContent.js"), "utf8");

    expect(executeCommandFeature).toContain("commands.registerCommand");
    expect(executeCommandFeature).toContain("middleware.executeCommand");
    expect(textDocumentContentFeature).toContain("registerTextDocumentContentProvider");
    expect(textDocumentContentFeature).toContain("TextDocumentContentRefreshRequest");
  });

  it("keeps restart local for recovery while healthy server commands use languageclient middleware", () => {
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8");

    expect(source).toContain("executeCommand: (command, args, next) => executeVelaCommand(command, args, next)");
    expect(source).not.toContain("vscode.commands.registerCommand(\"vela.compileCurrentFile\"");
    expect(source).not.toContain("vscode.commands.registerCommand(\"vela.compileWorkspaceEntry\"");
    expect(source).not.toContain("vscode.commands.registerCommand(\"vela.showAssembly\"");
    expect(source).not.toContain("vscode.commands.registerCommand(\"vela.runCurrentProgram\"");
    expect(source).toContain("registerRecoveryCommand(vscode.commands, () => restartClient())");
    expect(source).toContain('suppressDynamicRecoveryCommand(managedClient.getFeature("workspace/executeCommand"))');
    expect(source).not.toContain("vscode.commands.registerCommand(\"vela.dumpSymbolIndex\"");
  });

  it("attaches the language client to file Vela docs and read-only virtual source docs", () => {
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8");

    expect(source).toContain("{ language: \"vela\", scheme: \"file\" }");
    expect(source).toContain("{ language: \"vela\", scheme: \"vela-stdlib\" }");
    // The prelude is a stdlib file (vela-stdlib:/core/prelude.vl): no builtins document remains.
    expect(source).not.toContain("vela-builtin");
    expect(source).not.toContain("{ language: \"vela-asm\"");
  });

  it("lets vscode-languageclient register virtual document providers from server capabilities", () => {
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8");

    expect(source).toContain("managedClient.registerProposedFeatures()");
    expect(source).not.toContain("registerTextDocumentContentProvider");
    expect(source).not.toContain("TextDocumentContentProvider");
    expect(source).not.toContain("workspace/textDocumentContent/refresh");
    expect(source).not.toContain("capabilities =");
  });

  it("logs fallback virtual assembly open failures instead of rejecting commands silently", () => {
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8");

    expect(source).toContain("async function openAssemblyDocument(command: string, result: CommandResult)");
    expect(source).toContain("Failed to open Vela assembly document for ${command}: ${message}");
    expect(source).toContain("Vela assembly document could not be opened: ${message}");
  });

  it("sends one resource-scoped context object to compiler and CPU commands", () => {
    // Checkouts may use CRLF (core.autocrlf); compare source text independently of line endings.
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8").replace(/\r\n/g, "\n");

    expect(source).toContain("const commandContext = await createCommandContext(uri, true, minimumPythonVersion)");
    expect(source).toContain("return runServerCommand(command, [commandContext], title, options)");
    expect(source).toContain("const commandContext = await createCommandContext(resource, false)");
    expect(source).toContain('[commandContext],\n    "Compiling Vela workspace entry"');
    expect(source).toContain("return buildVelaCommandContext({");
    expect(source).toContain("resource");
    expect(source).toContain("paths: runtime.paths");
    expect(source).toContain("pythonCommand: runtime.python.command");
    expect(source).toContain('velaConfiguration.get<string>("cpuSimulatorPath")');
    expect(source).toContain("cpuSimulatorPath: runtime.cpuSimulatorPath");
    expect(source).toContain('command === "vela.runCurrentProgram"');
    expect(source).toContain("CPU_MINIMUM_PYTHON_VERSION");
    expect(source).toContain("minimumVersion: minimumPythonVersion");
  });

  it("preflights the external CPU toolchain and surfaces simulator stderr", () => {
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8");

    expect(source).toContain('const CPU_TOOL_COMMANDS = ["iverilog", "vvp"]');
    expect(source).toContain('command === "vela.runCurrentProgram" && !await ensureCpuToolchain()');
    expect(source).toContain("Vela Run requires Icarus Verilog tools on PATH");
    expect(source).toContain("restart VS Code or Cursor so the workspace extension host inherits PATH");
    expect(source).toContain("const error = commandErrorMessage(command, result)");
    // PROMPT 3.4: the stderr rule moved to a vscode-free module so it can be unit-tested.
    expect(source).toContain('import { commandErrorMessage, stringField } from "./command-result";');
    expect(readFileSync(join(root, "src", "command-result.ts"), "utf8")).toContain('command !== "vela.runCurrentProgram" || !error || !stderr');
  });

  it("registers status and task UX locally while leaving server commands to languageclient", () => {
    const source = readFileSync(join(root, "src", "extension.ts"), "utf8");

    expect(source).toContain('createStatusBarItem("vela.status"');
    expect(source).toContain('statusBar.command = "vela.showStatus"');
    expect(source).toContain('vscode.commands.registerCommand("vela.showStatus"');
    expect(source).toContain("new VelaTaskProvider(executeTaskCommand)");
    expect(source).toContain("managedClient.onDidChangeState");
    expect(source).toContain("resolveResourceRuntime(resource, true)");
    expect(source).toContain("new PythonRuntimeProbeCache()");
  });
});
