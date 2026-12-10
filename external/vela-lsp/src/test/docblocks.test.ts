import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { MarkupKind } from "vscode-languageserver/node";
import { completions, hover, signatureHelp } from "../lsp/features.js";
import { Lexer, normalizeDocumentationPayload } from "../vela/lexer.js";
import { TokenKind, type VelaSymbol } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

function parseSource(source: string, uri = "file:///docblocks.vl") {
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
}

function analyzeSource(source: string) {
  const uri = pathToFileURL(resolve("docblocks-fixture.vl")).toString();
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const state = index.updateOpenDocument(uri, source);
  return { index, state, uri };
}

function findSymbol(symbols: VelaSymbol[], name: string, kind: VelaSymbol["kind"], className?: string): VelaSymbol {
  const symbol = symbols.find((candidate) =>
    candidate.name === name
    && candidate.kind === kind
    && candidate.className === className);
  expect(symbol, `${className ? `${className}.` : ""}${name} (${kind})`).toBeDefined();
  return symbol!;
}

function positionAt(source: string, needle: string, offset = 0) {
  const start = source.indexOf(needle);
  expect(start, `source contains ${needle}`).toBeGreaterThanOrEqual(0);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

describe("Vela comment trivia", () => {
  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ] as const)("preserves line, block, and docs trivia with %s ranges", (_label, newline) => {
    const source = [
      "// line",
      "/* ordinary",
      "   block */",
      "/*@docs",
      "    ## Heading",
      "    - **item**",
      "*/",
      "module app {}",
    ].join(newline);
    const result = new Lexer(source, "file:///trivia.vl").tokenize();
    const comments = result.allTokens.filter((token) => token.kind === TokenKind.Comment);

    expect(result.diagnostics).toEqual([]);
    expect(comments).toHaveLength(3);
    expect(comments.map((token) => token.commentKind)).toEqual(["ordinary", "ordinary", "documentation"]);
    expect(comments[0]).toMatchObject({
      value: "// line",
      lexeme: "// line",
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 8 } },
    });
    expect(comments[1]).toMatchObject({
      value: `/* ordinary${newline}   block */`,
      lexeme: `/* ordinary${newline}   block */`,
      range: { start: { line: 2, column: 1 }, end: { line: 3, column: 12 } },
    });
    expect(comments[2]).toMatchObject({
      value: "## Heading\n- **item**",
      lexeme: `/*@docs${newline}    ## Heading${newline}    - **item**${newline}*/`,
      range: { start: { line: 4, column: 1 }, end: { line: 7, column: 3 } },
    });
    expect(comments[2]!.range.start.offset).toBe(source.indexOf("/*@docs"));
    expect(comments[2]!.range.end.offset).toBe(source.indexOf("*/", comments[2]!.range.start.offset) + 2);
    expect(result.tokens.find((token) => token.kind === TokenKind.KwModule)?.range.start).toMatchObject({ line: 8, column: 1 });
  });

  it("reports hash syntax and unterminated ordinary/docs blocks deterministically", () => {
    const hash = new Lexer("# not-a-comment\r\nmodule app {}", "file:///hash.vl").tokenize();
    expect(hash.diagnostics[0]).toMatchObject({
      code: "vela.lex.unexpectedCharacter",
      range: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 2, offset: 1 } },
    });
    expect(hash.allTokens.filter((token) => token.kind === TokenKind.Comment)).toEqual([]);

    for (const [source, commentKind, value] of [
      ["/* still open", "ordinary", "/* still open"],
      ["/*@docs\r\n    # Title\r\n    **bold**", "documentation", "# Title\n**bold**"],
    ] as const) {
      const result = new Lexer(source, "file:///unterminated.vl").tokenize();
      const comment = result.allTokens.find((token) => token.kind === TokenKind.Comment)!;
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({
        code: "vela.lex.unterminatedBlockComment",
        range: { start: { line: 1, column: 1, offset: 0 }, end: { offset: source.length } },
      });
      expect(comment).toMatchObject({ commentKind, value, lexeme: source });
      expect(comment.range.end.offset).toBe(source.length);
    }
  });

  it("normalizes borders and common indentation without stripping Markdown", () => {
    expect(normalizeDocumentationPayload("\r\n\t  # Heading\r\n\t  - **bold**\r\n\t    `code`\r\n\t  \r\n")).toBe(
      "# Heading\n- **bold**\n  `code`",
    );
    expect(normalizeDocumentationPayload("   **inline**   ")).toBe("**inline**");
    expect(normalizeDocumentationPayload("\n\t\r\n")).toBe("");
  });

  it("does not promote marker-like ordinary comments or strings to documentation", () => {
    const source = '"/*@docs inside a string */" /*@docstring ordinary */ /* @docs ordinary */';
    const result = new Lexer(source, "file:///marker-boundary.vl").tokenize();
    const comments = result.allTokens.filter((token) => token.kind === TokenKind.Comment);

    expect(comments).toHaveLength(2);
    expect(comments.map((token) => token.commentKind)).toEqual(["ordinary", "ordinary"]);
    expect(result.tokens[0]).toMatchObject({ kind: TokenKind.StringLiteral, value: "/*@docs inside a string */" });
  });
});

