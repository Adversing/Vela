import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { definition, hover, semanticTokenModifiers, semanticTokens, semanticTokenTypes } from "../lsp/features.js";
import { lspPositionToOffset, offsetToVelaPosition, TokenKind } from "../vela/model.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

// PROMPT.md 4.1 colour sample. `Shape s = Init<Square>(w: 3)` copies a Square into a Shape: an intentional error.
const COLOR_SAMPLE = `module demo {
    import stdlib::types::bool::{Bool};
    alias Word <- U16;
    class Shape {
        [[get, set]] I16 width;
        OnAlloc(I16 w) { width = w; }
        I16 Area() { ret width * 2; }
    }
    class Square : Shape {
        I16 Area() { ret width * width; }
    }
    class Flags {
        [[static]] Bool ready = Init<Bool>(val: true);
    }
    I16 main() {
        Shape s = Init<Square>(w: 3);
        B8 ok = s.Area() > 4 && !false;
        for (I16 i = 0; i < 10; i++) { Print(i); }
        F16 f = 1.5;
        Ptr<U8> p = Cast<Ptr<U8>>(Malloc(SizeOf<I16>()));
        I16 n = 3;
        ASM([[in]] R0 = n;) {
            LSL R1, R0, #2
        loop:
            B loop
        }
        ret s.GetWidth();
    }
}
`;

interface DecodedToken {
  line: number;
  character: number;
  length: number;
  text: string;
  tokenType: string;
  tokenModifiers: string[];
}

function fixture(source: string, name = "tokens-fixture.vl") {
  const uri = pathToFileURL(resolve(name)).toString();
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, state };
}

function decode(source: string, data: number[]): DecodedToken[] {
  const lines = source.split(/\r\n|\r|\n/u);
  const tokens: DecodedToken[] = [];
  let line = 0;
  let character = 0;
  for (let index = 0; index < data.length; index += 5) {
    line += data[index]!;
    character = data[index] === 0 ? character + data[index + 1]! : data[index + 1]!;
    const length = data[index + 2]!;
    tokens.push({
      line,
      character,
      length,
      text: lines[line]!.slice(character, character + length),
      tokenType: semanticTokenTypes[data[index + 3]!]!,
      tokenModifiers: semanticTokenModifiers.filter((_, bit) => (data[index + 4]! & (1 << bit)) !== 0),
    });
  }
  return tokens;
}

function at(source: string, needle: string, delta = 0) {
  const offset = source.indexOf(needle);
  if (offset < 0) throw new Error(`needle not found: ${needle}`);
  const position = offsetToVelaPosition(source, offset + delta);
  return { line: position.line - 1, character: position.column - 1 };
}

function tokenAt(tokens: DecodedToken[], position: { line: number; character: number }) {
  return tokens.find((token) => token.line === position.line && token.character === position.character);
}

describe("semantic token performance (PROMPT 3.1)", () => {
  it("classifies a generated 1000-function file in well under two seconds", () => {
    const header = "module app {\n    import stdlib::types::int::{Int};\n    import stdlib::types::{bool, char, float, string, array, matrix};\n    import stdlib::math::{Max};\n";
    const fn = (i: number) => `    I16 f${i}(I16 a) { Int boxed = a; I16 r = boxed.Abs() + Max(a, ${i}); if (r > ${i} && a != 0) { ret r; } ret a; }\n`;
    const source = header + Array.from({ length: 1000 }, (_, i) => fn(i)).join("") + "    I16 main() { ret f0(1); }\n}\n";
    const { state } = fixture(source, "perf-1000.vl");
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const start = performance.now();
    const data = semanticTokens(state).data;
    const elapsed = performance.now() - start;

    expect(data.length).toBeGreaterThan(5 * 1000 * 10);
    expect(elapsed).toBeLessThan(2000);
  }, 60_000);
});

