import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from "vscode-jsonrpc/node";
import { describe, expect, it } from "vitest";
import { resolvePythonRuntime } from "../src/runtime";

const root = resolve(process.cwd());
const cpuRoot = resolve(root, "..", "..", "..", "..", "CPU");
type Position = { line: number; character: number };
type Diagnostic = { severity?: number; message: string };
type CompileResult = { ok: boolean; stdout?: string; stderr?: string; output?: string };

// PROMPT 3.2: objects are values; Ptr<T> and Ref<T> are explicit. Each case keeps the property of its old
// class-reference counterpart, written in the new model, and runs on the CPU when it has a value.
describe("packaged object-model semantics", () => {
  it("serves source signatures and executes recursive pointer fields, forward aliases and reference calls", async () => {
    const source = `module app {
      alias Earlier <- Later;
      class Holder {
        Earlier item;
        OnAlloc(Ptr<Node> seed) { item = seed; }
        Ptr<Node> Echo(Ptr<Node> p) { ret p; }
      }
      alias Later <- Ptr<Node>;
      class Node {
        [[get, set]] Ptr<Node> next;
        I16 value;
        OnAlloc(Ptr<Node> tail, I16 v) { next = tail; value = v; }
        U0 Bump(Ref<Node> p) { p.value += 1; }
      }
      I16 Read(Ref<Node> p) { ret p.value; }
      Ptr<Ptr<Node>> Raw(Ptr<Ptr<Node>> p) { ret p; }
      I16 main() {
        Node a = Init<Node>(tail: null, v: 20);
        Node b = Init<Node>(tail: a.Pointer(), v: 30);
        Holder holder = Init<Holder>(seed: b.Pointer());
        Ptr<Node> same = holder.Echo(b.GetNext());
        b.SetNext(a.Pointer());
        b.Bump(same[0].Reference());
        Ptr<Ptr<Node>> none = Raw(null);
        I16 result = Read(holder.item.next[0].Reference()) + Read(a.Reference());
        ret result;
      }
    }`;
    await withProject(source, {}, async (project) => {
      expect(await project.errors()).toEqual([]);
      for (const [call, offset, detail, signature] of [
        ["holder.Echo(", 7, "Ptr<Node> Echo(Ptr<Node> p)", "Ptr<Node> Holder.Echo(Ptr<Node> p)"],
        ["Read(holder", 0, "I16 Read(Ref<Node> p)", "I16 Read(Ref<Node> p)"],
        ["Raw(null)", 0, "Ptr<Ptr<Node>> Raw(Ptr<Ptr<Node>> p)", "Ptr<Ptr<Node>> Raw(Ptr<Ptr<Node>> p)"],
      ] as const) {
        const position = positionAt(source, call, offset);
        const hover = await project.rpc.request<{ contents: { value: string } }>("textDocument/hover", {
          textDocument: { uri: project.uri }, position,
        });
        expect(hover?.contents.value).toContain(detail);
        const completion = await project.rpc.request<Array<{ label: string; detail?: string }> | { items: Array<{ label: string; detail?: string }> }>("textDocument/completion", {
          textDocument: { uri: project.uri }, position,
        });
        const items = Array.isArray(completion) ? completion : completion.items;
        expect(items.find((item) => item.label === call.slice(offset).split("(")[0])?.detail).toBe(detail);
        const help = await project.rpc.request<{ signatures: Array<{ label: string }> }>("textDocument/signatureHelp", {
          textDocument: { uri: project.uri }, position: positionAt(source, call, call.indexOf("(") + 1),
        });
        expect(help?.signatures[0]?.label).toBe(signature);
      }
      const constructor = await project.rpc.request<{ signatures: Array<{ label: string }> }>("textDocument/signatureHelp", {
        textDocument: { uri: project.uri }, position: positionAt(source, "Init<Holder>(", "Init<Holder>(".length),
      });
      expect(constructor?.signatures[0]?.label).toBe("Holder Init<Holder>(Ptr<Node> seed)");
      await project.expectRtlResult(42);
    });
  }, 60_000);

  it("resolves private imported constructor, field and method types without exposing the private alias", async () => {
    // `other` is a copy of the item `api` holds; Echo reaches the item of `api` itself.
    const source = `module app {
      import lib::api::{Api, Make};
      I16 main() {
        Api api = Make();
        Api other = Init<Api>(value: api.Get()[0]);
        other.Echo(api.Get()).value += 1;
        I16 result = api.Read() + other.Read() - 41;
        ret result;
      }
    }`;
    await withProject(source, {
      "lib/hidden.vl": `module hidden {
        [[visible]] class Item { [[visible]] I16 value; OnAlloc(I16 v) { value = v; } }
      }`,
      // Private is private to module api; it may appear in the public signatures of Api.
      "lib/api.vl": `module api {
        import lib::hidden::{Item};
        alias Private <- Item;
        [[visible]] class Api {
          [[visible]] Private item;
          OnAlloc(Private value) { item = value; }
          [[visible]] Ptr<Private> Echo(Ptr<Private> value) { ret value; }
          [[visible]] Ptr<Private> Get() { ret item.Pointer(); }
          [[visible]] I16 Read() { ret item.value; }
        }
        [[visible]] Api Make() { ret Init<Api>(value: Init<Item>(v: 41)); }
      }`,
    }, async (project) => {
      expect(await project.errors()).toEqual([]);
      const help = await project.rpc.request<{ signatures: Array<{ label: string }> }>("textDocument/signatureHelp", {
        textDocument: { uri: project.uri }, position: positionAt(source, "other.Echo(", "other.Echo(".length),
      });
      expect(help?.signatures[0]?.label).toBe("Ptr<Private> Api.Echo(Ptr<Private> value)");
      await project.expectRtlResult(42);
      await project.replace("module app { import lib::api::{Api}; Private leaked = null; I16 main() { ret 0; } }");
      expect((await project.errors()).map((item) => item.message).join("\n")).toContain("unknown type 'Private'");
      const compile = await project.compile();
      expect(compile.ok).toBe(false);
      expect(compile.stderr).toContain("unknown type 'Private'");
    });
  }, 60_000);

  it("executes stdlib Bool objects built from B8 values through class parameters", async () => {
    const source = `module app {
      import stdlib::types::bool::{Bool};
      class Holder { Bool flag; OnAlloc(Bool p) { flag = p; } }
      Bool Echo(Bool p) { ret p; }
      I16 main() {
        Bool first = true;
        Bool second = 1 < 2;
        Holder holder = Init<Holder>(p: first);
        holder.flag = second;
        B8 same = first.And(Echo(holder.flag));
        I16 result = 0;
        if (same) { result = 42; }
        ret result;
      }
    }`;
    await withProject(source, {}, async (project) => {
      expect(await project.errors()).toEqual([]);
      await project.expectRtlResult(42);
    });
  }, 60_000);

  it("executes receivers reached through pointers at their object addresses with multidispatch ordering intact", async () => {
    const source = `module app {
      class Box {
        I16 value;
        OnAlloc() { value = 20; }
        U0 Bump(I16 delta) { value += delta; }
        I16 Value() { ret value; }
      }
      Box first = Init<Box>();
      Box second = Init<Box>();
      I16 order = 0;
      Ptr<Box> First() { order = order * 10 + 1; ret first.Pointer(); }
      Ptr<Box> Second() { order = order * 10 + 2; ret second.Pointer(); }
      I16 Delta() { order = order * 10 + 3; ret 1; }
      I16 main() {
        {First()[0], Second()[0]}.Bump(Delta());
        Ptr<Box> pointer = first.Pointer();
        I16 result = pointer[0].Value() + second.Value();
        if (order != 312) { ret 0; }
        ret result;
      }
    }`;
    await withProject(source, {}, async (project) => {
      expect(await project.errors()).toEqual([]);
      await project.expectRtlResult(42);
    });
  }, 60_000);

  const bool = "import stdlib::types::bool::{Bool};";
  it.each([
    ["nested pointer", "class Box {} U0 Take(Ptr<Ptr<Box>> p) {} I16 main() { Ptr<Box> value = null; Take(value); ret 0; }", "argument 1 of Take expects Ptr<Ptr<Box>>, got Ptr<Box>"],
    ["pointer alias provenance", "class Box {} alias P <- Ptr<Box>; U0 Take(Ptr<P> p) {} I16 main() { P value = null; Take(value); ret 0; }", "argument 1 of Take expects Ptr<P>, got P"],
    ["nominal identity", "class Box {} class Other {} U0 Take(Box p) {} I16 main() { Other value; Take(value); ret 0; }", "argument 1 of Take expects Box, got Other: objects are copied only between the same class; use value.Reference() or value.Pointer()"],
    ["Bool argument", `${bool} U0 Take(Bool p) {} I16 main() { Take(1); ret 0; }`, "argument 1 of Take expects Bool, got I16"],
    ["Bool return", `${bool} Bool Bad() { ret 1; } I16 main() { ret 0; }`, "function 'Bad' returns Bool, got I16"],
    ["Bool assignment", `${bool} I16 main() { Bool flag = true; flag = 1; ret 0; }`, "cannot assign I16 to Bool"],
    ["Bool constructor", `${bool} class Holder { OnAlloc(Bool p) {} } I16 main() { Holder h = Init<Holder>(p: 1); ret 0; }`, "argument 'p' of Init<Holder> expects Bool, got I16"],
  ])("rejects %s in both the packaged server and compiler", async (_name, body, expected) => {
    await withProject(`module app { ${body} }`, {}, async (project) => {
      expect((await project.errors()).map((item) => item.message.split("\n")[0])).toEqual([expected]);
      const compile = await project.compile();
      expect(compile.ok).toBe(false);
      expect(compile.stderr).toContain(`error: ${expected}`);
    });
  }, 30_000);
});

