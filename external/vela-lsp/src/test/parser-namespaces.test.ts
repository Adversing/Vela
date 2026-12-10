import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { Lexer } from "../vela/lexer.js";
import type {
  ClassDeclNode,
  ExprStmtNode,
  FunctionDeclNode,
  IdentifierExprNode,
  ImportTreeNode,
  ModuleDeclNode,
  ParseResult,
  PathSegments,
  ReturnStmtNode,
  VarDeclNode,
  VelaRange,
} from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { velaRoot } from "./conformance.js";

// PROMPT 3.4: the LSP parser accepts the compiler's syntax (src/parser/parser.py): nested modules,
// import trees, `a::b::C` paths, tags before every declaration and the OnAlloc parent initializer.

function parseText(source: string, name = "namespaces.vl"): ParseResult {
  const uri = `file:///${name}`;
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics);
}

function text(source: string, range: VelaRange | undefined): string {
  return range ? source.slice(range.start.offset, range.end.offset) : "<none>";
}

function spelled(source: string, path: PathSegments): string[] {
  return path.segmentRanges.map((range) => text(source, range));
}

function errors(parsed: ParseResult): string[] {
  return parsed.diagnostics.filter((diagnostic) => diagnostic.severity === 1).map((diagnostic) => diagnostic.message);
}

function velaFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    if (statSync(path).isDirectory()) {
      return velaFiles(path);
    }
    return name.endsWith(".vl") ? [path] : [];
  });
}