describe("semantic token classification (PROMPT 3.2)", () => {
  it("leaves comments, literals, keywords, operators, null and self to the TextMate grammar", () => {
    const source = `${COLOR_SAMPLE.replace("I16 Area() { ret width * 2; }", "I16 Area() { /* note */ Ptr<Shape> none = null; ret self.width * 2; }")}// trailing\n`;
    const { state } = fixture(source);
    const tokens = decode(source, semanticTokens(state).data);
    const lexicalKinds = new Map(state.parse.allTokens.map((token) => [`${token.range.start.line - 1}:${token.range.start.column - 1}`, token.kind]));

    const lexical = tokens.filter((token) => {
      const kind = lexicalKinds.get(`${token.line}:${token.character}`);
      return kind !== TokenKind.Identifier;
    });
    expect(lexical).toEqual([]);
    expect(tokens.filter((token) => ["keyword", "operator", "comment", "string"].includes(token.tokenType))).toEqual([]);
    expect(tokens.find((token) => token.text === "self")).toBeUndefined();
    expect(tokens.find((token) => token.text === "null")).toBeUndefined();
  });

  it("keeps semantic and contextual token types", () => {
    const { state } = fixture(COLOR_SAMPLE);
    const tokens = decode(COLOR_SAMPLE, semanticTokens(state).data);
    const expectations: [string, number, string][] = [
      ["Shape {", 0, "class"],
      ["Area() { ret width * 2", 0, "method"],
      ["width;", 0, "property"],
      ["w) {", 0, "parameter"],
      ["Word <-", 0, "type"],
      ["I16 width", 0, "type"],
      // Prelude names are library symbols: Print a function, I16 a type.
      ["Print(i)", 0, "function"],
      ["stdlib::", 0, "namespace"],
      ["get, set", 0, "enumMember"],
      ["R0 = n", 0, "enumMember"],
      ["n;) {", 0, "variable"],
      ["loop:", 0, "function"],
      ["LSL", 0, "macro"],
      ["main()", 0, "function"],
    ];
    for (const [needle, delta, tokenType] of expectations) {
      expect(tokenAt(tokens, at(COLOR_SAMPLE, needle, delta)), needle).toMatchObject({ tokenType });
    }
  });

  it("fixes the classifications listed in PROMPT 3.2B", () => {
    const { state } = fixture(COLOR_SAMPLE);
    const tokens = decode(COLOR_SAMPLE, semanticTokens(state).data);

    expect(tokenAt(tokens, at(COLOR_SAMPLE, "Square : Shape", "Square : ".length))).toMatchObject({ text: "Shape", tokenType: "class" });
    const tagType = tokenAt(tokens, at(COLOR_SAMPLE, "get, set"))!.tokenType;
    expect(tokenAt(tokens, at(COLOR_SAMPLE, "[[static]]", 2))).toMatchObject({ text: "static", tokenType: tagType });
    expect(tokenAt(tokens, at(COLOR_SAMPLE, "[[in]]", 2))).toMatchObject({ text: "in", tokenType: tagType });
    expect(tokenAt(tokens, at(COLOR_SAMPLE, "Init<Square>(w", "Init<Square>(".length))).toMatchObject({ text: "w", tokenType: "parameter" });
    expect(tokenAt(tokens, at(COLOR_SAMPLE, "Init<Bool>(val", "Init<Bool>(".length))).toMatchObject({ text: "val", tokenType: "parameter" });

    const bindings = "module demo {\n    I16 main() {\n        I16 i = 1;\n        I16 o = 0;\n        ASM(\n            [[in]] R0 = i;\n            [[out]] R1 = o;\n        ) {\n            MOV R1, R0\n        }\n        ret o;\n    }\n}\n";
    const bindingTokens = decode(bindings, semanticTokens(fixture(bindings).state).data);
    expect(tokenAt(bindingTokens, at(bindings, "[[in]]", 2))).toMatchObject({ text: "in", tokenType: tagType });
    expect(tokenAt(bindingTokens, at(bindings, "[[out]]", 2))).toMatchObject({ text: "out", tokenType: tagType });
  });

  it("does not colour a binding written in the ASM body as a tag (PROMPT 3.1)", () => {
    const source = "module demo {\n    I16 main() {\n        I16 i = 1;\n        ASM() {\n            [[in]] R0 = i;\n            MOV R1, R0\n        }\n        ret i;\n    }\n}\n";
    const { state } = fixture(source);
    const tokens = decode(source, semanticTokens(state).data);
    const tagType = tokenAt(decode(COLOR_SAMPLE, semanticTokens(fixture(COLOR_SAMPLE).state).data), at(COLOR_SAMPLE, "get, set"))!.tokenType;
    const bodyLine = at(source, "[[in]]").line;
    expect(tokens.filter((token) => token.line === bodyLine && ["[[", "in", "]]"].includes(token.text) && token.tokenType === tagType)).toEqual([]);
    expect(tokenAt(tokens, at(source, "MOV"))).toMatchObject({ text: "MOV", tokenType: "macro" });
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1).map((diagnostic) => [diagnostic.code, diagnostic.range.start.line - 1, diagnostic.range.start.column - 1]))
      .toEqual([["vela.parse.asmBodyTag", bodyLine, at(source, "[[in]]").character]]);
  });

  it("resolves Init argument names on the OnAlloc parameter", () => {
    const source = "module demo {\n    class Shape {\n        I16 width;\n        OnAlloc(I16 w) { width = w; }\n    }\n    I16 main() {\n        Shape s = Init<Shape>(w: 3);\n        ret 0;\n    }\n}\n";
    const tokens = decode(source, semanticTokens(fixture(source).state).data);
    expect(tokenAt(tokens, at(source, "(w: 3", 1))).toMatchObject({ text: "w", tokenType: "parameter" });
    expect(tokenAt(tokens, at(source, "(w: 3", 1))!.tokenModifiers).not.toContain("declaration");
  });
});