// PROMPT 3.0/3.6: the shared static Bool objects are gone. `true` and `false` are B8 literals, Bool is an
// ordinary box class, and no runtime guard protects static memory.
describe("packaged B8 literals and Bool box objects", () => {
  it("types the literals as B8 values and executes calls, returns, fields and short circuiting", async () => {
    const source = `module app {
      import stdlib::types::bool::{Bool};
      B8 Echo(B8 p) { ret p; }
      B8 Small(I16 n) { ret n < 2; }
      class Holder {
        Bool flag;
        OnAlloc(Bool p) { flag = p; }
        B8 Get() { ret flag.GetValue(); }
      }
      I16 calls = 0;
      B8 Touch() { calls += 1; ret true; }
      I16 main() {
        B8 t = true;
        B8 f = false;
        Holder holder = Init<Holder>(p: false);
        holder.flag = Echo(true);
        B8 small = Small(1);
        B8 result = (small && !f) || Touch();
        if (f && Touch()) { ret 0; }
        if (t || Touch()) { result = holder.Get(); }
        if (calls != 0 || !result) { ret 0; }
        ret 42;
      }
    }`;
    await withProject(source, {}, async (project) => {
      expect(await project.errors()).toEqual([]);
      const position = positionAt(source, "B8 t = true;", "B8 t = ".length);
      const hover = await project.rpc.request<{ contents: { value: string } }>("textDocument/hover", {
        textDocument: { uri: project.uri }, position,
      });
      expect(hover?.contents.value).toBe("`B8`");
      const definition = await project.rpc.request<unknown>("textDocument/definition", {
        textDocument: { uri: project.uri }, position,
      });
      expect(definition === null || (Array.isArray(definition) && definition.length === 0), JSON.stringify(definition)).toBe(true);
      await project.expectRtlResult(42);
    });
  }, 60_000);

  it("keeps heap Bool objects mutable while predicates return B8 values", async () => {
    const source = `module app {
      import stdlib::types::bool::{Bool};
      import stdlib::types::int::{Int};
      I16 main() {
        Ptr<Bool> owned = Init<Ptr<Bool>>(val: true);
        owned[0] = false;
        Int number = 0;
        B8 predicate = number.IsZero();
        I16 result = 0;
        if (!owned.GetValue() && predicate) { result = 42; }
        Free(owned);
        ret result;
      }
    }`;
    await withProject(source, {}, async (project) => {
      expect(await project.errors()).toEqual([]);
      await project.expectRtlResult(42);
    });
  }, 60_000);

  it("writes a Bool through a pointer cast without a runtime trap", async () => {
    const source = `module app {
      import stdlib::types::bool::{Bool};
      U0 Overwrite(Ptr<Bool> p) { Ptr<B8> payload = Cast<Ptr<B8>>(p); payload[2] = false; }
      I16 main() {
        Bool shared = true;
        Overwrite(shared.Pointer());
        if (shared.GetValue()) { ret 0; }
        ret 42;
      }
    }`;
    await withProject(source, {}, async (project) => {
      expect(await project.errors()).toEqual([]);
      await project.expectRtlResult(42);
    });
  }, 60_000);

  it.each([
    ["a literal", "Holder pinned = Init<Holder>(p: true);", "true = false;", "assignment '=' requires an assignable target"],
    ["a [[static]] global", "[[static]] Holder pinned = Init<Holder>(p: true);", "pinned.flag = false;", "tag 'static' is not allowed on global 'pinned'"],
    ["the address of a literal", "Holder pinned = Init<Holder>(p: true);", "Ptr<B8> pointer = &true;", "address-of requires an addressable expression"],
  ])("rejects writing through %s in both server and compiler", async (_name, global, statement, expected) => {
    await withProject(`module app {
      import stdlib::types::bool::{Bool};
      class Holder { [[visible]] Bool flag; OnAlloc(Bool p) { flag = p; } }
      ${global}
      I16 main() { ${statement} ret 0; }
    }`, {}, async (project) => {
      expect((await project.errors()).map((diagnostic) => diagnostic.message.split("\n")[0])).toEqual([expected]);
      const compile = await project.compile();
      expect(compile.ok).toBe(false);
      expect(compile.stderr).toContain(`error: ${expected}`);
    });
  }, 30_000);
});

