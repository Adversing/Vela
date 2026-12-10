import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { runCompiler } from "../compilerRunner.js";
import { definition, hover, prepareRename, references, rename } from "../lsp/features.js";
import { lspPositionToOffset, offsetToVelaPosition, TokenKind } from "../vela/model.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

const compilerRoot = resolve("..", "..");

// PROMPT.md 3.3 reference program: compiles with both the compiler and the LSP.
const REFERENCE_PROGRAM = `module app {
    import stdlib::types::int::{Int};
    alias Handle <- Ref<Shape>;
    alias Word <- I16;
    I16 counter = 0;
    class Shape {
        [[get, set]] I16 width;
        Ptr<Shape> next;
        OnAlloc(I16 w) { width = w; next = null; }
        I16 Area() { ret width; }
        U0 Grow() { width += 1; }
    }
    class Square : Shape {
        I16 Area() { ret width * width; }
    }
    I16 Measure(Handle h, Ptr<Shape> p) { ret h.Area() + p.Area(); }
    Word Twice(Word value) { ret value + value; }
    I16 main() {
        Shape s = Init<Shape>(w: 3);
        Square q = Init<Square>(w: 2);
        Ref<Shape> alias_view = q.Reference();
        {s, alias_view}.Grow();
        s.SetWidth(4);
        counter += Measure(alias_view, s.Pointer()) + s.GetWidth() + Twice(2);
        Int boxed = counter;
        I16 total = boxed.Abs();
        ret total;
    }
}
`;

const DECLARED_SYMBOLS = ["Handle", "Word", "counter", "Shape", "width", "next", "Area", "Grow", "Square", "Measure", "h", "p", "Twice", "value", "s", "q", "alias_view", "boxed", "total", "w"];

const temporaryRoots: string[] = [];
afterAll(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function workspace(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "vela-rename-"));
  temporaryRoots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const index = new WorkspaceIndex(resolve("."));
  index.configure([root], { requireMainDiagnostic: "off", stdlibPath: join(compilerRoot, "stdlib") });
  index.indexWorkspace();
  const uriFor = (name: string) => pathToFileURL(join(root, name)).toString();
  return { root, index, uriFor };
}

function lspPositionOf(text: string, offset: number) {
  const position = offsetToVelaPosition(text, offset);
  return { line: position.line - 1, character: position.column - 1 };
}

function positionOf(text: string, needle: string, delta = 0) {
  const offset = text.indexOf(needle);
  if (offset < 0) throw new Error(`needle not found: ${needle}`);
  return lspPositionOf(text, offset + delta);
}

function applyEdits(text: string, edits: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[]) {
  return [...edits]
    .sort((left, right) => lspPositionToOffset(text, right.range.start) - lspPositionToOffset(text, left.range.start))
    .reduce((current, edit) => `${current.slice(0, lspPositionToOffset(current, edit.range.start))}${edit.newText}${current.slice(lspPositionToOffset(current, edit.range.end))}`, text);
}

function errors(index: WorkspaceIndex, uri: string) {
  return index.diagnostics(uri).filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error);
}

function hoverText(result: ReturnType<typeof hover>): string {
  const contents = result?.contents;
  return contents && typeof contents === "object" && "value" in contents ? contents.value : "";
}

