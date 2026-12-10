import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { TextEdit, WorkspaceEdit } from "vscode-languageserver/node";
import { codeActions, completions, foldingRanges, hover, prepareRename, rename, signatureHelp, workspaceSymbols } from "../lsp/features.js";
import { toLspDiagnostic } from "../vela/model.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

// PROMPT 3.7: editor features on qualified paths, import trees, nested modules and visibility.

const compilerRoot = resolve("..", "..");
const temporaryRoots: string[] = [];
afterAll(() => {
  for (const root of temporaryRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

const MAIN = `module app {
    import pkg::{
        geo::{Point, Area},
    };
    module inner {
        import pkg::geo::{Area};
        [[visible]] I16 Twice(I16 v) { ret v + v; }
    }
    class Label : Point {
        I16 size;
        OnAlloc(I16 s) : Point(x: s) { size = s; }
    }
    I16 main() {
        Point p = Init<Point>(x: 1);
        I16 a = pkg::geo::Area() + inner::Twice(2) + pkg::geo::shapes::Unit();
        p.x = a;
        ret a;
    }
}
`;

const GEO = `/*@docs Geometry helpers. */
module geo {
    [[visible]] class Point {
        [[visible]] I16 x;
        I16 secret;
        [[get]] I16 hidden;
        OnAlloc(I16 x) { self.x = x; }
    }
    [[visible]] I16 Area() { ret 1; }
    [[visible]] module shapes {
        [[visible]] I16 Unit() { ret 1; }
    }
}
`;

function workspace(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "vela-editor-"));
  temporaryRoots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const index = new WorkspaceIndex(resolve("."));
  index.configure([root], { requireMainDiagnostic: "off", stdlibPath: join(compilerRoot, "stdlib") });
  index.indexWorkspace();
  const uriFor = (name: string) => pathToFileURL(join(root, name)).toString();
  const open = (name: string, text = files[name]!) => index.updateOpenDocument(uriFor(name), text);
  return { index, uriFor, open };
}

function positionOf(text: string, needle: string, delta = 0) {
  const offset = text.indexOf(needle);
  expect(offset, needle).toBeGreaterThanOrEqual(0);
  const before = text.slice(0, offset + delta).split("\n");
  return { line: before.length - 1, character: before.at(-1)!.length };
}

function hoverText(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): string {
  return (hover(index, uri, position)?.contents as { value: string } | undefined)?.value ?? "<none>";
}

function applyEdits(text: string, edits: TextEdit[]): string {
  const lines = text.split("\n");
  const offset = (position: { line: number; character: number }) => lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character;
  return [...edits]
    .sort((left, right) => offset(right.range.start) - offset(left.range.start))
    .reduce((current, edit) => current.slice(0, offset(edit.range.start)) + edit.newText + current.slice(offset(edit.range.end)), text);
}

function editedFiles(edit: WorkspaceEdit, files: Record<string, string>, uriFor: (name: string) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [name, applyEdits(text, edit.changes?.[uriFor(name)] ?? [])]));
}

