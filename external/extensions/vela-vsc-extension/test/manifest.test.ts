import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { workspaceExecutionDecision } from "../src/workspace-trust";

const root = resolve(process.cwd());
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

describe("VS Code manifest", () => {
  it("declares a VS Code engine compatible with the language client runtime", () => {
    const languageClient = JSON.parse(readFileSync(join(root, "node_modules", "vscode-languageclient", "package.json"), "utf8"));

    expect(manifest.engines.vscode).toBe(languageClient.engines.vscode);
    expect(manifest.devDependencies["@types/vscode"]).toBe("1.91.0");
  });

  it("declares package metadata required for a publishable VSIX", () => {
    expect(manifest).toMatchObject({
      license: "MIT",
      repository: {
        type: "git",
        url: "https://github.com/Adversing/Vela.git",
        directory: "external/extensions/vela-vsc-extension",
      },
    });
    expect(manifest.extensionKind).toEqual(["workspace"]);
    expect(manifest.icon).toBe("images/icon.png");
    expect(manifest.capabilities.untrustedWorkspaces).toMatchObject({
      supported: "limited",
      restrictedConfigurations: ["vela.pythonPath", "vela.cpuSimulatorPath"],
    });
    expect(manifest.capabilities.untrustedWorkspaces.description).toContain("language server remain available");
  });

  it("contributes Vela languages, grammars, snippets, commands, and activation events", () => {
    expect(manifest.contributes.languages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "vela",
          // `vl` lets ```vl fences (the spelling docs/language.md uses) highlight in hovers and docblocks.
          aliases: expect.arrayContaining(["Vela", "vela", "vl"]),
          extensions: [".vl"],
          configuration: "./language-configuration.json",
          icon: {
            light: "./images/vela-file-light.png",
            dark: "./images/vela-file-dark.png",
          },
        }),
        expect.objectContaining({
          id: "vela-asm",
          aliases: expect.arrayContaining(["Vela Assembly"]),
          configuration: "./vela-asm-language-configuration.json",
        }),
      ]),
    );

    expect(manifest.contributes.grammars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ language: "vela", scopeName: "source.vela" }),
        expect.objectContaining({ language: "vela-asm", scopeName: "source.vela.asm" }),
      ]),
    );

    expect(manifest.contributes.snippets).toEqual([
      { language: "vela", path: "./snippets/vela.code-snippets" },
    ]);

    const commands = manifest.contributes.commands.map((command: { command: string }) => command.command);
    expect(commands).toEqual(expect.arrayContaining([
      "vela.compileCurrentFile",
      "vela.compileWorkspaceEntry",
      "vela.showAssembly",
      "vela.runCurrentProgram",
      "vela.restartServer",
      "vela.dumpSymbolIndex",
      "vela.showStatus",
    ]));

    expect(manifest.activationEvents).toEqual(expect.arrayContaining([
      "onLanguage:vela",
      "workspaceContains:**/*.vl",
      ...commands.map((command: string) => `onCommand:${command}`),
      "onTaskType:vela",
    ]));
  });

  it("exposes compile, assembly, and run actions in Vela editors", () => {
    const titleCommands = manifest.contributes.menus["editor/title"].map((item: { command: string }) => item.command);
    expect(titleCommands).toEqual([
      "vela.compileCurrentFile",
      "vela.showAssembly",
      "vela.runCurrentProgram",
    ]);
    for (const item of manifest.contributes.menus["editor/title"]) {
      expect(item.when).toContain("resourceLangId == vela");
      expect(item.when).toContain("resourceScheme == file");
    }

    const contextCommands = manifest.contributes.menus["editor/context"].map((item: { command: string }) => item.command);
    expect(contextCommands).toEqual([
      "vela.compileCurrentFile",
      "vela.compileWorkspaceEntry",
      "vela.showAssembly",
      "vela.runCurrentProgram",
    ]);
    expect(manifest.contributes.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "vela.compileCurrentFile", icon: "$(tools)", enablement: "isWorkspaceTrusted" }),
      expect.objectContaining({ command: "vela.compileWorkspaceEntry", enablement: "isWorkspaceTrusted" }),
      expect.objectContaining({ command: "vela.showAssembly", icon: "$(code)", enablement: "isWorkspaceTrusted" }),
      expect.objectContaining({ command: "vela.runCurrentProgram", icon: "$(play)", enablement: "isWorkspaceTrusted" }),
    ]));
  });

  it("permits execution only after workspace trust without disabling activation", () => {
    expect(workspaceExecutionDecision(false)).toEqual({
      allowed: false,
      message: "Vela compile and run operations are disabled until this workspace is trusted.",
    });
    expect(workspaceExecutionDecision(true)).toEqual({ allowed: true });
    expect(manifest.activationEvents).toContain("onLanguage:vela");
  });

  it("contributes resolvable Vela task definitions", () => {
    expect(manifest.contributes.taskDefinitions).toEqual([
      expect.objectContaining({
        type: "vela",
        required: ["action"],
        properties: expect.objectContaining({
          action: expect.objectContaining({
            type: "string",
            enum: ["compileCurrent", "compileWorkspace", "runCurrent"],
          }),
          file: expect.objectContaining({ type: "string" }),
        }),
      }),
    ]);
  });

  it("keeps development commands hidden from the Command Palette until explicitly enabled", () => {
    expect(manifest.contributes.menus.commandPalette).toEqual(
      expect.arrayContaining([
        {
          command: "vela.dumpSymbolIndex",
          when: "config.vela.devCommands.dumpSymbolIndex",
        },
      ]),
    );
  });

  it("contributes server settings with the defaults expected by vela-lsp", () => {
    const properties = manifest.contributes.configuration.properties;

    expect(properties["vela.projectRoot"]).toMatchObject({ type: "string", default: "" });
    expect(properties["vela.stdlibPath"]).toMatchObject({ type: "string", default: "" });
    expect(properties["vela.pythonPath"]).toMatchObject({ type: "string", default: "", scope: "resource" });
    expect(properties["vela.pythonPath"].description).toContain("Compile and assembly require Python 3.12+");
    expect(properties["vela.pythonPath"].description).toContain("CPU simulator requires Python 3.13+");
    expect(properties["vela.requireMainDiagnostic"]).toMatchObject({ type: "string", default: "off" });
    expect(properties["vela.requireMainDiagnostic"].enum).toEqual(["off", "currentFile", "workspaceEntry"]);
    expect(properties["vela.workspaceEntry"]).toMatchObject({ type: "string", default: "" });
    expect(properties["vela.diagnostics.mode"]).toMatchObject({ type: "string", default: "openFiles" });
    expect(properties["vela.diagnostics.mode"].enum).toEqual(["openFiles", "workspace"]);
    expect(properties["vela.inlayHints.parameterNames"]).toMatchObject({ type: "boolean", default: true });
    expect(properties["vela.inlayHints.inferredTypes"]).toMatchObject({ type: "boolean", default: false });
    expect(properties["vela.inlayHints.layout"]).toMatchObject({ type: "boolean", default: false });
    expect(properties["vela.formatting.enabled"]).toMatchObject({ type: "boolean", default: true });
    expect(properties["vela.trace.server"]).toMatchObject({ type: "boolean", default: false });
    expect(properties["vela.devCommands.dumpSymbolIndex"]).toMatchObject({ type: "boolean", default: false });
    expect(properties["vela.statusBar.enabled"]).toMatchObject({ type: "boolean", default: true, scope: "window" });
    expect(properties["vela.cpuSimulatorPath"]).toMatchObject({ type: "string", default: "" });
    for (const setting of ["vela.projectRoot", "vela.stdlibPath", "vela.workspaceEntry", "vela.cpuSimulatorPath"]) {
      expect(properties[setting].scope).toBe("resource");
    }
  });

  it("keeps runtime LSP dependencies available to the packaged server", () => {
    expect(manifest.dependencies).toMatchObject({
      mathjax: "4.1.3",
      "vscode-languageclient": "^10.1.0",
      "vscode-languageserver": "^10.1.0",
      "vscode-languageserver-textdocument": "^1.0.13",
    });
    expect(manifest.overrides).toMatchObject({
      minimatch: "10.2.6",
      "brace-expansion": "5.0.9",
    });
  });
});
