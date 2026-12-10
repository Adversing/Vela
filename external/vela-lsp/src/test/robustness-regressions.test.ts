import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { findPythonCommand } from "./python.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

type JsonRpcId = number | string;
type JsonRpcMessage = { id?: JsonRpcId; method?: string; params?: any; result?: any; error?: any };

const lspRoot = resolve(".");

beforeAll(() => {
  execFileSync(process.execPath, [resolve(lspRoot, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], {
    cwd: lspRoot,
    stdio: "pipe",
  });
});

describe("server and workspace robustness", () => {
  it("R2 one diagnostics strategy", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-diagnostics-strategy-"));
    const sourcePath = join(tempRoot, "main.vl");
    const sourceUri = pathToFileURL(sourcePath).toString();
    const source = "module app { I16 main() { ret MissingValue; } }";
    writeFileSync(sourcePath, source);

    const pull = new TestServer(lspRoot, { diagnostic: true });
    const push = new TestServer(lspRoot, { diagnostic: false });
    try {
      const pullInitialization = await pull.initialize(tempRoot);
      expect(pullInitialization.result?.capabilities?.diagnosticProvider).toMatchObject({
        interFileDependencies: true,
        workspaceDiagnostics: true,
      });
      pull.notify("initialized", {});
      await pull.ready();
      const pullPublishBaseline = pull.notificationCount("textDocument/publishDiagnostics");
      pull.notify("textDocument/didOpen", {
        textDocument: { uri: sourceUri, languageId: "vela", version: 1, text: source },
      });
      const report = await pull.request("textDocument/diagnostic", { textDocument: { uri: sourceUri } });
      expect(diagnosticCodes(report.result)).toContain("vela.sem.unknownIdentifier");
      await delay(300);
      expect(pull.notificationCount("textDocument/publishDiagnostics")).toBe(pullPublishBaseline);

      const pushInitialization = await push.initialize(tempRoot);
      expect(pushInitialization.result?.capabilities?.diagnosticProvider).toBeUndefined();
      push.notify("initialized", {});
      await push.ready();
      const published = push.waitForNotification("textDocument/publishDiagnostics", (message) =>
        message.params?.uri === sourceUri && diagnosticCodes(message.params).includes("vela.sem.unknownIdentifier"));
      push.notify("textDocument/didOpen", {
        textDocument: { uri: sourceUri, languageId: "vela", version: 1, text: source },
      });
      expect(diagnosticCodes((await published).params)).toContain("vela.sem.unknownIdentifier");
      const unsupportedPull = await push.request("textDocument/diagnostic", { textDocument: { uri: sourceUri } });
      expect(unsupportedPull.result).toMatchObject({ kind: "full", items: [] });

      const encodedUri = sourceUri.replace(/main\.vl$/u, "main.%76l").replace(/^file:/u, "FILE:");
      const valid = "module app { I16 main() { ret 0; } }";
      const encodedPublish = push.waitForNotification("textDocument/publishDiagnostics", (message) =>
        message.params?.uri === encodedUri && diagnosticCodes(message.params).length === 0);
      push.notify("textDocument/didOpen", {
        textDocument: { uri: encodedUri, languageId: "vela", version: 2, text: valid },
      });
      expect((await encodedPublish).params?.uri).toBe(encodedUri);

      const encodedClear = push.waitForNextNotification("textDocument/publishDiagnostics", (message) =>
        message.params?.uri === encodedUri && diagnosticCodes(message.params).length === 0);
      const canonicalRepublish = push.waitForNextNotification("textDocument/publishDiagnostics", (message) =>
        message.params?.uri === sourceUri && diagnosticCodes(message.params).includes("vela.sem.unknownIdentifier"));
      push.notify("textDocument/didClose", { textDocument: { uri: encodedUri } });
      expect((await encodedClear).params?.uri).toBe(encodedUri);
      expect((await canonicalRepublish).params?.uri).toBe(sourceUri);
    } finally {
      await Promise.allSettled([pull.shutdown(), push.shutdown()]);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("R2 one diagnostics strategy accepts command-scoped CPU paths", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-command-cpu-"));
    const projectRoot = join(tempRoot, "project");
    const simulatorRoot = join(projectRoot, "resource-cpu");
    const sourcePath = join(projectRoot, "main.vl");
    const sourceUri = pathToFileURL(sourcePath).toString();
    const pythonCommand = findPythonCommand();
    mkdirSync(join(simulatorRoot, "src", "cpu", "simulation"), { recursive: true });
    writeFileSync(sourcePath, "module app { U0 main() { ret; } }");
    writeFileSync(join(simulatorRoot, "src", "cpu", "simulation", "runner.py"), "def run_snapshot(program_text, mem_start=0, mem_end=255):\n    return {'registers': {}, 'log': 'resource-scoped cpu'}\n");
    const server = new TestServer(lspRoot, { diagnostic: true });
    try {
      await server.initialize(projectRoot);
      server.notify("initialized", {});
      await server.ready();
      server.notify("textDocument/didOpen", {
        textDocument: { uri: sourceUri, languageId: "vela", version: 1, text: "module app { U0 main() { ret; } }" },
      });
      const result = await server.request("workspace/executeCommand", {
        command: "vela.runCurrentProgram",
        arguments: [{ uri: sourceUri, projectRoot, cpuSimulatorPath: "resource-cpu", pythonCommand }],
      }, 15_000);
      expect(result.result).toMatchObject({ ok: true });
      expect(result.result?.stdout).toContain("resource-scoped cpu");
    } finally {
      await server.terminateIfRunning();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it("R3 canonical Windows URIs", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-canonical-uri-"));
    try {
      const sourcePath = join(tempRoot, "CanonicalProbe.vl");
      const canonicalUri = pathToFileURL(sourcePath).toString();
      const encodedUri = canonicalUri.replace("CanonicalProbe.vl", "%43anonicalProbe.vl");
      const encodedExtensionUri = canonicalUri.replace(/\.vl$/u, ".%76l");
      const upperSchemeUri = encodedExtensionUri.replace(/^file:/u, "FILE:");
      const localhostUri = canonicalUri.replace(/^file:\/\/\//u, "file://localhost/");
      const windowsVariant = process.platform === "win32"
        ? encodedUri.replace(/^file:\/\/\/([A-Z]):/u, (_match, drive: string) => `file:///${drive.toLowerCase()}:`).toLowerCase()
        : encodedUri;
      const source = "module app { I16 CanonicalProbe() { ret 1; } I16 main() { ret CanonicalProbe(); } }";
      const index = new WorkspaceIndex(join(tempRoot, "server"));
      // Every analysis loads the prelude from the stdlib.
      index.configure([tempRoot], { stdlibPath: resolve("..", "..", "stdlib") });

      const first = index.updateOpenDocument(windowsVariant, source, 1);
      const second = index.updateOpenDocument(canonicalUri, source, 2);

      expect(first.uri).toBe(second.uri);
      expect(index.get(windowsVariant)).toBe(index.get(canonicalUri));
      expect(index.canonicalUri(upperSchemeUri)).toBe(index.canonicalUri(canonicalUri));
      expect(index.canonicalUri(localhostUri)).toBe(index.canonicalUri(canonicalUri));
      expect(index.get(`${canonicalUri}?revision=1`)).toBeUndefined();
      expect(index.get(`${canonicalUri}#fragment`)).toBeUndefined();
      expect(() => index.updateOpenDocument(`${canonicalUri}?revision=1`, source, 3)).toThrow(/query or fragment/i);
      expect(() => index.updateOpenDocument(`${canonicalUri}#fragment`, source, 3)).toThrow(/query or fragment/i);
      expect(index.canonicalUri("https://example.test/CanonicalProbe.vl")).toBe("https://example.test/CanonicalProbe.vl");
      // One workspace file for every spelling of its URI; the stdlib files the analysis loads are the default library.
      const workspaceFiles = () => index.allFiles().filter((state) => !state.defaultLibrary);
      expect(workspaceFiles()).toHaveLength(1);
      const definitions = index.allSymbols().filter((symbol) => symbol.name === "CanonicalProbe");
      expect(definitions).toHaveLength(1);
      expect(index.referencesFor(definitions[0]!.id, false)).toHaveLength(1);
      expect(index.diagnostics(windowsVariant)).toEqual(index.diagnostics(canonicalUri));

      index.removeFile(encodedUri);
      expect(workspaceFiles()).toHaveLength(0);
      expect(index.allSymbols().filter((symbol) => symbol.name === "CanonicalProbe")).toHaveLength(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("R4 debounced document analysis", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-analysis-debounce-"));
    const sourcePath = join(tempRoot, "main.vl");
    const sourceUri = pathToFileURL(sourcePath).toString();
    const initial = "module app { I16 main() { ret 0; } }";
    writeFileSync(sourcePath, initial);
    const server = new TestServer(lspRoot, { diagnostic: true, trace: true });

    try {
      await server.initialize(tempRoot);
      server.notify("initialized", {});
      await server.ready();
      server.notify("textDocument/didOpen", {
        textDocument: { uri: sourceUri, languageId: "vela", version: 1, text: initial },
      });
      await server.waitForTrace("document.reindexed", (payload) => payload.version === 1);

      for (let version = 2; version <= 4; version++) {
        server.notify("textDocument/didChange", {
          textDocument: { uri: sourceUri, version },
          contentChanges: [{ text: `module app { I16 Probe${version}() { ret ${version}; } I16 main() { ret Probe${version}(); } }` }],
        });
      }
      await server.waitForTrace("document.reindexed", (payload) => payload.reason === "debounce" && payload.version === 4);
      await delay(250);
      expect(server.traces("document.reindexed").filter((payload) => payload.reason === "debounce")).toEqual([
        expect.objectContaining({ version: 4 }),
      ]);

      const requestSource = "module app { I16 ImmediateProbe() { ret 5; } I16 main() { ret ImmediateProbe(); } }";
      server.notify("textDocument/didChange", {
        textDocument: { uri: sourceUri, version: 5 },
        contentChanges: [{ text: requestSource }],
      });
      const symbols = await server.request("textDocument/documentSymbol", { textDocument: { uri: sourceUri } });
      expect(JSON.stringify(symbols.result)).toContain("ImmediateProbe");
      await server.waitForTrace("document.reindexed", (payload) => payload.reason === "flush" && payload.version === 5);

      server.notify("textDocument/didChange", {
        textDocument: { uri: sourceUri, version: 6 },
        contentChanges: [{ text: "module app { I16 SavedProbe() { ret 6; } I16 main() { ret SavedProbe(); } }" }],
      });
      server.notify("textDocument/didSave", { textDocument: { uri: sourceUri } });
      await server.waitForTrace("document.reindexed", (payload) => payload.reason === "flush" && payload.version === 6);

      server.notify("textDocument/didChange", {
        textDocument: { uri: sourceUri, version: 7 },
        contentChanges: [{ text: "module app { I16 ClosedProbe() { ret 7; } I16 main() { ret ClosedProbe(); } }" }],
      });
      server.notify("textDocument/didClose", { textDocument: { uri: sourceUri } });
      await server.waitForTrace("document.reindexed", (payload) => payload.reason === "flush" && payload.version === 7);
      await delay(250);
      expect(server.traces("document.reindexed").some((payload) => payload.reason === "debounce" && payload.version >= 5)).toBe(false);

      const equivalentUri = sourceUri.replace(/main\.vl$/u, "main.%76l");
      const authoritativeSource = "module app { I16 AuthoritativeProbe() { ret 10; } I16 main() { ret AuthoritativeProbe(); } }";
      const staleSource = "module app { I16 StaleProbe() { ret 1; } I16 main() { ret StaleProbe(); } }";
      server.notify("textDocument/didOpen", {
        textDocument: { uri: sourceUri, languageId: "vela", version: 10, text: authoritativeSource },
      });
      server.notify("textDocument/didOpen", {
        textDocument: { uri: equivalentUri, languageId: "vela", version: 1, text: staleSource },
      });
      const authoritativeSymbols = await server.request("textDocument/documentSymbol", { textDocument: { uri: equivalentUri } });
      expect(JSON.stringify(authoritativeSymbols.result)).toContain("AuthoritativeProbe");
      expect(JSON.stringify(authoritativeSymbols.result)).not.toContain("StaleProbe");
      expect(server.traces("document.reindexed").some((payload) => payload.version === 1 && payload.rawUri === equivalentUri)).toBe(false);

      server.notify("textDocument/didClose", { textDocument: { uri: sourceUri } });
      await server.waitForTrace("document.reindexed", (payload) =>
        payload.reason === "fallback" && payload.version === 1 && payload.rawUri === equivalentUri);
      const fallbackSymbols = await server.request("textDocument/documentSymbol", { textDocument: { uri: equivalentUri } });
      expect(JSON.stringify(fallbackSymbols.result)).toContain("StaleProbe");
      expect(JSON.stringify(fallbackSymbols.result)).not.toContain("AuthoritativeProbe");

      server.notify("textDocument/didOpen", {
        textDocument: { uri: sourceUri, languageId: "vela", version: 11, text: initial },
      });
      server.notify("textDocument/didChange", {
        textDocument: { uri: sourceUri, version: 12 },
        contentChanges: [{ text: requestSource }],
      });
      const shutdownStarted = Date.now();
      await server.shutdown();
      expect(Date.now() - shutdownStarted).toBeLessThan(2_000);
    } finally {
      await server.terminateIfRunning();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it("R5 resilient workspace indexing", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-index-race-"));
    const outsideRoot = mkdtempSync(join(tmpdir(), "vela-index-outside-"));
    const volatileRoot = join(tempRoot, "volatile");
    mkdirSync(volatileRoot, { recursive: true });
    writeFileSync(join(tempRoot, "stable.vl"), "module stable { import volatile::{*}; I16 main() { ret 0; } }");
    let remover: ReturnType<typeof spawn> | undefined;
    try {
      const index = new WorkspaceIndex(join(tempRoot, "server"));
      // Every analysis loads the prelude from the stdlib.
      index.configure([tempRoot], { stdlibPath: resolve("..", "..", "stdlib") });
      const stableUri = pathToFileURL(join(tempRoot, "stable.vl")).toString();
      index.indexWorkspace();
      writeFileSync(join(tempRoot, "stable.vl"), "module stable { I16 RefreshedProbe() { ret 1; } I16 main() { ret RefreshedProbe(); } }");
      const refreshed = index.indexWorkspace();
      expect(refreshed.errors).toEqual([]);
      expect(index.allSymbols().some((symbol) => symbol.name === "RefreshedProbe")).toBe(true);

      index.updateOpenDocument(stableUri, "module stable { I16 OpenProbe() { ret 2; } I16 main() { ret OpenProbe(); } }", 10);
      writeFileSync(join(tempRoot, "stable.vl"), "module stable { I16 DiskProbe() { ret 3; } I16 main() { ret DiskProbe(); } }");
      index.indexWorkspace();
      expect(index.allSymbols().some((symbol) => symbol.name === "OpenProbe")).toBe(true);
      expect(index.allSymbols().some((symbol) => symbol.name === "DiskProbe")).toBe(false);

      const outsidePath = join(outsideRoot, "outside.vl");
      const outsideUri = pathToFileURL(outsidePath).toString();
      writeFileSync(outsidePath, "module outside { I16 OutsideProbe() { ret 4; } }");
      index.updateOpenDocument(outsideUri, "module outside { I16 OutsideProbe() { ret 4; } }", 1);
      index.indexWorkspace();
      expect(index.get(outsideUri)?.open).toBe(true);
      expect(index.allSymbols().some((symbol) => symbol.name === "OutsideProbe")).toBe(true);
      index.closeDocument(outsideUri);
      expect(index.get(outsideUri)).toBeUndefined();
      expect(index.allSymbols().some((symbol) => symbol.name === "OutsideProbe")).toBe(false);

      index.closeDocument(stableUri);
      expect(index.allSymbols().some((symbol) => symbol.name === "DiskProbe")).toBe(true);
      index.updateOpenDocument(stableUri, "module stable { I16 DiskProbe() { ret 3; } I16 main() { ret DiskProbe(); } }", 42);
      index.closeDocument(stableUri);
      expect(index.get(stableUri)).toMatchObject({ open: false, version: undefined });
      unlinkSync(join(tempRoot, "stable.vl"));
      index.indexWorkspace();
      expect(index.get(stableUri)).toBeUndefined();
      expect(index.allSymbols().some((symbol) => symbol.name === "DiskProbe")).toBe(false);

      for (let file = 0; file < 600; file++) {
        // A file declares one module named like the file (§3.5).
        const name = `race_${file.toString().padStart(4, "0")}`;
        writeFileSync(join(volatileRoot, `${name}.vl`), `module ${name} { [[visible]] I16 Value${file}() { ret ${file}; } }`);
      }
      const consumerPath = join(tempRoot, "consumer.vl");
      const consumerUri = pathToFileURL(consumerPath).toString();
      writeFileSync(consumerPath, "module consumer { import volatile::{*}; import volatile::race_0000::{Value0}; I16 main() { ret Value0() + race_0001::Value1(); } }");
      index.indexWorkspace();
      expect(index.allSymbols().some((symbol) => symbol.name.startsWith("Value"))).toBe(true);
      expect(index.lspDiagnostics(consumerUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      const tombstoneRoot = `${volatileRoot}-removed`;
      remover = spawn(process.execPath, ["-e", [
        "const { renameSync, rmSync } = require('node:fs');",
        "const target = process.argv[1];",
        "const tombstone = process.argv[2];",
        "const deadline = Date.now() + 5000;",
        "function removeAtomically() {",
        "  try {",
        "    renameSync(target, tombstone);",
        "    rmSync(tombstone, { recursive: true, force: true });",
        "  } catch (error) {",
        "    if (Date.now() < deadline) return setTimeout(removeAtomically, 1);",
        "    throw error;",
        "  }",
        "}",
        "process.stdout.write('ready\\n');",
        "setTimeout(removeAtomically, 25);",
      ].join(""), volatileRoot, tombstoneRoot], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise<void>((resolvePromise, reject) => {
        remover!.once("error", reject);
        remover!.stdout!.once("data", () => resolvePromise());
      });
      const result = index.indexWorkspace();
      await new Promise<void>((resolvePromise, reject) => {
        if (remover!.exitCode !== null) {
          resolvePromise();
          return;
        }
        remover!.once("error", reject);
        remover!.once("exit", () => resolvePromise());
      });

      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors.every((error) => error.path && error.message)).toBe(true);
      expect(result.errors.some((error) => ["readDirectory", "readFile", "stat"].includes(error.operation))).toBe(true);
      expect(index.allSymbols().some((symbol) => symbol.name.startsWith("Value"))).toBe(false);
      // The compiler's "undefined module or folder 'volatile'" on the imports, then the names they no longer bind.
      expect(index.lspDiagnostics(consumerUri).some((diagnostic) => diagnostic.code === "vela.sem.undefinedPath")).toBe(true);
      expect(index.lspDiagnostics(consumerUri).some((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier")).toBe(true);
    } finally {
      if (remover && remover.exitCode === null) {
        remover.kill();
      }
      rmSync(tempRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  }, 20_000);
});

class TestServer {
  private readonly child;
  private buffer = Buffer.alloc(0);
  private stderr = "";
  private nextId = 1;
  private configurationRequests = 0;
  private exited = false;
  private readonly messages: JsonRpcMessage[] = [];
  private readonly pending = new Map<JsonRpcId, {
    resolve: (message: JsonRpcMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private readonly waiters: {
    method: string;
    predicate: (message: JsonRpcMessage) => boolean;
    resolve: (message: JsonRpcMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  private readonly exitPromise: Promise<number | null>;

  constructor(private readonly root: string, private readonly options: { diagnostic: boolean; trace?: boolean }) {
    this.child = spawn(process.execPath, [resolve(root, "dist", "server.js"), "--stdio"], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pump();
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.exitPromise = new Promise((resolvePromise) => {
      this.child.once("exit", (code) => {
        this.exited = true;
        resolvePromise(code);
      });
    });
  }

  initialize(workspaceRoot: string): Promise<JsonRpcMessage> {
    return this.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(workspaceRoot).toString(),
      workspaceFolders: [{ uri: pathToFileURL(workspaceRoot).toString(), name: "test" }],
      capabilities: {
        workspace: { configuration: true, workspaceFolders: false },
        textDocument: this.options.diagnostic ? { diagnostic: {} } : {},
      },
    });
  }

  async ready(): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (this.configurationRequests === 0) {
      if (Date.now() >= deadline) {
        throw new Error(`workspace/configuration timeout${this.stderr ? `: ${this.stderr}` : ""}`);
      }
      await delay(10);
    }
  }

  request(method: string, params: unknown, timeoutMs = 5_000): Promise<JsonRpcMessage> {
    const id = this.nextId++;
    const promise = new Promise<JsonRpcMessage>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timeout${this.stderr ? `: ${this.stderr}` : ""}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
    });
    this.send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  notificationCount(method: string): number {
    return this.messages.filter((message) => message.method === method).length;
  }

  traces(event: string): any[] {
    return this.messages
      .filter((message) => message.method === "window/logMessage")
      .map((message) => parseTrace(message.params?.message))
      .filter((payload) => payload?.event === event);
  }

  waitForTrace(event: string, predicate: (payload: any) => boolean = () => true): Promise<any> {
    return this.waitForNotification("window/logMessage", (message) => {
      const payload = parseTrace(message.params?.message);
      return payload?.event === event && predicate(payload);
    }).then((message) => parseTrace(message.params?.message));
  }

  waitForNotification(method: string, predicate: (message: JsonRpcMessage) => boolean = () => true, timeoutMs = 5_000): Promise<JsonRpcMessage> {
    const existing = this.messages.find((message) => message.method === method && predicate(message));
    if (existing) {
      return Promise.resolve(existing);
    }
    return this.waitForNextNotification(method, predicate, timeoutMs);
  }

  waitForNextNotification(method: string, predicate: (message: JsonRpcMessage) => boolean = () => true, timeoutMs = 5_000): Promise<JsonRpcMessage> {
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.reject === reject);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        reject(new Error(`${method} notification timeout${this.stderr ? `: ${this.stderr}` : ""}`));
      }, timeoutMs);
      this.waiters.push({ method, predicate, resolve: resolvePromise, reject, timer });
    });
  }

  async shutdown(): Promise<void> {
    if (this.exited) {
      return;
    }
    const response = await this.request("shutdown", null);
    expect(response.error).toBeUndefined();
    this.notify("exit", null);
    expect(await this.exitPromise).toBe(0);
  }

  async terminateIfRunning(): Promise<void> {
    if (this.exited) {
      return;
    }
    this.child.kill();
    await this.exitPromise;
  }

  private send(message: unknown): void {
    this.child.stdin.write(encode(message));
  }

  private pump(): void {
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString("utf8");
      const lengthMatch = /Content-Length: *(\d+)/iu.exec(header);
      if (!lengthMatch) {
        throw new Error("missing Content-Length header");
      }
      const length = Number(lengthMatch[1]);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) {
        return;
      }
      const message = JSON.parse(this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8")) as JsonRpcMessage;
      this.buffer = this.buffer.subarray(bodyStart + length);
      this.handle(message);
    }
  }

  private handle(message: JsonRpcMessage): void {
    if (message.id !== undefined && message.method) {
      if (message.method === "workspace/configuration") {
        this.configurationRequests++;
        this.send({ jsonrpc: "2.0", id: message.id, result: [{ trace: { server: this.options.trace === true } }] });
      } else {
        this.send({ jsonrpc: "2.0", id: message.id, result: null });
      }
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    this.messages.push(message);
    for (let index = this.waiters.length - 1; index >= 0; index--) {
      const waiter = this.waiters[index]!;
      if (waiter.method === message.method && waiter.predicate(message)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  }
}

function encode(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function parseTrace(value: unknown): any {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function diagnosticCodes(value: any): string[] {
  const items = Array.isArray(value?.items) ? value.items : Array.isArray(value?.diagnostics) ? value.diagnostics : [];
  return items.map((item: any) => item.code).filter((code: unknown): code is string => typeof code === "string");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}
