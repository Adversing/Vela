import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Buffer } from "node:buffer";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolvePythonRuntime } from "../src/runtime";

const root = resolve(process.cwd());

function velaFiles(directory: string): string[] {
  return readdirSync(directory).sort().flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      return velaFiles(path);
    }
    return name.endsWith(".vl") ? [path] : [];
  });
}

describe("packaged Vela LSP server", () => {
  it("analyzes the packaged stdlib and the repository examples without errors", async () => {
    const moduleUrl = (path: string) => pathToFileURL(join(root, "ext", "vela-lsp", "dist", path)).href;
    const { WorkspaceIndex } = await import(moduleUrl("workspace/workspaceIndex.js")) as {
      WorkspaceIndex: new (serverRoot: string) => {
        configure(roots: string[], settings: { stdlibPath: string; requireMainDiagnostic: string }): void;
        updateOpenDocument(uri: string, source: string): { analysis: { diagnostics: Array<{ severity: number; message: string; range: { start: { line: number } } }> } };
      };
    };
    const velaRoot = resolve(root, "..", "..", "..");
    const stdlib = join(root, "stdlib");
    const sources = [...velaFiles(stdlib), ...velaFiles(join(velaRoot, "examples"))];
    expect(sources.length).toBeGreaterThan(10);
    const index = new WorkspaceIndex(join(root, "ext", "vela-lsp"));
    index.configure([velaRoot], { stdlibPath: stdlib, requireMainDiagnostic: "off" });
    const errors = sources.flatMap((path) => index.updateOpenDocument(pathToFileURL(path).href, readFileSync(path, "utf8")).analysis.diagnostics
      .filter((diagnostic) => diagnostic.severity === 1)
      .map((diagnostic) => `${path}:${diagnostic.range.start.line}: ${diagnostic.message}`));
    expect(errors).toEqual([]);
  }, 60_000);

  it("starts over stdio and serves real virtual content", async () => {
    const server = join(root, "ext", "vela-lsp", "dist", "server.js");
    const rpc = new JsonRpcProcess(server, root);

    try {
      const initialize = await rpc.request("initialize", {
        processId: process.pid,
        rootUri: pathToFileURL(root).toString(),
        workspaceFolders: [
          {
            uri: pathToFileURL(root).toString(),
            name: "vela-vsc-extension",
          },
        ],
        capabilities: {
          window: {
            showDocument: { support: true },
            workDoneProgress: true,
          },
          workspace: {
            configuration: false,
            textDocumentContent: {},
            workspaceFolders: true,
            fileOperations: {
              didCreate: true,
              willRename: true,
              didRename: true,
              willDelete: true,
              didDelete: true,
            },
          },
          textDocument: {
            synchronization: {
              didSave: true,
            },
            diagnostic: {
              dynamicRegistration: false,
              relatedDocumentSupport: true,
            },
          },
        },
      });

      const capabilities = initialize.result?.capabilities;
      const textDocumentSync = capabilities?.textDocumentSync;
      expect(typeof textDocumentSync === "object" ? textDocumentSync.change : textDocumentSync).toBe(2);
      if (typeof textDocumentSync === "object") {
        expect(textDocumentSync).toMatchObject({ openClose: true, save: { includeText: false } });
      }
      expect(capabilities?.completionProvider?.triggerCharacters).toEqual(expect.arrayContaining([".", ":", "{", "[", "<", "(", ","]));
      expect(capabilities?.signatureHelpProvider?.triggerCharacters).toEqual(expect.arrayContaining(["(", ","]));
      expect(capabilities?.semanticTokensProvider).toMatchObject({ full: { delta: true }, range: true });
      expect(capabilities?.diagnosticProvider).toMatchObject({ interFileDependencies: true, workspaceDiagnostics: true });
      expect(capabilities?.renameProvider).toMatchObject({ prepareProvider: true });
      expect(capabilities).toMatchObject({
        hoverProvider: true,
        declarationProvider: true,
        definitionProvider: true,
        typeDefinitionProvider: true,
        implementationProvider: true,
        referencesProvider: true,
        documentHighlightProvider: true,
        documentSymbolProvider: true,
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true,
        foldingRangeProvider: true,
        selectionRangeProvider: true,
        callHierarchyProvider: true,
        typeHierarchyProvider: true,
      });
      expect(capabilities?.codeActionProvider).toBeTruthy();
      if (typeof capabilities?.codeActionProvider === "object") {
        expect(capabilities.codeActionProvider.codeActionKinds).toEqual(expect.arrayContaining([
          "quickfix",
          "source.organizeImports",
          "refactor.rewrite",
        ]));
      }
      expect(capabilities?.executeCommandProvider?.commands).toEqual(expect.arrayContaining([
        "vela.compileCurrentFile",
        "vela.compileWorkspaceEntry",
        "vela.showAssembly",
        "vela.runCurrentProgram",
        "vela.restartServer",
        "vela.dumpSymbolIndex",
      ]));
      expect(capabilities?.workspace?.fileOperations).toMatchObject({
        didCreate: { filters: [{ pattern: { glob: "**/*.vl" } }] },
        willRename: { filters: [{ pattern: { glob: "**/*.vl" } }] },
        didRename: { filters: [{ pattern: { glob: "**/*.vl" } }] },
        willDelete: { filters: [{ pattern: { glob: "**/*.vl" } }] },
        didDelete: { filters: [{ pattern: { glob: "**/*.vl" } }] },
      });
      expect(capabilities?.workspace?.textDocumentContent?.schemes).toEqual(["vela-asm", "vela-stdlib"]);

      await rpc.notify("initialized", {});
      // The primitives and the core functions are declared in the bundled prelude.
      const prelude = await rpc.request("workspace/textDocumentContent", { uri: "vela-stdlib:/core/prelude.vl" });
      expect(prelude.result?.text).toContain("[[visible]] primitive I16;");
      expect(prelude.result?.text).toContain("[[intrinsic, visible]] U0 Print<T>(T value);");
      expect(prelude.result?.text).toContain("[[visible]] Ptr<U0> Malloc(I16 size) {");

      await rpc.request("shutdown", null);
      await rpc.notify("exit", {});
    } finally {
      await rpc.dispose();
    }
  }, 10000);

  it("runs packaged compile and assembly commands on the current CPU", async () => {
    const server = join(root, "ext", "vela-lsp", "dist", "server.js");
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-packaged-server-"));
    const sourcePath = join(tempRoot, "main.vl");
    const sourceUri = pathToFileURL(sourcePath).toString();
    const rpc = new JsonRpcProcess(server, root);
    try {
      const python = await resolvePythonRuntime({ projectRoot: tempRoot, minimumVersion: [3, 13] });
      expect(python.command, python.error).toBeTruthy();
      const cpuRoot = resolve(root, "..", "..", "..", "..", "CPU");
      expect(existsSync(join(cpuRoot, "src", "cpu", "simulation", "runner.py")), "current CPU checkout must be available for the real RTL smoke test").toBe(true);
      writeFileSync(sourcePath, "module app { I16 Add(I16 a, I16 b) { ret a + b; } I16 main() { I16 result = Add(19, 23); Print(result); ret result; } }");
      await rpc.request("initialize", {
        processId: process.pid,
        rootUri: pathToFileURL(tempRoot).toString(),
        workspaceFolders: [
          {
            uri: pathToFileURL(tempRoot).toString(),
            name: "vela-smoke",
          },
        ],
        capabilities: {
          window: {
            showDocument: { support: true },
            workDoneProgress: true,
          },
          workspace: {
            configuration: false,
            textDocumentContent: {},
            workspaceFolders: true,
          },
          textDocument: {
            synchronization: {
              didSave: true,
            },
          },
        },
      });
      await rpc.notify("initialized", {});

      const compile = await rpc.request("workspace/executeCommand", {
        command: "vela.compileCurrentFile",
        arguments: [{
          uri: sourceUri,
          projectRoot: tempRoot,
          stdlibPath: join(root, "stdlib"),
          pythonCommand: python.command,
        }],
      }, 15000);
      expect(compile.result?.ok, compile.result?.stderr).toBe(true);
      expect(compile.result?.stdout).toContain("[velac] Compiled");
      expect(existsSync(compile.result?.output)).toBe(true);

      const assembly = await rpc.request("workspace/executeCommand", {
        command: "vela.showAssembly",
        arguments: [{
          uri: sourceUri,
          projectRoot: tempRoot,
          stdlibPath: join(root, "stdlib"),
          pythonCommand: python.command,
        }],
      }, 15000);
      expect(assembly.result?.uri).toMatch(/^vela-asm:/u);
      expect(assembly.result?.language).toBe("vela-asm");
      expect(assembly.result?.opened).toBe(true);
      expect(assembly.result?.content.match(/^\s*main:\s*$/gmu)).toHaveLength(1);
      expect(assembly.result?.content).not.toMatch(/^\s*__[A-Za-z0-9_]*(?:\s*:|\s*=)/mu);

      const virtual = await rpc.request("workspace/textDocumentContent", { uri: assembly.result.uri });
      expect(virtual.result?.text).toBe(assembly.result.content);

      const workspaceCompile = await rpc.request("workspace/executeCommand", {
        command: "vela.compileWorkspaceEntry",
        arguments: [{
          projectRoot: tempRoot,
          stdlibPath: join(root, "stdlib"),
          pythonCommand: python.command,
          workspaceEntry: "main.vl",
        }],
      }, 15000);
      expect(workspaceCompile.result?.ok, workspaceCompile.result?.stderr).toBe(true);
      expect(workspaceCompile.result?.output).toBe(join(tempRoot, "main.de1"));

      // This is the actual sibling CPU entry point: it assembles the packaged
      // compiler output and executes Icarus RTL. Missing tools are a failure.
      const run = await rpc.request("workspace/executeCommand", {
        command: "vela.runCurrentProgram",
        arguments: [{
          uri: sourceUri,
          projectRoot: tempRoot,
          stdlibPath: join(root, "stdlib"),
          pythonCommand: python.command,
          cpuSimulatorPath: cpuRoot,
        }],
      }, 65_000);
      expect(run.result?.ok, JSON.stringify(run.result)).toBe(true);
      expect(run.result?.assembly).toBe(join(tempRoot, "main.de1"));
      expect(run.result?.stdout).toContain("Simulation Finished!");
      expect(run.result?.stdout).toMatch(/^\s*R0:\s*42\s*$/mu);

      await rpc.request("shutdown", null);
      await rpc.notify("exit", {});
    } finally {
      await rpc.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 90_000);
});

interface JsonRpcMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: any;
  error?: any;
}

class JsonRpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (response: JsonRpcMessage) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private stdout = Buffer.alloc(0);
  private nextId = 1;
  private stderr = "";

  constructor(server: string, cwd: string) {
    this.child = spawn(process.execPath, [server, "--stdio"], {
      cwd,
      stdio: "pipe",
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
    this.child.on("error", (error) => this.rejectAll(error));
    this.child.on("exit", (code) => {
      if (this.pending.size > 0) {
        this.rejectAll(new Error(`server exited with code ${code}; stderr: ${this.stderr}`));
      }
    });
  }

  request(method: string, params: unknown, timeoutMs = 8000): Promise<JsonRpcMessage> {
    const id = this.nextId++;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`Timed out waiting for ${method}; stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
    });
  }

  async notify(method: string, params: unknown): Promise<void> {
    this.send({ jsonrpc: "2.0", method, params });
  }

  async dispose(): Promise<void> {
    const pid = this.child.pid;
    if (!pid || this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
      const terminated = spawnSync(join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(pid), "/t", "/f"], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
        stdio: "pipe",
      });
      if (terminated.error) {
        this.child.kill("SIGKILL");
        throw terminated.error;
      }
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          throw error;
        }
      }
    }
  }

  private send(message: unknown): void {
    const body = JSON.stringify(message);
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  }

  private handleStdout(chunk: Buffer): void {
    this.stdout = Buffer.concat([this.stdout, chunk]);
    while (true) {
      const headerEnd = this.stdout.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        return;
      }
      const header = this.stdout.subarray(0, headerEnd).toString("utf8");
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lengthMatch) {
        throw new Error(`Missing Content-Length in server response header: ${header}`);
      }
      const length = Number(lengthMatch[1]);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + length;
      if (this.stdout.length < bodyEnd) {
        return;
      }
      const raw = this.stdout.subarray(bodyStart, bodyEnd).toString("utf8");
      this.stdout = this.stdout.subarray(bodyEnd);
      const message = JSON.parse(raw) as JsonRpcMessage;
      if (typeof message.id === "number" && typeof message.method === "string") {
        this.respondToServerRequest(message);
        continue;
      }
      if (typeof message.id !== "number") {
        continue;
      }
      const pending = this.pending.get(message.id);
      if (!pending) {
        continue;
      }
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(JSON.stringify(message.error)));
      } else {
        pending.resolve(message);
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private respondToServerRequest(message: JsonRpcMessage): void {
    switch (message.method) {
      case "window/workDoneProgress/create":
        this.send({ jsonrpc: "2.0", id: message.id, result: null });
        return;
      case "window/showDocument":
        this.send({ jsonrpc: "2.0", id: message.id, result: { success: true } });
        return;
      default:
        this.send({ jsonrpc: "2.0", id: message.id, result: null });
    }
  }
}