class PackagedProject {
  readonly rpc = new PackagedRpc();
  readonly sourcePath: string;
  readonly uri: string;
  private version = 1;

  constructor(readonly directory: string, readonly python: string) {
    this.sourcePath = join(directory, "main.vl");
    this.uri = pathToFileURL(this.sourcePath).href;
  }

  async open(source: string): Promise<void> {
    await this.rpc.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(this.directory).href,
      workspaceFolders: [{ uri: pathToFileURL(this.directory).href, name: "class-parameters" }],
      capabilities: { workspace: { configuration: false }, textDocument: { diagnostic: {} } },
    });
    await this.rpc.notify("initialized", {});
    await this.rpc.notify("workspace/didChangeConfiguration", {
      settings: { vela: { projectRoot: this.directory, stdlibPath: join(root, "stdlib"), requireMainDiagnostic: "off" } },
    });
    await this.rpc.notify("textDocument/didOpen", {
      textDocument: { uri: this.uri, languageId: "vela", version: this.version, text: source },
    });
  }

  async replace(source: string): Promise<void> {
    writeFileSync(this.sourcePath, source);
    await this.rpc.notify("textDocument/didChange", {
      textDocument: { uri: this.uri, version: ++this.version }, contentChanges: [{ text: source }],
    });
  }

  async errors(): Promise<Diagnostic[]> {
    const response = await this.rpc.request<{ items: Diagnostic[] }>("textDocument/diagnostic", {
      textDocument: { uri: this.uri },
    });
    return response.items.filter((item) => item.severity === 1);
  }

  compile(): Promise<CompileResult> {
    return this.rpc.request("workspace/executeCommand", {
      command: "vela.compileCurrentFile",
      arguments: [{ uri: this.uri, projectRoot: this.directory, stdlibPath: join(root, "stdlib"), pythonCommand: this.python }],
    }, 15_000);
  }

  async expectRtlResult(expected: number): Promise<void> {
    const compile = await this.compile();
    expect(compile.ok, JSON.stringify(compile)).toBe(true);
    expect(compile.output && existsSync(compile.output)).toBe(true);
    expect(existsSync(join(cpuRoot, "src", "cpu", "simulation", "runner.py")), "public sibling CPU simulator must be available").toBe(true);
    // No substitute interpreter or hardware skip: this public API assembles the
    // packaged output and runs Icarus/vvp, with both cycle and wall-clock bounds.
    const script = [
      "import json, sys",
      "from pathlib import Path",
      "from src.cpu.simulation.runner import run_snapshot",
      "snapshot = run_snapshot(Path(sys.argv[1]).read_text(encoding='utf-8'), max_cycles=100000, mem_end=128, fast=True)",
      "print(json.dumps(snapshot['registers']['R0']))",
    ].join("\n");
    const child = spawn(this.python, ["-B", "-c", script, compile.output!], {
      cwd: cpuRoot, windowsHide: true, detached: process.platform !== "win32", stdio: "pipe",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    try {
      const code = await bounded(new Promise<number | null>((resolvePromise, rejectPromise) => {
        child.once("error", rejectPromise);
        child.once("exit", resolvePromise);
      }), 30_000, "public CPU RTL run");
      expect(code, `${stderr}\n${stdout}`).toBe(0);
      expect(JSON.parse(stdout.trim()).dec).toBe(expected);
    } finally {
      terminateTree(child);
    }
  }
}

async function withProject(source: string, modules: Record<string, string>, check: (project: PackagedProject) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "vela-packaged-class-parameters-"));
  let project: PackagedProject | undefined;
  try {
    writeFileSync(join(directory, "main.vl"), source);
    for (const [path, text] of Object.entries(modules)) {
      const fullPath = join(directory, path);
      mkdirSync(resolve(fullPath, ".."), { recursive: true });
      writeFileSync(fullPath, text);
    }
    const python = await resolvePythonRuntime({ projectRoot: directory, minimumVersion: [3, 13] });
    expect(python.command, python.error).toBeTruthy();
    project = new PackagedProject(directory, python.command!);
    await project.open(source);
    await check(project);
  } finally {
    if (project) await project.rpc.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
}

class PackagedRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private stderr = "";

  constructor() {
    this.child = spawn(process.execPath, [join(root, "ext", "vela-lsp", "dist", "server.js"), "--stdio"], {
      cwd: root, stdio: "pipe", windowsHide: true, detached: process.platform !== "win32",
    });
    this.child.stderr.on("data", (data: Buffer) => { this.stderr += data.toString(); });
    this.connection = createMessageConnection(new StreamMessageReader(this.child.stdout), new StreamMessageWriter(this.child.stdin));
    this.connection.onRequest("window/showDocument", () => ({ success: true }));
    this.connection.onRequest("window/workDoneProgress/create", () => null);
    this.child.on("error", () => this.connection.dispose());
    this.child.on("exit", () => this.connection.dispose());
    this.connection.listen();
  }

  request<T = unknown>(method: string, params: unknown, timeout = 8000): Promise<T> {
    return bounded(this.connection.sendRequest<T>(method, params), timeout, `${method}; server stderr: ${this.stderr}`);
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.connection.sendNotification(method, params);
  }

  async dispose(): Promise<void> {
    try {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        await this.request("shutdown", null, 1000);
        await this.notify("exit", {});
      }
    } catch {
      // Failed/timed-out requests must still close their process tree.
    } finally {
      this.connection.dispose();
      terminateTree(this.child);
    }
  }
}

async function bounded<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), milliseconds);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function terminateTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const result = spawnSync(join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
      shell: false, windowsHide: true, timeout: 5000, stdio: "pipe",
    });
    if (result.error) {
      child.kill("SIGKILL");
      throw result.error;
    }
  } else {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

function positionAt(source: string, needle: string, offset: number): Position {
  const start = source.indexOf(needle);
  expect(start, needle).toBeGreaterThanOrEqual(0);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}
