import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { completions, definition, hover, references, rename, semanticTokens, semanticTokenTypes } from "../lsp/features.js";
import { offsetToVelaPosition, type VelaDiagnostic } from "../vela/model.js";
import type { FileState } from "../workspace/workspaceIndex.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { compilerVerdict, lspRoot } from "./conformance.js";

// PROMPT 3.1 / 3.3: the documented ASM syntax (docs/language.md §16) and the compiler's lexical errors in the raw body.
const corpusRoot = join(lspRoot, "src", "test", "fixtures", "conformance");
const EOLS: [string, string][] = [["LF", "\n"], ["CRLF", "\r\n"]];

function withEol(source: string, eol: string): string {
  return source.replace(/\r?\n/gu, eol);
}

function open(source: string, name = "asm-syntax-fixture.vl") {
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const uri = pathToFileURL(resolve(name)).toString();
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, state };
}

function errors(index: WorkspaceIndex, uri: string): VelaDiagnostic[] {
  return index.diagnostics(uri).filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error);
}

function text(source: string, diagnostic: VelaDiagnostic): string {
  return source.slice(diagnostic.range.start.offset, diagnostic.range.end.offset);
}

/** LSP position of `needle` (the `occurrence`-th match, from 0) shifted by `delta` characters. */
function at(source: string, needle: string, delta = 0, occurrence = 0) {
  let offset = -1;
  for (let count = 0; count <= occurrence; count++) {
    offset = source.indexOf(needle, offset + 1);
    if (offset < 0) throw new Error(`needle not found: ${needle}`);
  }
  const position = offsetToVelaPosition(source, offset + delta);
  return { line: position.line - 1, character: position.column - 1 };
}

/** The semantic token type starting at `position`, or undefined when the server leaves it to TextMate. */
function tokenTypeAt(state: FileState, position: { line: number; character: number }): string | undefined {
  const data = semanticTokens(state).data;
  let line = 0;
  let character = 0;
  for (let index = 0; index < data.length; index += 5) {
    line += data[index]!;
    character = data[index] === 0 ? character + data[index + 1]! : data[index + 1]!;
    if (line === position.line && character === position.character) {
      return semanticTokenTypes[data[index + 3]!];
    }
  }
  return undefined;
}

