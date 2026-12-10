import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const root = resolve(process.cwd());
const snippets: Record<string, { prefix: string; body: string | string[] }> = JSON.parse(readFileSync(join(root, "snippets", "vela.code-snippets"), "utf8"));
const workspaces: string[] = [];

afterAll(() => {
  for (const workspace of workspaces.splice(0)) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

describe("Vela snippets", () => {
  // Each snippet, expanded with its placeholders, in a program that uses it: the packaged parser and
  // analysis report nothing, neither an error nor a warning.
  it.each(Object.keys(snippets))("expands %s to a program the packaged language server accepts", async (name) => {
    const context = SNIPPET_CONTEXTS[name];
    expect(context, `${name} needs a context in SNIPPET_CONTEXTS`).toBeDefined();
    const source = context!(expandSnippetBody(snippets[name]!.body));
    const { Lexer } = await import(pathToFileURL(join(root, "ext", "vela-lsp", "dist", "vela", "lexer.js")).toString());
    const { parseVela } = await import(pathToFileURL(join(root, "ext", "vela-lsp", "dist", "vela", "parser.js")).toString());
    const uri = `file:///snippet-${name.replaceAll(/[^A-Za-z0-9_]/gu, "-")}.vl`;
    const lexed = new Lexer(source, uri).tokenize();
    expect(parseVela(source, uri, lexed.tokens, lexed.diagnostics).diagnostics, `${name}:\n${source}`).toEqual([]);
    expect(await analysisMessages(name, source), `${name}:\n${source}`).toEqual([]);
  });

  it("covers every snippet and only snippets with a context", () => {
    expect(Object.keys(SNIPPET_CONTEXTS).sort()).toEqual(Object.keys(snippets).sort());
  });

  it("writes imports, nested modules and parent initializers in the namespace syntax", () => {
    const bodies = snippetBodies();
    expect(bodies["import"]).toBe("import ${1:pkg}::{${2:mod}};");
    expect(bodies["import elements"]).toBe("import ${1:pkg}::${2:mod}::{${3:Name}};");
    expect(bodies["import stdlib"]).toBe("import stdlib::${1:math}::{${2:Abs}};");
    expect(snippets["import stdlib"]!.prefix).toBe("importstd");
    expect(bodies["nested module"]).toBe("[[visible]] module ${1:name} {\n    $0\n}");
    expect(bodies["OnAlloc with parent initializer"]).toBe("OnAlloc(${1:I16 value}) : ${2:Parent}(${3:value}: ${4:value}) {\n    $0\n}");
  });

  // PROMPT 3.11: the syntax and the object model of the new language.
  it("writes SizeOf with a type argument and imports the stdlib box classes", () => {
    const bodies = snippetBodies();
    expect(bodies["SizeOf"]).toBe("SizeOf<${1:I16}>()");
    expect(bodies["import Int"]).toBe("import stdlib::types::int::{Int};");
    expect(snippets["import Int"]!.prefix).toBe("importint");
    expect(bodies["import Array"]).toBe("import stdlib::types::array::{Array};");
    expect(snippets["import Array"]!.prefix).toBe("importarray");
  });

  it("frees only through a pointer: a local object is destroyed at the end of its scope", () => {
    const bodies = snippetBodies();
    expect(bodies["Free"]).toBe("Free(${1:pointer});");
    expect((snippets["Free"] as { description?: string }).description).toBe("Destroy and release what a heap pointer holds; a local object is destroyed at the end of its scope");
    for (const [name, body] of Object.entries(bodies).filter(([candidate]) => candidate !== "Free")) {
      expect(body, name).not.toMatch(/\bFree\(/u);
    }
  });

  it("creates a generic class, a generic function and an object on the heap", () => {
    const bodies = snippetBodies();
    expect(bodies["generic class"]).toBe("class ${1:Box}<${2:T}> {\n    ${2:T} ${3:value};\n    $0\n}");
    expect(snippets["generic class"]!.prefix).toBe("classgeneric");
    expect(bodies["generic function"]).toBe("${1:T} ${2:name}<${1:T}>(${1:T} ${3:value}) {\n    $0\n    ret ${3:value};\n}");
    expect(snippets["generic function"]!.prefix).toBe("fngeneric");
    expect(bodies["Init on the heap"]).toBe("Init<Ptr<${1:Class}>>(${2:name: value})");
    expect(snippets["Init on the heap"]!.prefix).toBe("initheap");
  });
});

type SnippetContext = (body: string) => string;

const inModule = (body: string, before = "", after = "") => `module app {\n${before}${indent(body)}\n${after}}\n`;
const inMain = (body: string, locals = "") => `module app {\n    I16 main() {\n${indent(locals, 8)}\n${indent(body, 8)}\n        ret 0;\n    }\n}\n`;
const inClass = (body: string, before = "") => `module app {\n${before}    class Box {\n        I16 width;\n${indent(body, 8)}\n    }\n}\n`;
const CLASS = "    class Class {\n        I16 width;\n        OnAlloc(I16 name) { width = name; }\n    }\n";
const withClass = (statements: string) => `module app {\n${CLASS}    I16 main() {\n        I16 value = 1;\n${indent(statements, 8)}\n    }\n}\n`;

const SNIPPET_CONTEXTS: Record<string, SnippetContext> = {
  "module": (body) => `${body}\n`,
  "main": (body) => inModule(body),
  "import": (body) => inModule(body, "", "    I16 main() { ret mod::Name(); }\n"),
  "import elements": (body) => inModule(body, "", "    I16 main() { ret Name(); }\n"),
  "import stdlib": (body) => inModule(body, "", "    I16 main() { ret Abs(-1); }\n"),
  "import Int": (body) => inModule(body, "", "    I16 main() {\n        Int n = -5;\n        ret n.Abs();\n    }\n"),
  "import Array": (body) => inModule(body, "", "    I16 main() {\n        Array<I16> items = Init<Array<I16>>(cap: 2);\n        ret items.Capacity();\n    }\n"),
  "nested module": (body) => inModule(body),
  "alias": (body) => inModule(body, "", "    Name main() { ret 0; }\n"),
  "function": (body) => inModule(body, "", "    I16 main() { ret name(1); }\n"),
  "generic function": (body) => inModule(body, "", "    I16 main() { ret name(1); }\n"),
  "ret": (body) => `module app {\n    I16 main() {\n        I16 value = 0;\n${indent(body, 8)}\n    }\n}\n`,
  "if": (body) => inMain(body, "B8 condition = true;"),
  "ifelse": (body) => inMain(body, "B8 condition = true;"),
  "while": (body) => inMain(body, "B8 condition = false;"),
  "for": (body) => inMain(body, "I16 limit = 3;"),
  "class": (body) => inModule(body),
  "class extends": (body) => inModule(body, "    class Parent {\n        I16 size;\n    }\n"),
  "generic class": (body) => inModule(body, "", "    I16 main() {\n        Box<I16> box;\n        box.value = 4;\n        ret box.value;\n    }\n"),
  "OnAlloc": (body) => inClass(body),
  "OnAlloc with parent initializer": (body) => `module app {\n    class Parent {\n        I16 size;\n        OnAlloc(I16 value) { size = value; }\n    }\n    class Box : Parent {\n${indent(body, 8)}\n    }\n}\n`,
  "OnFree": (body) => inClass(body),
  "field get set": (body) => inClass(body),
  "type with skeleton": (body) => inModule(body),
  "skeleton": (body) => `module app {\n    type Shape {\n${indent(body, 8)}\n    }\n}\n`,
  "Init": (body) => withClass(`Class made = ${body};\nret made.width;`),
  "Init on the heap": (body) => withClass(`Ptr<Class> made = ${body};\nI16 width = made.width;\nFree(made);\nret width;`),
  "Malloc": (body) => inMain(`Ptr<U8> bytes = ${body};\nFree(bytes);`, "I16 size = 4;"),
  "Free": (body) => inMain(body, "Ptr<U8> pointer = Cast<Ptr<U8>>(Malloc(2));"),
  "SizeOf": (body) => `module app {\n    I16 main() {\n        ret ${body};\n    }\n}\n`,
  "Cast": (body) => `module app {\n    I16 main() {\n        U8 value = 7;\n        ret ${body};\n    }\n}\n`,
  "Print": (body) => inMain(body, "I16 value = 0;"),
  "ASM": (body) => inMain(body, "I16 input = 0;\nI16 output = 0;"),
};

/** Diagnostics of `source` analyzed by the packaged language server, with a module `pkg::mod` and the packaged stdlib. */
async function analysisMessages(name: string, source: string): Promise<string[]> {
  const { WorkspaceIndex } = await import(pathToFileURL(join(root, "ext", "vela-lsp", "dist", "workspace", "workspaceIndex.js")).toString());
  const workspace = mkdtempSync(join(tmpdir(), "vela-snippet-"));
  workspaces.push(workspace);
  mkdirSync(join(workspace, "pkg"));
  writeFileSync(join(workspace, "pkg", "mod.vl"), "module mod {\n    [[visible]] I16 Name() { ret 1; }\n}\n");
  const index = new WorkspaceIndex(workspace);
  index.configure([workspace], { projectRoot: workspace, stdlibPath: join(root, "stdlib"), requireMainDiagnostic: "off" }, { useRepoRootFallback: false });
  const uri = pathToFileURL(join(workspace, `${name.replaceAll(/[^A-Za-z0-9_]/gu, "-")}.vl`)).toString();
  const state = index.updateOpenDocument(uri, source);
  return (index.diagnostics(state.uri) as { message: string; range: { start: { line: number } } }[])
    .map((diagnostic) => `${diagnostic.range.start.line}: ${diagnostic.message}`);
}

function snippetBodies(): Record<string, string> {
  return Object.fromEntries(Object.entries(snippets).map(([name, snippet]) => [name, Array.isArray(snippet.body) ? snippet.body.join("\n") : snippet.body]));
}

function expandSnippetBody(body: string | string[]): string {
  const text = Array.isArray(body) ? body.join("\n") : body;
  return text
    .replace(/\$\{\d+:([^}]*)\}/gu, "$1")
    .replace(/\$\{\d+\}/gu, "")
    .replace(/\$\d+/gu, "");
}

function indent(text: string, spaces = 4): string {
  const prefix = " ".repeat(spaces);
  return text.split("\n").map((line) => (line ? `${prefix}${line}` : line)).join("\n");
}
