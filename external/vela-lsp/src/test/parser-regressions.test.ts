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
      ["Init arguments", "module app { class Box { OnAlloc() {} } I16 main() { Box box = Init<Box>(5); ret 0; } }"],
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