describe("UTF-16 positions with CRLF and non-ASCII text (PROMPT 4.2)", () => {
  const lines = [
    "module app {",
    "    // emoji 😀 and accents àèìòù before the symbols",
    "    I16 è = 1;",
    "    I16 Twice(I16 value) { ret value + value; }",
    "    I16 main() { Ptr<U8> banner = \"😀 ciao\"; /* 🚀 */ ret Twice(è); }",
    "}",
    "",
  ];

  it("serves hover, definition and semantic tokens on the right characters of a CRLF file", () => {
    const source = lines.join("\r\n");
    const { index, uri, state } = fixture(source, "crlf-emoji.vl");
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const call = at(source, "Twice(è)");
    const declaration = at(source, "Twice(I16");
    expect(definition(index, uri, call)).toEqual([expect.objectContaining({ range: expect.objectContaining({ start: declaration }) })]);
    const callHover = hover(index, uri, call);
    expect(callHover?.range?.start).toEqual(call);
    expect(source.slice(lspPositionToOffset(source, callHover!.range!.start), lspPositionToOffset(source, callHover!.range!.end))).toBe("Twice");

    const argument = at(source, "(è)", 1);
    expect(definition(index, uri, argument)).toEqual([expect.objectContaining({ range: expect.objectContaining({ start: at(source, "è = 1") }) })]);

    const tokens = decode(source, semanticTokens(state).data);
    for (const [needle, text] of [["Twice(è)", "Twice"], ["(è)", "è"], ["value)", "value"], ["main", "main"]] as const) {
      const position = at(source, needle, needle.startsWith("(") ? 1 : 0);
      expect(tokenAt(tokens, position), needle).toMatchObject({ text });
    }
    for (const token of tokens) {
      expect(token.text.length, JSON.stringify(token)).toBe(token.length);
      expect(token.text).toMatch(/^[\p{L}_][\p{L}\p{N}_]*$/u);
    }
  });

  it("emits the same token positions for LF and CRLF sources", () => {
    const lf = lines.join("\n");
    const crlf = lines.join("\r\n");
    const lfTokens = decode(lf, semanticTokens(fixture(lf, "lf.vl").state).data);
    const crlfTokens = decode(crlf, semanticTokens(fixture(crlf, "crlf.vl").state).data);
    expect(lfTokens.length).toBeGreaterThan(5);
    expect(crlfTokens).toEqual(lfTokens);
  });
});