describe("editor features on namespaces (PROMPT 3.7)", () => {
  it("hovers every path segment: folder, module with its VelaDoc, element", () => {
    const { index, uriFor, open } = workspace({ "main.vl": MAIN, "pkg/geo.vl": GEO });
    open("main.vl");
    const uri = uriFor("main.vl");
    expect(hoverText(index, uri, positionOf(MAIN, "pkg::geo::Area()", 1))).toBe("```vela\nfolder pkg\n```");
    expect(hoverText(index, uri, positionOf(MAIN, "pkg::geo::Area()", 6))).toBe("```vela\nmodule pkg::geo\n```\n\nGeometry helpers.");
    expect(hoverText(index, uri, positionOf(MAIN, "pkg::geo::Area()", 11))).toBe("```vela\nI16 Area()\n```");
    expect(hoverText(index, uri, positionOf(MAIN, "inner::Twice", 1))).toBe("```vela\nmodule app::inner\n```");
    // An import segment that opens a file shows the module above the file.
    const importHover = hoverText(index, uri, positionOf(MAIN, "geo::{Point", 1));
    expect(importHover).toMatch(/^```vela\nmodule pkg::geo\n```\n\nGeometry helpers\.\n\n---\n\nImport target:/u);
    expect(importHover).toContain("geo.vl");
  });

  it("shows a class's parent as written and leaves the implicit Storeable root unsaid", () => {
    const source = "module app {\n    import pkg::geo::{Point};\n    type Shape { skeleton I16 Area(); }\n    class Plain { }\n    class Square : Shape { I16 Area() { ret 1; } }\n    class Label : Point { }\n    class Spot : pkg::geo::Point { }\n    I16 main() { ret 0; }\n}\n";
    const { index, uriFor, open } = workspace({ "main.vl": source, "pkg/geo.vl": GEO });
    open("main.vl");
    const header = (name: string) => hoverText(index, uriFor("main.vl"), positionOf(source, `class ${name}`, "class ".length)).split("\n")[1];
    // The header also tells the size and whether objects of the class can be copied.
    expect(header("Plain")).toMatch(/^class Plain \/\/ size \d+, copyable$/u);
    expect(header("Square")).toMatch(/^class Square : Shape \/\/ size \d+, copyable$/u);
    expect(header("Label")).toMatch(/^class Label : Point \/\/ size \d+, copyable$/u);
    expect(header("Spot")).toMatch(/^class Spot : pkg::geo::Point \/\/ size \d+, copyable$/u);
  });

  it("refuses F2 on a file's top module with the reason", () => {
    const { index, uriFor, open } = workspace({ "main.vl": MAIN, "pkg/geo.vl": GEO });
    open("main.vl");
    open("pkg/geo.vl");
    const refusal = "The module of a file has the name of the file: rename the file instead.";
    expect(() => prepareRename(index, uriFor("pkg/geo.vl"), positionOf(GEO, "module geo", 8))).toThrow(refusal);
    expect(() => rename(index, { textDocument: { uri: uriFor("pkg/geo.vl") }, position: positionOf(GEO, "module geo", 8), newName: "place" })).toThrow(refusal);
    expect(() => prepareRename(index, uriFor("main.vl"), positionOf(MAIN, "module app", 8))).toThrow(refusal);
  });

  it("renames a nested module with every path that reaches it, in every file", () => {
    const files = { "main.vl": MAIN, "pkg/geo.vl": GEO };
    const { index, uriFor, open } = workspace(files);
    open("main.vl");
    open("pkg/geo.vl");
    expect(prepareRename(index, uriFor("main.vl"), positionOf(MAIN, "module inner", 8))).toMatchObject({ placeholder: "inner" });
    const inner = editedFiles(rename(index, { textDocument: { uri: uriFor("main.vl") }, position: positionOf(MAIN, "module inner", 8), newName: "deep" }), files, uriFor);
    expect(inner["main.vl"]).toContain("    module deep {\n");
    expect(inner["main.vl"]).toContain("deep::Twice(2)");
    expect(inner["main.vl"]).not.toContain("inner");
    // A nested module of an imported file: its declaration there, the path in main.vl.
    const shapes = editedFiles(rename(index, { textDocument: { uri: uriFor("main.vl") }, position: positionOf(MAIN, "shapes::Unit", 1), newName: "forms" }), files, uriFor);
    expect(shapes["pkg/geo.vl"]).toContain("[[visible]] module forms {");
    expect(shapes["main.vl"]).toContain("pkg::geo::forms::Unit()");
    // The containing module already declares or imports the name: no edit.
    expect(rename(index, { textDocument: { uri: uriFor("main.vl") }, position: positionOf(MAIN, "module inner", 8), newName: "Label" })).toEqual({});
    expect(rename(index, { textDocument: { uri: uriFor("main.vl") }, position: positionOf(MAIN, "module inner", 8), newName: "Area" })).toEqual({});
  });

  it("offers to mark a private element [[visible]] in the file that declares it", () => {
    // Each statement reports its first error, as the compiler does: one private access per statement.
    const source = MAIN.replace("I16 a = pkg::geo::Area()", "I16 s = p.secret;\n        I16 h = p.GetHidden();\n        I16 a = pkg::geo::Area()");
    const files = { "main.vl": source, "pkg/geo.vl": GEO };
    const { index, uriFor, open } = workspace(files);
    const state = open("main.vl");
    const privateErrors = state.analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.privateAccess");
    expect(privateErrors.map((diagnostic) => diagnostic.message)).toEqual([
      "field 'secret' of class Point is private to module 'pkg::geo'",
      "method 'GetHidden' of class Point is private to module 'pkg::geo'",
    ]);
    const actions = codeActions(index, state, privateErrors.map(toLspDiagnostic)).filter((action) => action.title.startsWith("Mark "));
    expect(actions.map((action) => action.title)).toEqual([
      "Mark 'secret' [[visible]] in module pkg::geo",
      "Mark 'GetHidden' [[visible]] in module pkg::geo",
    ]);
    const marked = actions.map((action) => editedFiles(action.edit!, files, uriFor));
    expect(marked[0]!["pkg/geo.vl"]).toContain("        [[visible]] I16 secret;\n");
    // The accessor of a `get` field: `visible` joins the field's tag list.
    expect(marked[1]!["pkg/geo.vl"]).toContain("        [[get, visible]] I16 hidden;\n");
    expect(marked.every((edit) => edit["main.vl"] === source)).toBe(true);
  });

  it("never offers [[visible]] for the read-only stdlib, nor for a field whose accessors it would publish", () => {
    const geo = GEO.replace("[[get]] I16 hidden;", "[[get]] I16 hidden;\n        [[visible]] I16 Peek() { ret hidden; }");
    const source = MAIN
      .replace("    module inner {", "    import stdlib::types::int::{Int};\n    module inner {")
      .replace("I16 a = pkg::geo::Area()", "Int boxed = 4;\n        I16 v = boxed.value;\n        I16 h = p.hidden;\n        I16 a = pkg::geo::Area()");
    const { index, open } = workspace({ "main.vl": source, "pkg/geo.vl": geo });
    const state = open("main.vl");
    const privateErrors = state.analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.privateAccess");
    expect(privateErrors.map((diagnostic) => diagnostic.message)).toEqual([
      "field 'value' of class Int is private to module 'stdlib::types::int'",
      "field 'hidden' of class Point is private to module 'pkg::geo'",
    ]);
    expect(codeActions(index, state, privateErrors.map(toLspDiagnostic)).filter((action) => action.title.startsWith("Mark "))).toEqual([]);
  });

  it("changes `module.Element()` into `module::Element()`", () => {
    const source = MAIN.replace("inner::Twice(2)", "inner.Twice(2)");
    const { index, open } = workspace({ "main.vl": source, "pkg/geo.vl": GEO });
    const state = open("main.vl");
    const diagnostics = state.analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.moduleMemberAccess");
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual(["'inner' is a module, not an object; '.' reaches fields and methods of objects"]);
    const [action] = codeActions(index, state, diagnostics.map(toLspDiagnostic)).filter((item) => item.title.startsWith("Change to "));
    expect(action?.title).toBe("Change to inner::Twice");
    expect(applyEdits(source, Object.values(action!.edit!.changes!)[0]!)).toBe(MAIN);
  });

  it("folds nested modules and multi-line import trees", () => {
    const { open } = workspace({ "main.vl": MAIN, "pkg/geo.vl": GEO });
    const ranges = foldingRanges(open("main.vl")).map((range) => `${range.startLine}-${range.endLine}${range.kind ? ` ${range.kind}` : ""}`);
    expect(ranges).toContain("1-3 imports");
    expect(ranges).toContain("4-7");
  });

  it("shows the effective OnAlloc of the parent in the signature of `: Base(`", () => {
    const { index, uriFor, open } = workspace({ "main.vl": MAIN, "pkg/geo.vl": GEO });
    open("main.vl");
    const help = signatureHelp(index, uriFor("main.vl"), positionOf(MAIN, ": Point(x: s)", ": Point(x".length));
    // One call form: the parameters read as declared, `I16 x`, as for every call.
    expect(help?.signatures.map((signature) => signature.label)).toEqual([": Point(I16 x)"]);
    expect(help?.activeParameter).toBe(0);
  });

  it("completes after `.` only the members the code there may access", () => {
    const geo = GEO.replace("    [[visible]] module shapes {\n", `    [[visible]] I16 Peek(Point other) { ret other.secret; }
    [[visible]] module shapes {
        [[visible]] I16 Look(Point inner) { ret inner.x; }
`);
    const source = MAIN.replace("p.x = a;", "I16 probe = p.x;\n        p.x = a;");
    const { index, uriFor, open } = workspace({ "main.vl": source, "pkg/geo.vl": geo });
    open("main.vl");
    open("pkg/geo.vl", geo);
    const labels = (name: string, text: string, needle: string) => completions(index, uriFor(name), positionOf(text, needle, needle.indexOf(".") + 1)).map((item) => item.label);
    // Another module sees the [[visible]] field and the public Storeable methods only.
    const outside = labels("main.vl", source, "p.x;");
    expect(outside).toEqual(expect.arrayContaining(["x", "GetSize"]));
    expect(outside).not.toContain("secret");
    expect(outside).not.toContain("hidden");
    expect(outside).not.toContain("GetHidden");
    // The declaring module and its nested modules see every member.
    for (const needle of ["other.secret", "inner.x"]) {
      expect(labels("pkg/geo.vl", geo, needle)).toEqual(expect.arrayContaining(["x", "secret", "hidden", "GetHidden", "GetSize"]));
    }
  });

  it("expands a wildcard into the names it brings, never one the module already binds", () => {
    const source = `module app {
    import pkg::geo::{Area, shapes::{Unit}, *};
    import pkg::other::*;
    class Point { I16 own; }
    I16 main() { ret Area() + Unit() + Other(); }
}
`;
    const files = { "main.vl": source, "pkg/geo.vl": GEO, "pkg/other.vl": "module other {\n    [[visible]] I16 Other() { ret 2; }\n}\n" };
    const { index, uriFor, open } = workspace(files);
    const state = open("main.vl");
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const expansions = codeActions(index, state, []).filter((action) => action.title.startsWith("Expand wildcard import"));
    expect(expansions.map((action) => action.title)).toEqual([
      "Expand wildcard import pkg::geo::{Area, shapes::{Unit}, *}",
      "Expand wildcard import pkg::other::*",
    ]);
    const expanded = expansions.map((action) => editedFiles(action.edit!, files, uriFor)["main.vl"]!);
    // Area is imported and Point declared already: the `*` brings only the module shapes.
    expect(expanded[0]).toContain("    import pkg::geo::{Area, shapes::{Unit}, shapes};\n");
    expect(expanded[1]).toContain("    import pkg::other::{Other};\n");
    for (const text of expanded) {
      expect(open("main.vl", text).analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    }
  });

  it("names the module path as the container of workspace symbols", () => {
    const { index, open } = workspace({ "main.vl": MAIN, "pkg/geo.vl": GEO });
    open("main.vl");
    expect(workspaceSymbols(index, "Twice").map((symbol) => `${symbol.name} in ${symbol.containerName}`)).toEqual(["Twice in app::inner"]);
    expect(workspaceSymbols(index, "Unit").map((symbol) => `${symbol.name} in ${symbol.containerName}`)).toEqual(["Unit in pkg::geo::shapes"]);
  });
});