describe("source documentation association", () => {
  it("requires an exact docs marker boundary before attaching", () => {
    const source = `module app {
    /*@docsfoo This is an ordinary block. */
    I16 Prefixed() { ret 0; }

    /*@docs*/
    I16 ExplicitEmpty() { ret 0; }
}`;
    const lexed = new Lexer(source, "file:///marker-association.vl").tokenize();
    const comments = lexed.allTokens.filter((token) => token.kind === TokenKind.Comment);
    const parsed = parseVela(source, "file:///marker-association.vl", lexed.tokens, lexed.diagnostics, lexed.allTokens);
    const functions = parsed.program.modules[0]!.body.filter((node) => node.kind === "FunctionDecl");

    expect(parsed.diagnostics).toEqual([]);
    expect(comments.map((token) => [token.commentKind, token.value])).toEqual([
      ["ordinary", "/*@docsfoo This is an ordinary block. */"],
      ["documentation", ""],
    ]);
    expect(functions.find((fn) => fn.name === "Prefixed")?.documentation).toBeUndefined();
    expect(functions.find((fn) => fn.name === "ExplicitEmpty")?.documentation).toBe("");
  });

  it("attaches only the immediately following docs block across supported declarations", () => {
    const source = `/*@docs
    Application module.
*/
module app {
    /*@docs Alias docs. */
    alias Word <- I16;

    /*@docs Global docs. */
    Word counter = 0;

    /* ordinary block */
    I16 Ordinary() { ret 0; }

    /*@docs Must not jump. */
    // an intervening comment is not whitespace
    I16 Separated() { ret 0; }

    /*@docs Whitespace-only gaps attach. */


    I16 Spaced() { ret 0; }

    /*@docs Class docs. */
    class Box {
        /*@docs Field docs. */
        [[get]] I16 value;

        /*@docs Alloc docs. */
        OnAlloc(I16 initial) { value = initial; }

        /*@docs Free docs. */
        OnFree() { ret; }

        /*@docs Method docs. */
        I16 Read() { ret value; }
    }

    /*@docs Type docs. */
    type Shape {
        /*@docs Skeleton docs. */
        skeleton I16 Area(I16 scale);
    }
}`;
    const parsed = parseSource(source);
    const module = parsed.program.modules[0]!;
    const cls = module.body.find((node) => node.kind === "ClassDecl")!;
    const type = module.body.find((node) => node.kind === "TypeDecl")!;

    expect(parsed.diagnostics).toEqual([]);
    expect(module.documentation).toBe("Application module.");
    expect(module.body.find((node) => node.kind === "AliasDecl")?.documentation).toBe("Alias docs.");
    expect(module.body.find((node) => node.kind === "VarDecl")?.documentation).toBe("Global docs.");
    expect(module.body.find((node) => node.kind === "FunctionDecl" && node.name === "Ordinary")?.documentation).toBeUndefined();
    expect(module.body.find((node) => node.kind === "FunctionDecl" && node.name === "Separated")?.documentation).toBeUndefined();
    expect(module.body.find((node) => node.kind === "FunctionDecl" && node.name === "Spaced")?.documentation).toBe("Whitespace-only gaps attach.");
    expect(cls.documentation).toBe("Class docs.");
    expect(cls.kind === "ClassDecl" && cls.fields[0]?.documentation).toBe("Field docs.");
    expect(cls.kind === "ClassDecl" && cls.onAlloc?.documentation).toBe("Alloc docs.");
    expect(cls.kind === "ClassDecl" && cls.onFree?.documentation).toBe("Free docs.");
    expect(cls.kind === "ClassDecl" && cls.methods.find((method) => method.name === "Read")?.documentation).toBe("Method docs.");
    expect(type.documentation).toBe("Type docs.");
    expect(type.kind === "TypeDecl" && type.methods[0]?.documentation).toBe("Skeleton docs.");

    const { state } = analyzeSource(source);
    const symbols = state.analysis.symbols.filter((symbol) => symbol.uri === state.uri);
    expect(findSymbol(symbols, "app", "module").documentation).toBe("Application module.");
    expect(findSymbol(symbols, "Word", "alias").documentation).toBe("Alias docs.");
    expect(findSymbol(symbols, "counter", "global").documentation).toBe("Global docs.");
    expect(findSymbol(symbols, "Spaced", "function").documentation).toBe("Whitespace-only gaps attach.");
    expect(findSymbol(symbols, "Box", "class").documentation).toBe("Class docs.");
    expect(findSymbol(symbols, "value", "field", "Box").documentation).toBe("Field docs.");
    expect(findSymbol(symbols, "OnAlloc", "method", "Box").documentation).toBe("Alloc docs.");
    expect(findSymbol(symbols, "OnFree", "method", "Box").documentation).toBe("Free docs.");
    expect(findSymbol(symbols, "Read", "method", "Box").documentation).toBe("Method docs.");
    expect(findSymbol(symbols, "Shape", "type").documentation).toBe("Type docs.");
    expect(findSymbol(symbols, "Area", "method", "Shape").documentation).toBe("Skeleton docs.");
    expect(findSymbol(symbols, "Ordinary", "function").documentation).toBeUndefined();
    expect(findSymbol(symbols, "Separated", "function").documentation).toBeUndefined();
    expect(findSymbol(symbols, "GetValue", "method", "Box").documentation).toBe("Field docs.");
  });

  it.each(["conflicting", "missing"] as const)("uses only VelaDoc with %s external Markdown", (externalDocs) => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-source-docs-"));
    try {
      mkdirSync(join(tempRoot, "external", "vela-lsp"), { recursive: true });
      // Every module uses the prelude, and every class has Storeable as its root: the stdlib needs both (as for the compiler).
      mkdirSync(join(tempRoot, "stdlib", "core"), { recursive: true });
      for (const core of ["prelude.vl", "storeable.vl"]) {
        copyFileSync(resolve("..", "..", "stdlib", "core", core), join(tempRoot, "stdlib", "core", core));
      }
      if (externalDocs === "conflicting") {
        mkdirSync(join(tempRoot, "docs"));
        writeFileSync(join(tempRoot, "docs", "stdlib.md"), [
          "## 1. Documented",
          "U0 Documented();",
          "EXTERNAL: contradicts the source signature and source docs.",
          "",
          "## 2. Undocumented",
          "U0 Undocumented();",
          "EXTERNAL: must not supply missing documentation.",
          "",
          "## 3. Empty",
          "U0 Empty();",
          "EXTERNAL: must not replace explicitly empty VelaDoc.",
          "",
          "## 4. Box",
          "EXTERNAL: must not document a class or any of its members.",
          "",
          "## 5. math",
          "EXTERNAL: must not document a module or any of its declarations.",
        ].join("\n"));
      }
      const librarySource = [
        "module math {",
        "    /*@docs",
        "        # Source documentation",
        "        Source wins.",
        "    */",
        "    [[visible]] I16 Documented() { ret 1; }",
        "    [[visible]] I16 Undocumented() { ret 2; }",
        "    /*@docs   */",
        "    [[visible]] I16 Empty() { ret 3; }",
        "    [[visible]] I16 Missing() { ret 4; }",
        "    alias Word <- I16;",
        "    Word counter = 0;",
        "    /*@docs Source class docs. */",
        "    [[visible]] class Box {",
        "        /*@docs Source field docs. */",
        "        [[get, visible]] I16 value;",
        "        [[get, visible]] I16 raw;",
        "        OnAlloc() { value = 1; raw = 2; }",
        "        OnFree() { ret; }",
        "        I16 Read(I16 amount) { I16 local = amount; ret local; }",
        "    }",
        "    class Plain {}",
        "    type Shape { skeleton I16 Area(I16 scale); }",
        "}",
      ].join("\r\n");
      writeFileSync(join(tempRoot, "stdlib", "math.vl"), librarySource);

      const index = new WorkspaceIndex(join(tempRoot, "external", "vela-lsp"));
      index.configure([tempRoot], { requireMainDiagnostic: "off", stdlibPath: join(tempRoot, "stdlib") });
      expect(index.indexWorkspace().errors).toEqual([]);
      const libraryUri = pathToFileURL(join(tempRoot, "stdlib", "math.vl")).toString();
      const symbols = index.allSymbols().filter((symbol) => symbol.defaultLibrary && symbol.moduleName === "stdlib::math");

      expect(findSymbol(symbols, "Documented", "function").documentation).toBe("# Source documentation\nSource wins.");
      expect(findSymbol(symbols, "Empty", "function").documentation).toBe("");
      expect(findSymbol(symbols, "Box", "class").documentation).toBe("Source class docs.");
      expect(findSymbol(symbols, "value", "field", "Box").documentation).toBe("Source field docs.");
      expect(findSymbol(symbols, "GetValue", "method", "Box").documentation).toBe("Source field docs.");
      for (const [name, kind, className] of [
        ["math", "module"],
        ["Undocumented", "function"],
        ["Missing", "function"],
        ["Word", "alias"],
        ["counter", "global"],
        ["Plain", "class"],
        ["Shape", "type"],
        ["Area", "method", "Shape"],
        ["raw", "field", "Box"],
        ["GetRaw", "method", "Box"],
        ["OnAlloc", "method", "Box"],
        ["OnFree", "method", "Box"],
        ["Read", "method", "Box"],
      ] as const) {
        expect(findSymbol(symbols, name, kind, className).documentation, `${className ?? "math"}.${name}`).toBeUndefined();
      }
      const localSymbols = index.get(libraryUri)!.analysis.symbols
        .filter((symbol) => symbol.kind === "param" || symbol.kind === "local");
      expect(localSymbols.length).toBeGreaterThan(0);
      expect(localSymbols.every((symbol) => symbol.documentation === undefined)).toBe(true);

      const source = `module app {
    import stdlib::math::{Box, Documented, Undocumented, Empty, Missing};
    I16 main() {
        Box box = Init<Box>();
        Documented();
        Undocumented();
        Empty();
        Missing();
        box.GetValue();
        box.GetRaw();
        ret 0;
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      for (const [name, docs, receiver] of [
        ["Documented", "# Source documentation\nSource wins.", ""],
        ["Undocumented", undefined, ""],
        ["Empty", "", ""],
        ["Missing", undefined, ""],
        ["GetValue", "Source field docs.", "box."],
        ["GetRaw", undefined, "box."],
      ] as const) {
        const call = `${receiver}${name}(`;
        const signature = `I16 ${name}()`;
        expect(hover(index, uri, positionAt(source, call, receiver.length))?.contents).toEqual({
          kind: MarkupKind.Markdown,
          value: `\`\`\`vela\n${signature}\n\`\`\`${docs ? `\n\n${docs}` : ""}`,
        });
        const completion = completions(index, uri, positionAt(source, call, receiver.length))
          .find((item) => item.label === name);
        expect(completion, `${name} completion remains available`).toBeDefined();
        expect(completion?.detail).toBe(signature);
        expect(completion?.documentation).toEqual(docs === undefined ? undefined : { kind: MarkupKind.Markdown, value: docs });
        const signatureInfo = signatureHelp(index, uri, positionAt(source, call, call.length))?.signatures[0];
        expect(signatureInfo?.label).toBe(`I16 ${receiver ? "Box." : ""}${name}()`);
        expect(signatureInfo?.documentation).toEqual(docs === undefined ? undefined : { kind: MarkupKind.Markdown, value: docs });
      }
      const constructorInfo = signatureHelp(index, uri, positionAt(source, "Init<Box>(", "Init<Box>(".length))?.signatures[0];
      expect(constructorInfo?.label).toBe("Box Init<Box>()");
      expect(constructorInfo?.documentation).toBeUndefined();

      index.updateOpenDocument(libraryUri, librarySource.replace("/*@docs Source field docs. */", "// Ordinary field comment."), 2);
      const refreshedGetter = findSymbol(index.get(uri)!.analysis.symbols, "GetValue", "method", "Box");
      expect(refreshedGetter.documentation).toBeUndefined();
      expect(index.symbolById(refreshedGetter.id)?.documentation).toBeUndefined();
      expect(hover(index, uri, positionAt(source, "box.GetValue", "box.".length))?.contents).toEqual({
        kind: MarkupKind.Markdown,
        value: "```vela\nI16 GetValue()\n```",
      });
      const refreshedCompletion = completions(index, uri, positionAt(source, "box.GetValue", "box.".length))
        .find((item) => item.label === "GetValue");
      expect(refreshedCompletion?.detail).toBe("I16 GetValue()");
      expect(refreshedCompletion?.documentation).toBeUndefined();
      const refreshedSignature = signatureHelp(index, uri, positionAt(source, "box.GetValue(", "box.GetValue(".length))?.signatures[0];
      expect(refreshedSignature?.label).toBe("I16 Box.GetValue()");
      expect(refreshedSignature?.documentation).toBeUndefined();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("propagates source docs through imports and reanalysis", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-imported-docs-"));
    try {
      mkdirSync(join(tempRoot, "lib"), { recursive: true });
      const libraryPath = join(tempRoot, "lib", "math.vl");
      const appPath = join(tempRoot, "app.vl");
      const libraryUri = pathToFileURL(libraryPath).toString();
      const appUri = pathToFileURL(appPath).toString();
      const librarySource = (documentation?: string) => `module math {
    ${documentation === undefined ? "// No VelaDoc remains." : `/*@docs ${documentation} */`}
    [[visible]] I16 Add(I16 left, I16 right) { ret left + right; }
}`;
      writeFileSync(libraryPath, librarySource("Imported v1."));
      writeFileSync(appPath, "module app { import lib::math::{Add}; I16 main() { ret Add(1, 2); } }");

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      expect(index.indexWorkspace().errors).toEqual([]);
      const first = findSymbol(index.get(appUri)!.analysis.visibleSymbols, "Add", "function");
      expect(first.uri).toBe(libraryUri);
      expect(first.documentation).toBe("Imported v1.");
      expect(index.symbolById(first.id)?.documentation).toBe("Imported v1.");

      index.updateOpenDocument(libraryUri, librarySource("Imported v2."), 2);
      const updated = findSymbol(index.get(appUri)!.analysis.visibleSymbols, "Add", "function");
      expect(updated.documentation).toBe("Imported v2.");
      expect(index.symbolById(updated.id)?.documentation).toBe("Imported v2.");

      index.updateOpenDocument(libraryUri, librarySource(), 3);
      const undocumented = findSymbol(index.get(appUri)!.analysis.visibleSymbols, "Add", "function");
      expect(undocumented.documentation).toBeUndefined();
      expect(index.symbolById(undocumented.id)?.documentation).toBeUndefined();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