describe("ASM bindings are declared only inside ASM(...) (PROMPT 3.1)", () => {
  it.each([
    ["asm_body_binding_in.vl"],
    ["asm_body_binding_out.vl"],
    ["asm_body_tag_bogus.vl"],
  ])("reports %s like the compiler, on the [[ token", async (name) => {
    const entry = join(corpusRoot, name);
    const compiler = await compilerVerdict({ entry, projectRoot: corpusRoot });
    expect(compiler.ok).toBe(false);
    for (const [, eol] of EOLS) {
      const source = withEol(readFileSync(entry, "utf8"), eol);
      const { index, uri } = open(source);
      expect(errors(index, uri).map((diagnostic) => ({
        code: diagnostic.code,
        message: diagnostic.message,
        hint: diagnostic.hint,
        text: text(source, diagnostic),
        line: diagnostic.range.start.line,
        column: diagnostic.range.start.column,
      }))).toEqual([{
        code: "vela.parse.asmBodyTag",
        message: compiler.message,
        hint: compiler.hint,
        text: "[[",
        line: compiler.line,
        column: compiler.column,
      }]);
    }
  }, 60_000);

  it("reports every [[ in the body, where the compiler stops at the first", () => {
    const source = "module app {\n    I16 main() {\n        I16 x = 1;\n        ASM() {\n            [[in]] R0 = x;\n            MOV R1, R0\n            [[out]] R1 = x;\n            [[bogus]]\n        }\n        ret x;\n    }\n}\n";
    const { index, uri } = open(source);
    expect(errors(index, uri).map((diagnostic) => [diagnostic.range.start.line, text(source, diagnostic), diagnostic.message])).toEqual([
      [5, "[[", "ASM binding [[in]] must be declared inside ASM(...), not in the raw body"],
      [7, "[[", "ASM binding [[out]] must be declared inside ASM(...), not in the raw body"],
      [8, "[[", "tags are not valid inside the raw ASM body"],
    ]);
  });

  it.each(EOLS)("classifies a binding written in the body as raw DE1 (%s)", (_name, eol) => {
    const source = withEol("module app {\n    I16 main() {\n        I16 x = 1;\n        ASM() {\n            [[in]] R0 = x;\n            MOV R1, R0\n            [[bogus]] R1 = x;\n        }\n        ret x;\n    }\n}\n", eol);
    const { state } = open(source);
    expect(tokenTypeAt(state, at(source, "[[in]]", 2))).not.toBe("enumMember");
    expect(tokenTypeAt(state, at(source, "[[bogus]]", 2))).not.toBe("enumMember");
    expect(tokenTypeAt(state, at(source, "MOV"))).toBe("macro");
    expect(tokenTypeAt(state, at(source, "R0 = x"))).toBe("enumMember");
  });

  it("keeps the documented absAsm example and the corpus binding program valid and coloured", () => {
    const absAsm = "module app {\n    I16 absAsm(I16 x) {\n        I16 out = 0;\n        ASM(\n            [[in]] R0 = x;\n            [[out]] R0 = out;\n        ) {\n            ABS R0, R0\n        }\n        ret out;\n    }\n    I16 main() { ret absAsm(0 - 3); }\n}\n";
    const corpus = readFileSync(join(corpusRoot, "valid_asm_in_out.vl"), "utf8");
    for (const [source, variable, kind] of [[absAsm, "x", "parameter"], [corpus, "x", "variable"]] as const) {
      for (const [, eol] of EOLS) {
        const current = withEol(source, eol);
        const { index, uri, state } = open(current);
        expect(errors(index, uri)).toEqual([]);
        expect(tokenTypeAt(state, at(current, "[[in]]", 2))).toBe("enumMember");
        expect(tokenTypeAt(state, at(current, "[[out]]", 2))).toBe("enumMember");
        expect(tokenTypeAt(state, at(current, "[[in]] R0", "[[in]] ".length))).toBe("enumMember");
        expect(tokenTypeAt(state, at(current, `R0 = ${variable};`, "R0 = ".length))).toBe(kind);
        expect(tokenTypeAt(state, at(current, "[[out]] R", "[[out]] R0 = ".length))).toBe("variable");
      }
    }
    const { state } = open(absAsm);
    expect(tokenTypeAt(state, at(absAsm, "ABS"))).toBe("macro");
    const corpusState = open(corpus).state;
    expect(tokenTypeAt(corpusState, at(corpus, "ADD"))).toBe("macro");
  });

  it("keeps definition, hover, references and rename on the variable bound in ASM(...)", () => {
    const source = readFileSync(join(corpusRoot, "valid_asm_in_out.vl"), "utf8").replace(/\r\n/gu, "\n");
    const { index, uri } = open(source);
    const bound = at(source, "R0 = x;", "R0 = ".length);
    const [target] = definition(index, uri, bound);
    expect(target?.range.start).toEqual(at(source, "I16 x", "I16 ".length));
    const contents = hover(index, uri, bound)?.contents;
    expect(typeof contents === "object" && "value" in contents ? contents.value : "").toContain("x");
    expect(references(index, uri, bound, true).map((location) => location.range.start)).toEqual([
      at(source, "I16 x", "I16 ".length),
      bound,
    ]);
    const edits = rename(index, { textDocument: { uri }, position: bound, newName: "input" }).changes?.[uri] ?? [];
    expect(edits.map((edit) => edit.range.start)).toEqual([at(source, "I16 x", "I16 ".length), bound]);
  });

  it("leaves body identifiers out of references and rename, as before", () => {
    const source = readFileSync(join(corpusRoot, "asm_body_binding_in.vl"), "utf8").replace(/\r\n/gu, "\n");
    const { index, uri } = open(source);
    const declaration = at(source, "I16 x", "I16 ".length);
    const expected = [declaration, at(source, "ret x", "ret ".length)];
    expect(references(index, uri, declaration, true).map((location) => location.range.start)).toEqual(expected);
    const edits = rename(index, { textDocument: { uri }, position: declaration, newName: "input" }).changes?.[uri] ?? [];
    expect(edits.map((edit) => edit.range.start)).toEqual(expected);
  });

  it("completes in and out only in the binding list", () => {
    const source = "module app {\n    I16 main() {\n        I16 x = 1;\n        ASM(\n            [[i]] R0 = x;\n        ) {\n            [[i\n            MOV R1, R0\n        }\n        ret x;\n    }\n}\n";
    const { index, uri } = open(source);
    expect(completions(index, uri, at(source, "[[i", 2)).map((item) => item.label)).toEqual(["in", "out"]);
    expect(completions(index, uri, at(source, "[[i", 2, 1))).toEqual([]);
  });
});

describe("one error per malformed # operand in an ASM body (PROMPT 3.3)", () => {
  it.each([["#VB2"], ["#5_"], ["#V"], ["#0x10"], ["#V+"]])("reports LSL R0, R1, %s once, with the compiler's message", (operand) => {
    const source = `module app {\n    I16 main() {\n        ASM() {\n            MOV R0, R1\n            LSL R0, R1, ${operand}\n            MOV R1, R0\n        }\n        ret 0;\n    }\n}\n`;
    const { index, uri } = open(source);
    const lineErrors = errors(index, uri).filter((diagnostic) => diagnostic.range.start.line === 5);
    expect(lineErrors.map((diagnostic) => [diagnostic.message, text(source, diagnostic)])).toEqual([["unexpected character '#'", "#"]]);
    expect(errors(index, uri)).toHaveLength(1);
  });

  // Python's repr(), as `unexpected character {ch!r}` prints it (checked against the compiler).
  it.each([
    ["@", "'@'"],
    ["\\", "'\\\\'"],
    [" ", "'\\xa0'"],
    ["\u0001", "'\\x01'"],
    ["​", "'\\u200b'"],
    [" ", "'\\u2028'"],
    ["😀", "'😀'"],
  ])("spells the unexpected character %j like the compiler", (character, repr) => {
    const source = `module app { I16 main() { ret 0 ${character} ; } }\n`;
    const { index, uri } = open(source);
    expect(errors(index, uri)[0]?.message).toBe(`unexpected character ${repr}`);
  });

  it.each([["asm_shift_hash_vb2.vl"], ["asm_shift_hash_underscore.vl"]])("matches the compiler on %s", async (name) => {
    const entry = join(corpusRoot, name);
    const compiler = await compilerVerdict({ entry, projectRoot: corpusRoot });
    const source = readFileSync(entry, "utf8");
    const { index, uri } = open(source);
    expect(errors(index, uri).map((diagnostic) => [diagnostic.message, diagnostic.range.start.line, diagnostic.range.start.column]))
      .toEqual([[compiler.message, compiler.line, compiler.column]]);
  }, 60_000);
});
