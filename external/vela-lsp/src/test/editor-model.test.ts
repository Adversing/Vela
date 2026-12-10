import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DiagnosticSeverity, SemanticTokenModifiers, SemanticTokenTypes, type TextEdit } from "vscode-languageserver/node";
import {
  codeActions,
  completions,
  definition,
  highlights,
  hover,
  inlayHints,
  prepareRename,
  references,
  rename,
  semanticTokenModifiers,
  semanticTokens,
  semanticTokenTypes,
  signatureHelp,
} from "../lsp/features.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

// PROMPT 3.10: the editor features of the new model, on the prelude, instances, static members and
// the quick fixes that rewrite a program of the old model into the new one.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function open(source: string, settings: Parameters<WorkspaceIndex["configure"]>[1] = {}) {
  const root = mkdtempSync(join(tmpdir(), "vela-editor-model-"));
  roots.push(root);
  const index = new WorkspaceIndex(resolve("."));
  index.configure([root], { projectRoot: root, stdlibPath: resolve("..", "..", "stdlib"), requireMainDiagnostic: "off", ...settings }, { useRepoRootFallback: false });
  const uri = pathToFileURL(join(root, "app.vl")).href;
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, state };
}

function at(source: string, needle: string, offset = 0) {
  const start = source.indexOf(needle);
  if (start < 0) throw new Error(`missing ${needle}`);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function hoverText(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): string {
  const contents = hover(index, uri, position)?.contents;
  return contents && typeof contents === "object" && "value" in contents ? contents.value : "";
}

function applyEdits(text: string, edits: TextEdit[]): string {
  const lines = text.split("\n");
  const offset = (position: { line: number; character: number }) => lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character;
  return [...edits]
    .sort((left, right) => offset(right.range.start) - offset(left.range.start))
    .reduce((current, edit) => current.slice(0, offset(edit.range.start)) + edit.newText + current.slice(offset(edit.range.end)), text);
}

const PROGRAM = `module app {
    import stdlib::types::array::{Array};
    class P {
        I16 v;
        OnAlloc(I16 seed) { v = seed; }
        Ptr<Self> Me() { ret self.Pointer(); }
    }
    class Holder {
        P inner;
        I16 tail;
        [[static]] I16 count = 0;
        [[static]] I16 Count() { ret count; }
        I16 Plain() { ret tail; }
    }
    class Owner {
        Ptr<P> owned;
        OnFree() { Free(owned); }
    }
    class Pair<A, B> {
        A first;
        B second;
        OnAlloc(A a, B b) { first = a; second = b; }
    }
    T Second<T>(T a, T b) {
        T keep = a;
        ret b;
    }
    I16 main() {
        Array<P> ps = Init<Array<P>>(cap: 2);
        P one = Init<P>(seed: 1);
        Ptr<P> me = one.Me();
        Ref<P> view = one.Reference();
        I16 x = Second(1, 2);
        Pair<I16, U8> pair = Init<Pair<I16, U8>>(4, b: 5);
        I16 c = Holder::Count();
        ret ps.Get(0).v + x + me.v + view.v + c;
    }
}`;

describe("editor features of the new model (PROMPT 3.10)", () => {
  it("hovers prelude names with their declaration and VelaDoc, instances with their types and classes with size and copyability", () => {
    const { index, uri, state } = open(PROGRAM);
    expect(state.analysis.diagnostics).toEqual([]);
    expect(hoverText(index, uri, at(PROGRAM, "I16 v;"))).toBe("```vela\nprimitive I16\n```\n\nSigned 16-bit integer, -32768 to 32767.");
    expect(hoverText(index, uri, at(PROGRAM, "Ptr<P> me"))).toMatch(/^```vela\nprimitive Ptr<T>\n```\n\nAddress of values of type T/u);
    expect(hoverText(index, uri, at(PROGRAM, "Ref<P> view"))).toMatch(/^```vela\nprimitive Ref<T : Storeable>\n```\n\n/u);
    // A generic call shows the type arguments it was given or inferred; Init keeps its variadic list.
    expect(hoverText(index, uri, at(PROGRAM, "Init<P>(seed"))).toMatch(/^```vela\nP Init<P>\(\.\.\.\)\n```\n\nBuilds an object/u);
    expect(hoverText(index, uri, at(PROGRAM, "Second(1"))).toBe("```vela\nI16 Second<I16>(I16 a, I16 b)\n```");
    expect(hoverText(index, uri, at(PROGRAM, "Get(0)"))).toMatch(/^```vela\nP Get\(I16 index\)\n```/u);
    expect(hoverText(index, uri, at(PROGRAM, "Me();"))).toBe("```vela\nPtr<P> Me()\n```");
    // Holder holds a P in line: 2 bytes of vtable pointer, P's 4 bytes, then tail.
    expect(hoverText(index, uri, at(PROGRAM, "Holder {"))).toMatch(/^```vela\nclass Holder \/\/ size 8, copyable\nfield P inner \/\/ offset 2\nfield I16 tail \/\/ offset 6\n/u);
    expect(hoverText(index, uri, at(PROGRAM, "Owner {"))).toMatch(/^```vela\nclass Owner \/\/ size 4, not copyable\n/u);
  });

  it("navigates type parameters and prelude names, which cannot be renamed", () => {
    const { index, uri } = open(PROGRAM);
    expect(definition(index, uri, at(PROGRAM, "I16 v;")).map((location) => location.uri)).toEqual(["vela-stdlib:/core/prelude.vl"]);
    expect(prepareRename(index, uri, at(PROGRAM, "I16 v;"))).toBeNull();
    const declared = at(PROGRAM, "T Second", 0);
    expect(definition(index, uri, at(PROGRAM, "T keep"))).toEqual([expect.objectContaining({ uri, range: expect.objectContaining({ start: { line: declared.line, character: PROGRAM.split("\n")[declared.line]!.indexOf("<T>") + 1 } }) })]);
    // <T>, the return type, both parameters and the local.
    expect(references(index, uri, at(PROGRAM, "T keep"), true)).toHaveLength(5);
  });

  it("navigates, highlights and renames members reached through instances, Ptr, Ref and generic classes", () => {
    const source = `module app {
    import stdlib::types::array::{Array};
    class P {
        I16 v;
        OnAlloc(I16 seed) { v = seed; }
        Ptr<Self> Me() { ret self.Pointer(); }
    }
    class Pair<A, B> {
        A first;
        B second;
        OnAlloc(A a, B b) { first = a; second = b; }
    }
    I16 main() {
        Array<P> ps = Init<Array<P>>(cap: 2);
        P one = Init<P>(seed: 1);
        Ptr<P> me = one.Me();
        Ref<P> view = one.Reference();
        Pair<I16, U8> pair = Init<Pair<I16, U8>>(4, b: 5);
        ret ps.Get(0).v + pair.first + me.v + view.v + one.v;
    }
}`;
    const { index, uri, state } = open(source);
    expect(state.analysis.diagnostics).toEqual([]);
    const line = (needle: string) => source.split("\n").findIndex((text) => text.includes(needle));
    const column = (needle: string, offset: number) => source.split("\n")[line(needle)]!.indexOf(needle) + offset;
    const fieldV = { line: line("I16 v;"), character: column("I16 v;", 4) };
    const uses = ["ps.Get(0).v", "me.v", "view.v", "one.v"].map((use) => ({ line: line("ret ps.Get"), character: column(use, use.length - 1) }));
    const where = (location: { uri?: string; range: { start: { line: number; character: number } } }) => [location.uri ?? uri, location.range.start.line, location.range.start.character];

    // Through an instance of a generic stdlib class, a Ptr, a Ref and a generic class of the file.
    expect(definition(index, uri, at(source, "ps.Get", 3)).map(where)).toEqual([[expect.stringMatching(/types\/array\.vl$/u), 95, 22]]);
    for (const use of [at(source, "me.v", 3), at(source, "view.v", 5), at(source, "one.v", 4)]) {
      expect(definition(index, uri, use).map(where)).toEqual([[uri, fieldV.line, fieldV.character]]);
    }
    expect(definition(index, uri, at(source, "pair.first", 5)).map(where)).toEqual([[uri, line("A first;"), column("A first;", 2)]]);

    const assigned = { line: line("v = seed"), character: column("v = seed", 0) };
    const expectedV = [fieldV, assigned, ...uses].map((position) => [uri, position.line, position.character]);
    expect(references(index, uri, at(source, "me.v", 3), true).map(where)).toEqual(expectedV);
    // The assignment in OnAlloc writes v; every use through an instance reads it.
    expect(highlights(index, uri, at(source, "view.v", 5)).map((highlight) => [highlight.range.start.line, highlight.range.start.character, highlight.kind]))
      .toEqual([fieldV, assigned, ...uses].map((position) => [position.line, position.character, position === assigned ? 3 : 2]));

    const renamedV = rename(index, { textDocument: { uri }, position: at(source, "one.v", 4), newName: "w" });
    expect(Object.keys(renamedV.changes ?? {})).toEqual([uri]);
    expect(applyEdits(source, renamedV.changes![uri]!)).toBe(source.replace("I16 v;", "I16 w;").replace("{ v = seed; }", "{ w = seed; }")
      .replace("ps.Get(0).v + pair.first + me.v + view.v + one.v", "ps.Get(0).w + pair.first + me.w + view.w + one.w"));
    const renamedFirst = rename(index, { textDocument: { uri }, position: at(source, "pair.first", 5), newName: "head" });
    expect(applyEdits(source, renamedFirst.changes![uri]!)).toBe(source.replace("A first;", "A head;").replace("{ first = a;", "{ head = a;").replace("pair.first", "pair.head"));
    // A stdlib member is read-only, like a prelude name.
    expect(prepareRename(index, uri, at(source, "ps.Get", 3))).toBeNull();
  });

  it("highlights and renames a type parameter in all its uses", () => {
    const { index, uri } = open(PROGRAM);
    const sites = [[PROGRAM.indexOf("<T>") + 1], [PROGRAM.indexOf("T Second")], [PROGRAM.indexOf("T a, T b")], [PROGRAM.indexOf("T b)")], [PROGRAM.indexOf("T keep")]];
    const position = (offset: number) => { const lines = PROGRAM.slice(0, offset).split("\n"); return [lines.length - 1, lines.at(-1)!.length]; };
    expect(highlights(index, uri, at(PROGRAM, "T keep")).map((highlight) => [highlight.range.start.line, highlight.range.start.character]).sort())
      .toEqual(sites.map(([offset]) => position(offset!)).sort());
    expect(prepareRename(index, uri, at(PROGRAM, "T keep"))).toEqual(expect.objectContaining({ placeholder: "T" }));
    const renamed = rename(index, { textDocument: { uri }, position: at(PROGRAM, "T keep"), newName: "Item" });
    expect(applyEdits(PROGRAM, renamed.changes![uri]!)).toContain("    Item Second<Item>(Item a, Item b) {\n        Item keep = a;");
  });

  it("completes prelude names, type parameters, instance and static members, and literals", () => {
    const { index, uri } = open(PROGRAM);
    const labels = (needle: string, offset = 0) => completions(index, uri, at(PROGRAM, needle, offset)).map((item) => item.label);
    expect(labels("I16 x =")).toEqual(expect.arrayContaining(["I16", "B8", "Ptr", "Ref", "Init", "Cast", "SizeOf", "Free", "Print", "Malloc", "true", "false", "null"]));
    expect(labels("T keep")).toContain("T");
    // After `.` the instance members only, with the instance's types.
    const element = completions(index, uri, at(PROGRAM, "Get(0).v", "Get(0).".length));
    expect(element.map((item) => item.label)).toEqual(["v", "Me", "GetSize", "Pointer", "Reference"]);
    expect(completions(index, uri, at(PROGRAM, "ps.Get", 3)).find((item) => item.label === "Get")?.detail).toBe("P Get(I16 index)");
    expect(labels("me.v", 3)).toEqual(["v", "Me", "GetSize", "Pointer", "Reference"]);
    expect(labels("view.v", 5)).toEqual(["v", "Me", "GetSize", "Pointer", "Reference"]);
    // After `Class::` its static members only.
    const statics = completions(index, uri, at(PROGRAM, "Holder::Count", "Holder::".length));
    expect(statics.map((item) => [item.label, item.detail])).toEqual([["count", "field count: I16"], ["Count", "I16 Count()"]]);
    expect(labels("4, b: 5", 3)).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("completes only the static members another module may use", () => {
    const source = `module app {
    module lib {
        [[visible]] class Counter {
            [[static, visible]] I16 shared = 0;
            [[static]] I16 hidden = 0;
            [[static, visible]] I16 Read() { ret shared + hidden; }
        }
    }
    I16 main() {
        ret lib::Counter::Read();
    }
}`;
    const { index, uri, state } = open(source);
    expect(state.analysis.diagnostics).toEqual([]);
    expect(completions(index, uri, at(source, "Counter::Read", "Counter::".length)).map((item) => item.label)).toEqual(["shared", "Read"]);
  });

  it("gives signature help with the instance's types and the active parameter after a named argument", () => {
    const { index, uri } = open(PROGRAM);
    const help = signatureHelp(index, uri, at(PROGRAM, "4, b: 5", "4, b: ".length));
    expect([help?.signatures[0]?.label, help?.activeParameter]).toEqual(["Pair<I16, U8> Init<Pair<I16, U8>>(I16 a, U8 b)", 1]);
    expect(signatureHelp(index, uri, at(PROGRAM, "Second(1, 2", "Second(".length))?.signatures[0]?.label).toBe("I16 Second<I16>(I16 a, I16 b)");
  });

  it("shows layout hints with the offsets of objects held in line", () => {
    const { index, state } = open(PROGRAM, { inlayHints: { parameterNames: false, inferredTypes: false, layout: true } });
    const hints = inlayHints(index, state).map((hint) => [hint.position.line, hint.label]);
    expect(hints).toEqual(expect.arrayContaining([
      [at(PROGRAM, "Holder {").line, " size 8"],
      [at(PROGRAM, "P inner").line, " @2"],
      [at(PROGRAM, "I16 tail").line, " @6"],
    ]));
  });

  it("marks type parameters and prelude names in semantic tokens", () => {
    const { state } = open(PROGRAM);
    const lines = PROGRAM.split("\n");
    const tokens: [string, string, string[]][] = [];
    const data = semanticTokens(state).data;
    let line = 0;
    let character = 0;
    for (let i = 0; i < data.length; i += 5) {
      line += data[i]!;
      character = data[i] === 0 ? character + data[i + 1]! : data[i + 1]!;
      const modifiers = semanticTokenModifiers.filter((_, bit) => (data[i + 4]! & (1 << bit)) !== 0);
      tokens.push([lines[line]!.slice(character, character + data[i + 2]!), semanticTokenTypes[data[i + 3]!]!, modifiers]);
    }
    const second = lines.findIndex((text) => text.includes("T Second"));
    const typeParameters = tokens.filter(([text, type]) => text === "T" && type === SemanticTokenTypes.typeParameter);
    expect(typeParameters.length).toBeGreaterThanOrEqual(5);
    expect(tokens.find(([text]) => text === "T")?.[1]).toBe(SemanticTokenTypes.typeParameter);
    expect(second).toBeGreaterThan(0);
    for (const name of ["I16", "Ptr", "Ref", "Init"]) {
      expect(tokens.find(([text]) => text === name)?.[2], name).toContain(SemanticTokenModifiers.defaultLibrary);
    }
  });
});

describe("quick fixes of the new model (PROMPT 3.10)", () => {
  function fixed(source: string, title: string): string {
    const { index, uri, state } = open(source);
    const diagnostics = index.lspDiagnostics(uri);
    const action = codeActions(index, state, diagnostics).find((candidate) => candidate.title === title);
    expect(action, `${title} among ${JSON.stringify(codeActions(index, state, diagnostics).map((candidate) => candidate.title))}`).toBeDefined();
    const result = applyEdits(source, action!.edit!.changes![uri]!);
    const after = open(result);
    expect(after.index.lspDiagnostics(after.uri).filter((diagnostic) => diagnostic.severity !== DiagnosticSeverity.Hint)).toEqual([]);
    return result;
  }

  const P = "class P { I16 v; OnAlloc(I16 seed) { v = seed; } }";
  it.each([
    [`module app { ${P} I16 main() { Ptr<P> q = Init<P>(seed: 1); ret 0; } }`, "Change type to P",
      `module app { ${P} I16 main() { P q = Init<P>(seed: 1); ret 0; } }`],
    [`module app { ${P} I16 main() { Ptr<P> q = Init<P>(seed: 1); I16 v = q.v; Free(q); ret v; } }`, "Allocate on the heap with Init<Ptr<P>>",
      `module app { ${P} I16 main() { Ptr<P> q = Init<Ptr<P>>(seed: 1); I16 v = q.v; Free(q); ret v; } }`],
    [`module app { class Base { I16 v; } class D : Base { I16 w; } I16 main() { D d = Init<D>(); Base b = d; ret b.v; } }`, "Use Ref<Base> and d.Reference()",
      `module app { class Base { I16 v; } class D : Base { I16 w; } I16 main() { D d = Init<D>(); Ref<Base> b = d.Reference(); ret b.v; } }`],
    [`module app { ${P} I16 main() { P t = Init<P>(seed: 1); Ptr<P> q = &t; ret q.v; } }`, "Use t.Pointer()",
      `module app { ${P} I16 main() { P t = Init<P>(seed: 1); Ptr<P> q = t.Pointer(); ret q.v; } }`],
    [`module app { ${P} I16 main() { Ptr<P> p = Init<Ptr<P>>(seed: 1); P c = *p; Free(p); ret c.v; } }`, "Use p[0]",
      `module app { ${P} I16 main() { Ptr<P> p = Init<Ptr<P>>(seed: 1); P c = p[0]; Free(p); ret c.v; } }`],
    [`module app { ${P} I16 main() { ret SizeOf(P); } }`, "Use SizeOf<P>()",
      `module app { ${P} I16 main() { ret SizeOf<P>(); } }`],
  ])("rewrites %s with %s", (source, title, expected) => {
    expect(fixed(source, title)).toBe(expected);
  });

  it("removes a Free of an object in a variable, with its line", () => {
    const source = "module app {\n    class P { I16 v; }\n    I16 main() {\n        P t = Init<P>();\n        Free(t);\n        ret t.v;\n    }\n}";
    expect(fixed(source, "Remove: t is destroyed at the end of its scope")).toBe(source.replace("        Free(t);\n", ""));
  });

  it("removes a glob import that adds nothing to the names imported explicitly", () => {
    const source = "module app {\n    import stdlib::types::int::{Int};\n    import stdlib::types::int::*;\n    I16 main() {\n        Int x = 1;\n        ret x.GetValue();\n    }\n}";
    const { index, uri } = open(source);
    expect(index.diagnostics(uri).map((diagnostic) => [diagnostic.message, diagnostic.range.start.line])).toEqual([["unused import 'stdlib::types::int::*'", 3]]);
    const removal = codeActions(index, index.get(uri)!, index.lspDiagnostics(uri)).find((action) => action.title.startsWith("Remove unused import"));
    expect(removal).toBeDefined();
    const result = applyEdits(source, removal!.edit!.changes![uri]!);
    expect(result).not.toContain("::*");
    expect(open(result).index.lspDiagnostics(open(result).uri)).toEqual([]);
  });
});
