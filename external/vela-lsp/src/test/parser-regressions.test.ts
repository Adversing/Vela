import { describe, expect, it } from "vitest";
import { Lexer } from "../vela/lexer.js";
import { TokenKind } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";

const REPRO_TIMEOUT_MS = 2_000;

function parseText(source: string, name = "parser-regression.vl") {
  const uri = `file:///${name}`;
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics);
}

describe("parser progress guards", () => {
  it("P1 malformed import", () => {
    const parsed = parseText("module app { import foo::; I16 recovered; }", "malformed-import.vl");

    expect(parsed.diagnostics.some((diagnostic) => String(diagnostic.code).startsWith("vela.parse."))).toBe(true);
    expect(parsed.program.modules[0]?.imports[0]).toMatchObject({
      kind: "ImportDecl",
      tree: { segments: ["foo"] },
      items: [],
    });
    expect(parsed.program.modules[0]?.body).toContainEqual(expect.objectContaining({ kind: "VarDecl", name: "recovered" }));
  }, REPRO_TIMEOUT_MS);

  it("P2 malformed ASM", () => {
    const parsed = parseText("module app { I16 main() { ASM(5){} ret 0; } }", "malformed-asm.vl");

    expect(parsed.diagnostics.some((diagnostic) => String(diagnostic.code).startsWith("vela.parse."))).toBe(true);
    expect(parsed.program.modules[0]?.body[0]).toMatchObject({
      kind: "FunctionDecl",
      body: [expect.objectContaining({ kind: "AsmBlock" }), expect.objectContaining({ kind: "ReturnStmt" })],
    });
  }, REPRO_TIMEOUT_MS);

  it("P3 bounded parser loops", () => {
    const missingImportOpen = parseText("module app { import foo:: class Next {} I16 tail; }", "import-missing-open.vl");
    expect(missingImportOpen.program.modules[0]?.body).toEqual([
      expect.objectContaining({ kind: "ClassDecl", name: "Next" }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const importBeforePrimitiveDecls = parseText(
      "module app { import foo:: I16 recovered; I16 tail; }",
      "import-before-primitive-decls.vl",
    );
    expect(importBeforePrimitiveDecls.program.modules[0]?.body).toEqual([
      expect.objectContaining({ kind: "VarDecl", name: "recovered" }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const importBeforeCustomTypeDecl = parseText(
      "module app { import foo:: Widget recovered; I16 tail; }",
      "import-before-custom-type-decl.vl",
    );
    expect(importBeforeCustomTypeDecl.program.modules[0]?.body).toEqual([
      expect.objectContaining({ kind: "VarDecl", name: "recovered" }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const importWithoutSemicolon = parseText(
      "module app { import foo::{item} class Next {} I16 tail; }",
      "import-missing-semicolon.vl",
    );
    expect(importWithoutSemicolon.program.modules[0]?.imports[0]?.items.map((item) => item.path)).toEqual([["foo", "item"]]);
    expect(importWithoutSemicolon.program.modules[0]?.body).toEqual([
      expect.objectContaining({ kind: "ClassDecl", name: "Next" }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const asmBeforeReturn = parseText(
      "module app { I16 main(){ ASM([[in]] R0 = value; ret 7; } I16 tail; }",
      "asm-missing-close-and-open.vl",
    );
    expect(asmBeforeReturn.program.modules[0]?.body).toEqual([
      expect.objectContaining({
        kind: "FunctionDecl",
        name: "main",
        body: [
          expect.objectContaining({ kind: "AsmBlock", bindings: [expect.objectContaining({ register: "R0", variable: "value" })] }),
          expect.objectContaining({ kind: "ReturnStmt" }),
        ],
      }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const asmBeforeLocalDecl = parseText(
      "module app { I16 main(){ ASM([[in]] R0 = value; I16 local = 3; ret local; } I16 tail; }",
      "asm-before-local-decl.vl",
    );
    expect(asmBeforeLocalDecl.program.modules[0]?.body).toEqual([
      expect.objectContaining({
        kind: "FunctionDecl",
        name: "main",
        body: [
          expect.objectContaining({ kind: "AsmBlock", bindings: [expect.objectContaining({ register: "R0", variable: "value" })] }),
          expect.objectContaining({ kind: "VarDecl", name: "local" }),
          expect.objectContaining({ kind: "ReturnStmt" }),
        ],
      }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const asmBeforeAssignment = parseText(
      "module app { I16 main(){ ASM([[in]] R0 = value; value = other; ret value; } I16 tail; }",
      "asm-before-assignment.vl",
    );
    expect(asmBeforeAssignment.program.modules[0]?.body).toEqual([
      expect.objectContaining({
        kind: "FunctionDecl",
        name: "main",
        body: [
          expect.objectContaining({ kind: "AsmBlock", bindings: [expect.objectContaining({ register: "R0", variable: "value" })] }),
          expect.objectContaining({ kind: "Assignment" }),
          expect.objectContaining({ kind: "ReturnStmt" }),
        ],
      }),
      expect.objectContaining({ kind: "VarDecl", name: "tail" }),
    ]);

    const asmMissingBodyOpen = parseText(
      "module app { I16 main(){ ASM([[in]] R0 = value;) ret 7; } I16 tail; }",
      "asm-missing-body-open.vl",
    );
    expect(asmMissingBodyOpen.program.modules[0]?.body[0]).toMatchObject({
      kind: "FunctionDecl",
      body: [expect.objectContaining({ kind: "AsmBlock" }), expect.objectContaining({ kind: "ReturnStmt" })],
    });

    const asmMissingBindingClose = parseText(
      "module app { I16 main(){ ASM([[in]] R0 = value; { MOV R0, R0 } ret 7; } I16 tail; }",
      "asm-missing-binding-close.vl",
    );
    expect(asmMissingBindingClose.program.modules[0]?.body[0]).toMatchObject({
      kind: "FunctionDecl",
      body: [expect.objectContaining({ kind: "AsmBlock" }), expect.objectContaining({ kind: "ReturnStmt" })],
    });

    const missingBodyOpeners = [
      ["class", "module app { class Broken I16 recovered; I16 tail; }", { kind: "ClassDecl", name: "Broken" }],
      ["type", "module app { type Broken I16 recovered; I16 tail; }", { kind: "TypeDecl", name: "Broken" }],
      ["function", "module app { I16 Broken() I16 recovered; I16 tail; }", { kind: "FunctionDecl", name: "Broken" }],
    ] as const;
    for (const [label, source, declaration] of missingBodyOpeners) {
      const parsed = parseText(source, `missing-${label}-body-open.vl`);
      expect(parsed.diagnostics.some((diagnostic) => String(diagnostic.code).startsWith("vela.parse.")), label).toBe(true);
      expect(parsed.diagnostics.length, label).toBeLessThan(50);
      expect(parsed.program.modules[0]?.body, label).toEqual([
        expect.objectContaining(declaration),
        expect.objectContaining({ kind: "VarDecl", name: "recovered" }),
        expect.objectContaining({ kind: "VarDecl", name: "tail" }),
      ]);
    }

    const malformedCases = [
      ["import path", "module app { import pkg::5; I16 tail; }"],
      ["import module list", "module app { import pkg::{5, item}; I16 tail; }"],
      ["tag list", "module app { [[5, value]] I16 field; }"],
      ["class body", "module app { class Broken { 5 } I16 tail; }"],
      ["type body", "module app { type Broken { , } I16 tail; }"],
      ["function block", "module app { I16 main() { , ret 0; } }"],
      ["call arguments", "module app { I16 take(I16 value) { ret value; } I16 main() { ret take(,); } }"],
      ["named arguments", "module app { class Box { OnAlloc(I16 x) {} } I16 main() { Box box = Init<Box>(x: ); ret 0; } }"],
      ["multi-dispatch targets", "module app { I16 main() { {,}.Draw(); ret 0; } }"],
      ["truncated delimiters at EOF", "module app { I16 main(I16 value { ASM([[in]] R0 = value;"],
    ] as const;

    for (const [label, source] of malformedCases) {
      const parsed = parseText(source, `${label.replaceAll(" ", "-")}.vl`);
      expect(parsed.diagnostics.length, label).toBeGreaterThan(0);
      expect(parsed.diagnostics.some((diagnostic) => String(diagnostic.code).startsWith("vela.parse.")), label).toBe(true);
      expect(parsed.diagnostics.length, label).toBeLessThan(50);
      expect(parsed.program.modules.length, label).toBeGreaterThan(0);
    }

    for (const parsed of [
      missingImportOpen,
      importBeforePrimitiveDecls,
      importBeforeCustomTypeDecl,
      importWithoutSemicolon,
      asmBeforeReturn,
      asmBeforeLocalDecl,
      asmBeforeAssignment,
      asmMissingBodyOpen,
      asmMissingBindingClose,
    ]) {
      expect(parsed.diagnostics.some((diagnostic) => String(diagnostic.code).startsWith("vela.parse."))).toBe(true);
      expect(parsed.diagnostics.length).toBeLessThan(50);
    }

    const valid = parseText(`module app {
      import stdlib::types::{int};
      type Drawable { skeleton U0 Draw(); }
      class Shape { OnAlloc() {} U0 Draw() { ret; } }
      I16 main() {
        Shape shape = Init<Shape>();
        ASM([[in]] R0 = shape;) { MOV R0, R0 }
        {shape}.Draw();
        ret 0;
      }
    }`, "valid-bounded-loops.vl");
    expect(valid.diagnostics).toEqual([]);
  }, REPRO_TIMEOUT_MS);
});

describe("inline ASM hash shift amounts", () => {
  it("preserves every legacy CPU shift-amount spelling without diagnostics", () => {
    const source = `module app { I16 main() {
      ASM() {
        LSL R0, R1, #5
        LSR R2, # 1_0
        ADD R3, R3, R4 LSL #V5
        ADD R5, R5, R6, ASR # VB0_101
        ROR R7, R8, #+5
        LSL R9, R10, #V+5
        LSR R11, R12, #VB+00101
        ASR R0, R1, #-1
        LSLS R2, R3, #5
        LSLLS R4, R5, #5
        LSLSEQ R6, R7, #5
        LSL R8, R9, #V +5
        LSR R10, R11, #VB +00101
        LSL /* opcode gap */ R0, R1, #5
        ADD R0, R1, R2 LSL /* amount gap */ #V +2
      }
      ret 0;
    } }`;
    const uri = "file:///hash-shifts.vl";
    const lexed = new Lexer(source, uri).tokenize();
    const parsed = parseVela(source, uri, lexed.tokens, lexed.diagnostics);

    expect(parsed.diagnostics).toEqual([]);
    expect(lexed.tokens.filter((token) => token.kind === TokenKind.AsmImmediate).map((token) => token.lexeme)).toEqual([
      "#5",
      "# 1_0",
      "#V5",
      "# VB0_101",
      "#+5",
      "#V+5",
      "#VB+00101",
      "#-1",
      "#5",
      "#5",
      "#5",
      "#V +5",
      "#VB +00101",
      "#5",
      "#V +2",
    ]);
    expect((parsed.program.modules[0]?.body[0] as any).body[0].body).toEqual([
      "LSL R0 , R1 , #5",
      "LSR R2 , # 1_0",
      "ADD R3 , R3 , R4 LSL #V5",
      "ADD R5 , R5 , R6 , ASR # VB0_101",
      "ROR R7 , R8 , #+5",
      "LSL R9 , R10 , #V+5",
      "LSR R11 , R12 , #VB+00101",
      "ASR R0 , R1 , #-1",
      "LSLS R2 , R3 , #5",
      "LSLLS R4 , R5 , #5",
      "LSLSEQ R6 , R7 , #5",
      "LSL R8 , R9 , #V +5",
      "LSR R10 , R11 , #VB +00101",
      "LSL R0 , R1 , #5",
      "ADD R0 , R1 , R2 LSL #V +2",
    ]);
  });

  it.each([
    ["ordinary source", "module app { I16 main() { ret #5; } }"],
    ["generic ASM immediate", "module app { I16 main() { ASM() { MOV R0, #5 } ret 0; } }"],
    ["hash comment in ASM", "module app { I16 main() { ASM() { # not a comment } ret 0; } }"],
    ["space inside VB prefix", "module app { I16 main() { ASM() { LSL R0, R1, #V B101 } ret 0; } }"],
  ])("keeps # invalid for %s", (_name, source) => {
    const lexed = new Lexer(source, "file:///invalid-hash.vl").tokenize();
    expect(lexed.diagnostics).toContainEqual(expect.objectContaining({ code: "vela.lex.unexpectedCharacter" }));
  });
});

describe("name positions", () => {
  // The compiler's first error for a token that is no name where one is expected: its text and 1-based position.
  it.each([
    ["module app { [[1]] I16 x = 0; }", "expected identifier, got INT_LITERAL ('1')", 16],
    ["module app { alias 1 <- I16; }", "expected identifier, got INT_LITERAL ('1')", 20],
    ["module app { primitive 1; }", "expected identifier, got INT_LITERAL ('1')", 24],
    ["module app { I16 F<1>() { ret 0; } }", "expected identifier, got INT_LITERAL ('1')", 20],
    ["module app { class 1 {} }", "expected identifier, got INT_LITERAL ('1')", 20],
    ["module app { class A { I16 1; } }", "unexpected token in class body: 'I16'", 24],
    ["module app { type 1 {} }", "expected identifier, got INT_LITERAL ('1')", 19],
    ["module app { type T { skeleton I16 1(); } }", "expected identifier, got INT_LITERAL ('1')", 36],
    ["module app { I16 true = 1; }", "expected identifier, got TRUE_LITERAL ('true')", 18],
    ["module app { I16 F(I16 1) { ret 0; } }", "expected identifier, got INT_LITERAL ('1')", 24],
    ["module app { U0 main() { I16 1 = 0; } }", "expected ';', got INT_LITERAL ('1')", 30],
    ["module app { U0 main() { for (I16 1 = 0; true; ) {} } }", "expected ';', got INT_LITERAL ('1')", 35],
    ["module app { U0 main() { {main, main}.1(); } }", "expected identifier, got INT_LITERAL ('1')", 39],
    ["module app { U0 main() { I16 x = 0; x = x.2; } }", "expected identifier, got INT_LITERAL ('2')", 43],
    ["module app { U0 main() { I16 x = 0; ASM([[in]] 1 = x) {} } }", "expected identifier, got INT_LITERAL ('1')", 48],
    ["module app { U0 main() { I16 x = 0; ASM([[in]] R0 = 1) {} } }", "expected identifier, got INT_LITERAL ('1')", 53],
    ["module app { import ::x; }", "expected an import path segment", 21],
    ["module app { I16 x = 1::y; }", "expected ';', got DOUBLE_COLON ('::')", 23],
  ])("reports the compiler's error for %s", (source, message, column) => {
    const first = parseText(source, "names.vl").diagnostics[0];
    expect([first?.message, first?.range.start.line, first?.range.start.column]).toEqual([message, 1, column]);
  });
});

describe("forms of the new model, with their ranges", () => {
  const source = `module app {
    [[visible]] primitive Box<T>;
    [[intrinsic, visible]] T Make<T : Storeable>(...);
    class Pair<A, B> {
        A first;
        Ptr<Self> Me() { ret self.Pointer(); }
    }
    I16 main() {
        Pair<I16, U8> pair = Init<Pair<I16, U8>>(4, b: 5);
        B8 flags = true && !false;
        Ptr<U0> nothing = null;
        ret lib::Make<I16>(x: 1) + Counter::Count();
    }
}`;
  const parsed = parseText(source, "forms.vl");
  const text = (range: { start: { offset: number }; end: { offset: number } } | undefined) => range ? source.slice(range.start.offset, range.end.offset) : undefined;
  const module = parsed.program.modules[0]!;

  it("parses without errors", () => {
    expect(parsed.diagnostics).toEqual([]);
  });

  it("parses a primitive declaration and its type parameters", () => {
    const primitive = module.body[0]!;
    expect(primitive.kind).toBe("PrimitiveDecl");
    if (primitive.kind !== "PrimitiveDecl") return;
    expect([text(primitive.range), text(primitive.nameRange), primitive.genericParams.map((param) => [param.name, text(param.nameRange)])])
      .toEqual(["primitive Box<T>;", "Box", [["T", "T"]]]);
  });

  it("parses a bodiless variadic intrinsic with a bounded type parameter", () => {
    const intrinsic = module.body[1]!;
    expect(intrinsic.kind).toBe("FunctionDecl");
    if (intrinsic.kind !== "FunctionDecl") return;
    expect([intrinsic.hasBody, intrinsic.variadic, text(intrinsic.nameRange), intrinsic.tags]).toEqual([false, true, "Make", ["intrinsic", "visible"]]);
    const [param] = intrinsic.genericParams;
    expect([param?.name, text(param?.range), text(param?.bound?.range)]).toEqual(["T", "T : Storeable", "Storeable"]);
  });

  it("parses a generic class and Self", () => {
    const pair = module.body[2]!;
    expect(pair.kind).toBe("ClassDecl");
    if (pair.kind !== "ClassDecl") return;
    expect(pair.genericParams.map((param) => [param.name, text(param.nameRange)])).toEqual([["A", "A"], ["B", "B"]]);
    const me = pair.methods[0]!;
    expect(me.returnType?.kind).toBe("NamedType");
    if (me.returnType?.kind !== "NamedType") return;
    expect([text(me.returnType.range), me.returnType.args.map((arg) => text(arg.range))]).toEqual(["Ptr<Self>", ["Self"]]);
  });

  it("parses type arguments, positional and named arguments of a call", () => {
    const main = module.body[3]!;
    if (main.kind !== "FunctionDecl") throw new Error("main");
    const declaration = main.body[0]!;
    if (declaration.kind !== "VarDecl" || declaration.initializer?.kind !== "CallExpr") throw new Error("Init");
    const init = declaration.initializer;
    expect([text(declaration.typeExpr.range), text(init.callee.range), init.typeArgs.map((arg) => text(arg.range)), text(init.argsRange)])
      .toEqual(["Pair<I16, U8>", "Init", ["Pair<I16, U8>"], "(4, b: 5)"]);
    const [built] = init.typeArgs;
    if (built?.kind !== "NamedType") throw new Error("type argument");
    expect(built.args.map((arg) => text(arg.range))).toEqual(["I16", "U8"]);
    expect(init.args.map((arg) => [arg.name, text(arg.nameRange), text(arg.value.range), text(arg.range)])).toEqual([
      [undefined, undefined, "4", "4"],
      ["b", "b", "5", "b: 5"],
    ]);
  });

  it("parses B8 and null literals", () => {
    const main = module.body[3]!;
    if (main.kind !== "FunctionDecl") throw new Error("main");
    const [, flags, nothing] = main.body;
    if (flags?.kind !== "VarDecl" || flags.initializer?.kind !== "BinaryExpr" || nothing?.kind !== "VarDecl") throw new Error("literals");
    const { left, right } = flags.initializer;
    expect([left.kind, text(left.range), right.kind, text(right.range)]).toEqual(["BoolLiteral", "true", "UnaryExpr", "!false"]);
    expect([nothing.initializer?.kind, text(nothing.initializer?.range)]).toEqual(["NullLiteral", "null"]);
  });

  it("parses generic and static calls through paths", () => {
    const main = module.body[3]!;
    if (main.kind !== "FunctionDecl") throw new Error("main");
    const returned = main.body[3]!;
    if (returned.kind !== "ReturnStmt" || returned.value?.kind !== "BinaryExpr") throw new Error("ret");
    const { left, right } = returned.value;
    if (left.kind !== "CallExpr" || right.kind !== "CallExpr") throw new Error("calls");
    expect([left.callee.name, left.callee.segmentRanges.map(text), left.typeArgs.map((arg) => text(arg.range)), left.args.map((arg) => arg.name)])
      .toEqual(["lib::Make", ["lib", "Make"], ["I16"], ["x"]]);
    expect([right.callee.name, right.callee.segmentRanges.map(text), text(right.range)]).toEqual(["Counter::Count", ["Counter", "Count"], "Counter::Count()"]);
  });

  // As the compiler: `<` opens type arguments only before a closed list followed by `(`.
  it.each([
    ["F<I16>(3)", "CallExpr"],
    ["a < b && c > (d)", "BinaryExpr"],
    ["a < b > (c)", "CallExpr"],
  ])("reads %s as a %s", (expression, kind) => {
    const program = parseText(`module app { I16 main() { ret ${expression}; } }`, "less-than.vl");
    const main = program.program.modules[0]!.body[0]!;
    if (main.kind !== "FunctionDecl" || main.body[0]?.kind !== "ReturnStmt") throw new Error("ret");
    expect(main.body[0].value?.kind).toBe(kind);
  });
});