describe("namespace syntax (PROMPT 3.4)", () => {
  it("parses nested modules with their tags and declarations", () => {
    const source = "[[visible]] module app {\n  [[visible]] module inner {\n    module deep { I16 x; }\n    I16 F() { ret 1; }\n  }\n  I16 main() { ret 0; }\n}\n";
    const parsed = parseText(source);
    expect(errors(parsed)).toEqual([]);
    const app = parsed.program.modules[0]!;
    expect(app).toMatchObject({ name: "app", tags: ["visible"] });
    expect(text(source, app.tagRanges[0])).toBe("visible");
    const inner = app.body[0] as ModuleDeclNode;
    expect(inner).toMatchObject({ kind: "ModuleDecl", name: "inner", tags: ["visible"] });
    expect(text(source, inner.nameRange)).toBe("inner");
    expect(inner.body.map((node) => node.kind)).toEqual(["ModuleDecl", "FunctionDecl"]);
    expect((inner.body[0] as ModuleDeclNode).body[0]).toMatchObject({ kind: "VarDecl", name: "x" });
    expect(app.body[1]).toMatchObject({ kind: "FunctionDecl", name: "main" });
  });

  it("rejects a module inside a class like the compiler", () => {
    const parsed = parseText("module app { class C { module m { } } I16 tail; }");
    expect(errors(parsed)[0]).toBe("unexpected token in class body: 'module'");
  });

  it("parses every import tree form with a range per segment and per item", () => {
    const source = "module app {\n  import pkg::geo;\n  import pkg::geo::*;\n  import pkg::{geo::{Point, Area}, shapes::*, *, util,};\n}\n";
    const parsed = parseText(source);
    expect(errors(parsed)).toEqual([]);
    const [plain, glob, list] = parsed.program.modules[0]!.imports;
    expect(plain!.items.map((item) => [item.path, item.glob])).toEqual([[["pkg", "geo"], false]]);
    expect(plain!.items[0]!.pathRanges.map((range) => text(source, range))).toEqual(["pkg", "geo"]);
    expect(glob!.items.map((item) => [item.path, item.glob])).toEqual([[["pkg", "geo"], true]]);
    expect(text(source, glob!.tree.globRange)).toBe("*");
    expect(list!.items.map((item) => [item.path.join("::"), item.glob])).toEqual([
      ["pkg::geo::Point", false],
      ["pkg::geo::Area", false],
      ["pkg::shapes", true],
      ["pkg", true],
      ["pkg::util", false],
    ]);
    expect(list!.items.map((item) => text(source, item.range))).toEqual(["Point", "Area", "shapes::*", "*", "util"]);
    expect(list!.items[1]!.pathRanges.map((range) => text(source, range))).toEqual(["pkg", "geo", "Area"]);
    const tree: ImportTreeNode = list!.tree;
    expect(spelled(source, tree)).toEqual(["pkg"]);
    expect(text(source, tree.listRange)).toBe("{geo::{Point, Area}, shapes::*, *, util,}");
    expect(tree.list!.map((child) => child.segments.join("::") || "*")).toEqual(["geo", "shapes", "*", "util"]);
    expect(text(source, tree.list![0]!.listRange)).toBe("{Point, Area}");
  });

  it("recovers locally from a malformed import tree", () => {
    const parsed = parseText("module app {\n  import pkg::{geo Point;\n  import ::x;\n  import a::{};\n  I16 kept;\n}\n");
    expect(errors(parsed)).toEqual([
      "expected '}', got IDENTIFIER ('Point')",
      "expected an import path segment",
      "expected an import path segment",
    ]);
    expect(parsed.program.modules[0]!.body).toEqual([expect.objectContaining({ kind: "VarDecl", name: "kept" })]);
  });

  it("names an unexpected token the way the compiler does", () => {
    // Messages checked against the compiler: the token's value, quoted as Python's repr quotes it.
    const got = (statement: string) => errors(parseText(`module app { I16 main() { I16 x = 1 ${statement}; ret 0; } }`))[0];
    expect(got("'a'")).toBe("expected ';', got CHAR_LITERAL ('a')");
    expect(got("\"it's\"")).toBe("expected ';', got STRING_LITERAL (\"it's\")");
    expect(got("0x1F")).toBe("expected ';', got INT_LITERAL ('0x1F')");
    // `{` opens a multi-dispatch target list in the compiler: `I16` is a target, then `}` is expected.
    expect(errors(parseText("module app { I16 main() { { I16 x = 1; } ret 0; } }"))[0]).toBe("expected '}', got IDENTIFIER ('x')");
  });

  it("parses paths in types, type arguments, generic calls, aliases, parents, calls and globals", () => {
    const source = [
      "module app {",
      "  alias P <- geo::Point;",
      "  class C : geo::Base { }",
      "  type T : geo::Shape { }",
      "  geo::Point F(Ptr<geo::Point> p) {",
      "    stdlib::math::Abs(-5);",
      "    geo::Origin;",
      "    U16 s = SizeOf<geo::Point>();",
      "    ret Cast<geo::Point>(Init<geo::Point>(x: 1));",
      "  }",
      "}",
    ].join("\n");
    const parsed = parseText(source);
    expect(errors(parsed)).toEqual([]);
    const [alias, cls, type, fn] = parsed.program.modules[0]!.body;
    expect(alias).toMatchObject({ kind: "AliasDecl", targetType: { name: "geo::Point", segments: ["geo", "Point"] } });
    const parentClass = cls as ClassDeclNode;
    expect(parentClass.parent).toMatchObject({ kind: "NamedType", name: "geo::Base", args: [] });
    expect(spelled(source, parentClass.parent!)).toEqual(["geo", "Base"]);
    expect(text(source, parentClass.parent!.range)).toBe("geo::Base");
    expect(type).toMatchObject({ kind: "TypeDecl", parent: { name: "geo::Shape", segments: ["geo", "Shape"] } });
    const fnDecl = fn as FunctionDeclNode;
    expect(fnDecl.returnType).toMatchObject({ kind: "NamedType", name: "geo::Point" });
    expect(text(source, (fnDecl.returnType as PathSegments & { nameRange: VelaRange }).nameRange)).toBe("geo::Point");
    expect(fnDecl.params[0]!.typeExpr).toMatchObject({ kind: "NamedType", name: "Ptr", args: [{ kind: "NamedType", name: "geo::Point", segments: ["geo", "Point"] }] });
    const call = (fnDecl.body[0] as ExprStmtNode).expr;
    expect(call).toMatchObject({ kind: "CallExpr", callee: { kind: "IdentifierExpr", name: "stdlib::math::Abs" } });
    const global = (fnDecl.body[1] as ExprStmtNode).expr as IdentifierExprNode;
    expect(spelled(source, global)).toEqual(["geo", "Origin"]);
    expect((fnDecl.body[2] as VarDeclNode).initializer).toMatchObject({ kind: "CallExpr", callee: { name: "SizeOf" }, typeArgs: [{ name: "geo::Point" }], args: [] });
    const ret = (fnDecl.body[3] as ReturnStmtNode).value;
    expect(ret).toMatchObject({
      kind: "CallExpr",
      callee: { name: "Cast" },
      typeArgs: [{ name: "geo::Point" }],
      args: [{
        kind: "Argument",
        value: { kind: "CallExpr", callee: { name: "Init" }, typeArgs: [{ name: "geo::Point", segments: ["geo", "Point"] }], args: [{ kind: "Argument", name: "x", value: { kind: "IntLiteral" } }] },
      }],
    });
  });

  it("keeps parsing after a path that ends in '::'", () => {
    const parsed = parseText("module app { I16 F() { geo::; ret 1; } I16 tail; }");
    expect(errors(parsed)).toEqual(["expected ';', got DOUBLE_COLON ('::')"]);
    const fn = parsed.program.modules[0]!.body[0] as FunctionDeclNode;
    // The path `geo`, the recovered `::` (reported once, like the compiler), then the rest.
    expect(fn.body.map((stmt) => stmt.kind)).toEqual(["ExprStmt", "ExprStmt", "ReturnStmt"]);
    expect(parsed.program.modules[0]!.body[1]).toMatchObject({ kind: "VarDecl", name: "tail" });
  });

  it("stores tags before functions, methods, classes, types, aliases and skeletons", () => {
    const source = "module app {\n  [[visible]] alias W <- I16;\n  [[visible]] class C { [[visible]] I16 M() { ret 1; } [[get, visible]] I16 f; }\n  [[visible]] type T { [[visible]] skeleton U0 S(); }\n  [[visible]] I16 F() { ret 1; }\n  [[static, visible]] I16 g = 1;\n}\n";
    const parsed = parseText(source);
    expect(errors(parsed)).toEqual([]);
    const [alias, cls, type, fn, global] = parsed.program.modules[0]!.body;
    expect([alias, cls, type, fn, global].map((node) => (node as { tags: string[] }).tags)).toEqual([
      ["visible"], ["visible"], ["visible"], ["visible"], ["static", "visible"],
    ]);
    const classDecl = cls as ClassDeclNode;
    expect(classDecl.methods[0]!.tags).toEqual(["visible"]);
    expect(text(source, classDecl.methods[0]!.tagRanges[0])).toBe("visible");
    expect(classDecl.fields[0]!.tags).toEqual(["get", "visible"]);
    expect((type as { methods: FunctionDeclNode[] }).methods[0]!.tags).toEqual(["visible"]);
  });

  it("parses the OnAlloc parent initializer with its arguments", () => {
    const source = "module app { class D : geo::Base { OnAlloc(I16 v) : geo::Base(v: v * 2, w: 1) { } } }";
    const parsed = parseText(source);
    expect(errors(parsed)).toEqual([]);
    const onAlloc = (parsed.program.modules[0]!.body[0] as ClassDeclNode).onAlloc!;
    expect(onAlloc.baseInit).toMatchObject({ kind: "BaseInit", parentType: { name: "geo::Base", segments: ["geo", "Base"] } });
    expect(onAlloc.baseInit!.args.map((arg) => [arg.name, arg.value.kind])).toEqual([["v", "BinaryExpr"], ["w", "IntLiteral"]]);
    expect(text(source, onAlloc.baseInit!.range)).toBe(": geo::Base(v: v * 2, w: 1)");
    expect(text(source, onAlloc.baseInit!.parentType.range)).toBe("geo::Base");
  });

  it("parses every stdlib and example file without errors", () => {
    const files = [...velaFiles(join(velaRoot, "stdlib")), ...velaFiles(join(velaRoot, "examples"))];
    expect(files.length).toBeGreaterThan(10);
    const failures = files.flatMap((path) => {
      const parsed = parseText(readFileSync(path, "utf8"), relative(velaRoot, path).replaceAll("\\", "/"));
      return errors(parsed).map((message) => `${relative(velaRoot, path)}: ${message}`);
    });
    expect(failures).toEqual([]);
  });
});