describe("rename and references integrity (PROMPT 3.3)", () => {
  it("renames every declared symbol of the reference program without breaking LSP or compiler", async () => {
    const { root, index, uriFor } = workspace({ "app.vl": REFERENCE_PROGRAM });
    const uri = uriFor("app.vl");
    const state = index.get(uri)!;
    expect(errors(index, uri)).toEqual([]);

    const outcomes = await Promise.all(DECLARED_SYMBOLS.map(async (name) => {
      const declaration = state.analysis.symbols.find((symbol) => symbol.uri === state.uri && symbol.name === name && !symbol.generated);
      expect(declaration, name).toBeDefined();
      const position = lspPositionOf(state.text, declaration!.selectionRange.start.offset);
      expect(prepareRename(index, uri, position), name).not.toBeNull();
      const newName = `${name}Renamed`;
      const edit = rename(index, { textDocument: { uri }, position, newName });
      const renamed = applyEdits(state.text, edit.changes?.[uri] ?? []);
      expect(renamed, name).not.toBe(state.text);

      const after = workspace({ "app.vl": renamed });
      const afterUri = after.uriFor("app.vl");
      const afterState = after.index.get(afterUri)!;
      const lspErrors = errors(after.index, afterUri).map((diagnostic) => diagnostic.message);

      // Every declared name in the reference program belongs to exactly one symbol (or one override
      // family), so no identifier may keep the old spelling after the rename.
      expect(afterState.analysis.symbols.some((symbol) => symbol.uri === afterState.uri && symbol.name === newName && !symbol.generated), name).toBe(true);
      const stale = afterState.parse.tokens.filter((token) => token.kind === TokenKind.Identifier && token.value === name);

      const compiled = await runCompiler(join(after.root, "app.vl"), join(root, `${name}.de1`), after.root, compilerRoot, renamed);
      return { name, lspErrors, stale: stale.length, compiled: compiled.ok ? "ok" : compiled.stderr };
    }));
    expect(outcomes).toEqual(DECLARED_SYMBOLS.map((name) => ({ name, lspErrors: [], stale: 0, compiled: "ok" })));
  }, 120_000);

  it("treats the base class after ':' as a class reference", () => {
    const { index, uriFor } = workspace({ "app.vl": REFERENCE_PROGRAM });
    const uri = uriFor("app.vl");
    const basePosition = positionOf(REFERENCE_PROGRAM, "Square : Shape", "Square : ".length);
    const declarationLine = positionOf(REFERENCE_PROGRAM, "class Shape").line;

    expect(definition(index, uri, basePosition)).toEqual([expect.objectContaining({ uri, range: expect.objectContaining({ start: { line: declarationLine, character: "    class ".length } }) })]);
    expect(hoverText(hover(index, uri, basePosition))).toContain("class Shape");
    const lines = references(index, uri, positionOf(REFERENCE_PROGRAM, "class Shape", "class ".length), true).map((location) => location.range.start.line);
    expect(lines).toContain(basePosition.line);
  });

  it("resolves Init<C> argument names to the parameters of C's OnAlloc", () => {
    const { index, uriFor } = workspace({ "app.vl": REFERENCE_PROGRAM });
    const uri = uriFor("app.vl");
    const argumentPosition = positionOf(REFERENCE_PROGRAM, "Init<Shape>(w: 3)", "Init<Shape>(".length);
    const parameter = positionOf(REFERENCE_PROGRAM, "OnAlloc(I16 w)", "OnAlloc(I16 ".length);

    expect(definition(index, uri, argumentPosition)).toEqual([expect.objectContaining({ uri, range: expect.objectContaining({ start: parameter }) })]);
    const argumentHover = hoverText(hover(index, uri, argumentPosition));
    expect(argumentHover).toContain("w");
    expect(argumentHover).not.toContain("Ptr<Shape>");
    expect(prepareRename(index, uri, argumentPosition)).not.toBeNull();
  });

  it("renames a constructor parameter in every Init<C> of the workspace", () => {
    const { index, uriFor } = workspace({
      "lib/shapes.vl": "module shapes {\n    [[visible]] class Box {\n        I16 size;\n        OnAlloc(I16 side) { size = side; }\n    }\n}\n",
      "app.vl": "module app {\n    import lib::shapes::{Box};\n    I16 main() {\n        Box b = Init<Box>(side: 2);\n        ret 0;\n    }\n}\n",
    });
    const libUri = uriFor("lib/shapes.vl");
    const appUri = uriFor("app.vl");
    const libText = index.get(libUri)!.text;
    const edit = rename(index, { textDocument: { uri: libUri }, position: positionOf(libText, "I16 side", 4), newName: "length" });

    expect(edit.changes?.[libUri]?.map((change) => change.newText)).toEqual(["length", "length"]);
    expect(edit.changes?.[appUri]).toEqual([expect.objectContaining({ newText: "length" })]);
  });

  it("renames a method together with its overrides in other modules and every virtual call", () => {
    // A multi-dispatch method returns U0 (language.md, multi-dispatch).
    const base = "module shapes {\n    [[visible]] class Shape {\n        [[visible]] U0 Area() { ret; }\n    }\n}\n";
    const app = "module app {\n    import lib::shapes::{Shape};\n    class Square : Shape {\n        U0 Area() { ret; }\n    }\n    I16 Measure(Ref<Shape> shape) { shape.Area(); ret 0; }\n    I16 main() {\n        Square q = Init<Square>();\n        Ref<Shape> s = q.Reference();\n        {s, s}.Area();\n        q.Area();\n        ret Measure(s);\n    }\n}\n";
    const { index, uriFor } = workspace({ "lib/shapes.vl": base, "app.vl": app });
    const libUri = uriFor("lib/shapes.vl");
    const appUri = uriFor("app.vl");
    expect(errors(index, appUri)).toEqual([]);

    // Started from the override: the base declaration in the other module is renamed too.
    const edit = rename(index, { textDocument: { uri: appUri }, position: positionOf(app, "U0 Area", 3), newName: "Surface" });
    const renamedApp = applyEdits(app, edit.changes?.[appUri] ?? []);
    const renamedBase = applyEdits(base, edit.changes?.[libUri] ?? []);
    expect(renamedBase).not.toContain("Area");
    expect(renamedApp).not.toContain("Area");

    const after = workspace({ "lib/shapes.vl": renamedBase, "app.vl": renamedApp });
    expect(errors(after.index, after.uriFor("app.vl"))).toEqual([]);
  });

  it("refuses to rename a method family that reaches the standard library", () => {
    const source = "module app {\n    class Sized {\n        I16 GetSize() { ret 2; }\n    }\n    I16 main() { ret 0; }\n}\n";
    const { index, uriFor } = workspace({ "app.vl": source });
    const uri = uriFor("app.vl");
    expect(errors(index, uri)).toEqual([]);
    const position = positionOf(source, "GetSize", 0);

    expect(prepareRename(index, uri, position)).toBeNull();
    expect(rename(index, { textDocument: { uri }, position, newName: "Size" })).toEqual({});
  });
});
