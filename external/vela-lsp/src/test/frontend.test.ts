import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DocumentHighlightKind, InsertTextFormat, SymbolKind } from "vscode-languageserver/node";
import { Lexer } from "../vela/lexer.js";
import { TokenKind, lspPositionToOffset, offsetToVelaPosition, typeToString, type CallExprNode, type ExprStmtNode, type IfStmtNode, type StmtNode, type VelaSymbol } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { codeActions, completions, declaration, definition, documentLinks, documentSymbols, fileDeleteImportEdit, fileRenameImportEdit, foldingRanges, formatting, highlights, hover, implementation, inlayHints, incomingCalls, moniker, outgoingCalls, prepareCallHierarchy, prepareRename, prepareTypeHierarchy, references, rename, resolvableWorkspaceSymbols, resolveDocumentLink, resolveWorkspaceSymbol, selectionRanges, semanticTokenModifiers, semanticTokens, semanticTokenTypes, signatureHelp, subtypes, supertypes, typeDefinition, workspaceSymbols, workspaceSymbolsCooperative } from "../lsp/features.js";
import { runCompiler } from "../compilerRunner.js";

function parseText(source: string, uri = "file:///test.vl") {
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
}

function documentationText(documentation: unknown): string {
  if (typeof documentation === "string") {
    return documentation;
  }
  if (documentation && typeof documentation === "object" && "value" in documentation) {
    const value = (documentation as { value?: unknown }).value;
    return typeof value === "string" ? value : "";
  }
  return "";
}

function fixtureIndex(source: string) {
  const uri = pathToFileURL(resolve("fixture.vl")).toString();
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  index.updateOpenDocument(uri, source);
  return { index, uri, state: index.get(uri)! };
}

function workspaceFixtureIndex(source: string) {
  const uri = pathToFileURL(resolve("workspace-fixture.vl")).toString();
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  index.indexWorkspace();
  index.updateOpenDocument(uri, source);
  return { index, uri, state: index.get(uri)! };
}

function positionAt(source: string, needle: string, offset = 0) {
  const absolute = source.indexOf(needle) + offset;
  if (absolute < offset) {
    throw new Error(`needle not found: ${needle}`);
  }
  const lines = source.slice(0, absolute).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function applyEdit(text: string, edit: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }) {
  const start = lspPositionToOffset(text, edit.range.start);
  const end = lspPositionToOffset(text, edit.range.end);
  return `${text.slice(0, start)}${edit.newText}${text.slice(end)}`;
}

function rangeText(text: string, range: { start: { line: number; character: number }; end: { line: number; character: number } }) {
  return text.slice(lspPositionToOffset(text, range.start), lspPositionToOffset(text, range.end));
}

function applyEdits(text: string, edits: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }[]) {
  return [...edits]
    .sort((left, right) => lspPositionToOffset(text, right.range.start) - lspPositionToOffset(text, left.range.start))
    .reduce((current, edit) => applyEdit(current, edit), text);
}

function formatSource(source: string, uri = pathToFileURL(resolve("format-fixture.vl")).toString()) {
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const state = index.updateOpenDocument(uri, source);
  const [edit] = formatting(state);
  return edit ? applyEdit(source, edit) : source;
}

function velaCodeBlocksFromMarkdown(path: string) {
  const text = readFileSync(path, "utf8");
  return [...text.matchAll(/```vl\r?\n([\s\S]*?)```/gu)]
    .map((match, index) => ({
      label: `${path.replaceAll("\\", "/")}#vl-block-${index + 1}`,
      source: match[1]!.replace(/\r\n/gu, "\n"),
    }))
    .filter((block) => block.source.trim().length > 0);
}

function selectionRangeChain(range: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; parent?: any } | undefined) {
  const chain = [];
  for (let current = range; current; current = current.parent) {
    chain.push(current.range);
  }
  return chain;
}

function decodedSemanticTokens(source: string, data: number[]) {
  const lines = source.split("\n");
  let line = 0;
  let character = 0;
  const tokens: { line: number; character: number; text: string; tokenType: string; tokenModifiers: string[] }[] = [];
  for (let i = 0; i < data.length; i += 5) {
    line += data[i]!;
    character = data[i] === 0 ? character + data[i + 1]! : data[i + 1]!;
    const length = data[i + 2]!;
    const modifierMask = data[i + 4]!;
    tokens.push({
      line,
      character,
      text: lines[line]!.slice(character, character + length),
      tokenType: semanticTokenTypes[data[i + 3]!]!,
      tokenModifiers: semanticTokenModifiers.filter((_, index) => (modifierMask & (1 << index)) !== 0),
    });
  }
  return tokens;
}

const classFixture = `module app {
    class Box {
        I16 value;
        OnAlloc(I16 initial, I16 step) {
            value = initial + step;
        }
        OnFree {}
        I16 Inc(I16 amount) {
            ret value + amount;
        }
    }

    I16 main() {
        Box b = Init<Box>(initial: 1, step: 2);
        Print(b.Inc(1));
        Ptr<Box> heap = Init<Ptr<Box>>(initial: 3, step: 4);
        Free(heap);
        ret 0;
    }
}`;

describe("Vela lexer", () => {
  it("tokenizes keywords, builtins, tags, literals, comments, and operators", () => {
    const result = new Lexer("module m { [[get, set]] I16 x = 0x10; // c\nPrint(x); }", "file:///test.vl").tokenize();
    expect(result.tokens.map((token) => token.kind)).toContain(TokenKind.KwModule);
    expect(result.tokens.map((token) => token.kind)).toContain(TokenKind.TagOpen);
    expect(result.tokens.find((token) => token.lexeme === "Print")?.kind).toBe(TokenKind.Identifier);
    expect(result.tokens.map((token) => token.kind)).toContain(TokenKind.IntLiteral);
    expect(result.allTokens.map((token) => token.kind)).toContain(TokenKind.Comment);
  });

  it("keeps UTF-16 token ranges inside CRLF and CR line boundaries", () => {
    for (const newline of ["\r\n", "\r"] as const) {
      const source = `// 😀${newline}module app {}`;
      const result = new Lexer(source, "file:///windows-lines.vl").tokenize();
      const comment = result.allTokens.find((token) => token.kind === TokenKind.Comment)!;
      const moduleToken = result.tokens.find((token) => token.kind === TokenKind.KwModule)!;

      expect(comment.lexeme).toBe("// 😀");
      expect(comment.range.end).toMatchObject({ line: 1, column: 6 });
      expect(moduleToken.range.start).toMatchObject({ line: 2, column: 1 });
      expect(lspPositionToOffset(source, { line: 1, character: 0 })).toBe(source.indexOf("module"));
      expect(offsetToVelaPosition(source, source.indexOf("module"))).toMatchObject({ line: 2, column: 1 });
    }
  });

  it("does not let semantic comment tokens consume CRLF characters", () => {
    const source = "// 😀\r\nmodule app {}";
    const { state } = fixtureIndex(source);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);

    expect(tokens.some((token) => token.line === 0)).toBe(false);
    expect(tokens.find((token) => token.text === "app")).toMatchObject({ line: 1, character: 7, tokenType: "namespace" });
  });

  it("tokenizes the full prompt keyword, builtin, operator, and punctuation inventory", () => {
    const source = [
      "alias class else for if import module OnAlloc OnFree ret skeleton type while ASM primitive",
      "U0 Ptr Init Print true false null ident_123",
      "+ - * / % == != < > <= >= && || ! & = ++ -- += -= *= /= <-",
      "( ) { } [ ] ; , : . :: [[ ]] ...",
      "// slash comment",
    ].join("\n");
    const result = new Lexer(source, "file:///tokens.vl").tokenize();
    expect(result.diagnostics).toEqual([]);
    expect(result.tokens.map((token) => token.kind)).toEqual([
      TokenKind.KwAlias,
      TokenKind.KwClass,
      TokenKind.KwElse,
      TokenKind.KwFor,
      TokenKind.KwIf,
      TokenKind.KwImport,
      TokenKind.KwModule,
      TokenKind.KwOnAlloc,
      TokenKind.KwOnFree,
      TokenKind.KwRet,
      TokenKind.KwSkeleton,
      TokenKind.KwType,
      TokenKind.KwWhile,
      TokenKind.KwAsm,
      TokenKind.KwPrimitive,
      // Prelude names are ordinary identifiers.
      TokenKind.Identifier,
      TokenKind.Identifier,
      TokenKind.Identifier,
      TokenKind.Identifier,
      TokenKind.TrueLiteral,
      TokenKind.FalseLiteral,
      TokenKind.NullLiteral,
      TokenKind.Identifier,
      TokenKind.Plus,
      TokenKind.Minus,
      TokenKind.Star,
      TokenKind.Slash,
      TokenKind.Percent,
      TokenKind.Eq,
      TokenKind.Neq,
      TokenKind.Lt,
      TokenKind.Gt,
      TokenKind.Lte,
      TokenKind.Gte,
      TokenKind.And,
      TokenKind.Or,
      TokenKind.Not,
      TokenKind.Ampersand,
      TokenKind.Assign,
      TokenKind.PlusPlus,
      TokenKind.MinusMinus,
      TokenKind.PlusEq,
      TokenKind.MinusEq,
      TokenKind.StarEq,
      TokenKind.SlashEq,
      TokenKind.Arrow,
      TokenKind.LParen,
      TokenKind.RParen,
      TokenKind.LBrace,
      TokenKind.RBrace,
      TokenKind.LBracket,
      TokenKind.RBracket,
      TokenKind.Semicolon,
      TokenKind.Comma,
      TokenKind.Colon,
      TokenKind.Dot,
      TokenKind.DoubleColon,
      TokenKind.TagOpen,
      TokenKind.TagClose,
      TokenKind.Ellipsis,
      TokenKind.Eof,
    ]);
    expect(result.allTokens.filter((token) => token.kind === TokenKind.Comment).map((token) => token.lexeme)).toEqual([
      "// slash comment",
    ]);
  });

  it("tokenizes decimal, hex, binary, and compiler-valid float literal forms", () => {
    const result = new Lexer("0 65_535 0xCA_FE 0x_CA 0x_C_A 0b1010_0101 0b_1010 0b_1_0 1.0 1_2.3_4 1e-2 6.5E+1 1. 1.e2 1_000. 1e2_3 1_2e3_4", "file:///numbers.vl").tokenize();
    expect(result.diagnostics).toEqual([]);
    expect(result.tokens.map((token) => [token.kind, token.lexeme])).toEqual([
      [TokenKind.IntLiteral, "0"],
      [TokenKind.IntLiteral, "65_535"],
      [TokenKind.IntLiteral, "0xCA_FE"],
      [TokenKind.IntLiteral, "0x_CA"],
      [TokenKind.IntLiteral, "0x_C_A"],
      [TokenKind.IntLiteral, "0b1010_0101"],
      [TokenKind.IntLiteral, "0b_1010"],
      [TokenKind.IntLiteral, "0b_1_0"],
      [TokenKind.FloatLiteral, "1.0"],
      [TokenKind.FloatLiteral, "1_2.3_4"],
      [TokenKind.FloatLiteral, "1e-2"],
      [TokenKind.FloatLiteral, "6.5E+1"],
      [TokenKind.FloatLiteral, "1."],
      [TokenKind.FloatLiteral, "1.e2"],
      [TokenKind.FloatLiteral, "1_000."],
      [TokenKind.FloatLiteral, "1e2_3"],
      [TokenKind.FloatLiteral, "1_2e3_4"],
      [TokenKind.Eof, ""],
    ]);
  });

  it("reports invalid numeric literals without aborting tokenization", () => {
    const result = new Lexer("module m { I16 x = 0x; I16 y = 1; }", "file:///test.vl").tokenize();
    expect(result.diagnostics.some((diagnostic) => diagnostic.code === "vela.lex.invalidNumber")).toBe(true);
    expect(result.tokens.at(-1)?.kind).toBe(TokenKind.Eof);
  });

  it("reports the prompt-listed recoverable lexical diagnostics", () => {
    const cases = [
      { source: "@", code: "vela.lex.unexpectedCharacter" },
      { source: "\"unterminated", code: "vela.lex.unterminatedString" },
      { source: "'x", code: "vela.lex.unterminatedChar" },
      { source: "''", code: "vela.lex.emptyChar" },
      { source: "1__2", code: "vela.lex.invalidNumber" },
      { source: "0x__CA", code: "vela.lex.invalidNumber" },
      { source: "0xCA_", code: "vela.lex.invalidNumber" },
      { source: "0b__1010", code: "vela.lex.invalidNumber" },
      { source: "0b1010_", code: "vela.lex.invalidNumber" },
      { source: "1._2", code: "vela.lex.invalidNumber" },
      { source: "1e_2", code: "vela.lex.invalidNumber" },
      { source: "\"unterminated\nnext\"", code: "vela.lex.unterminatedString" },
    ];
    for (const { source, code } of cases) {
      const result = new Lexer(source, `file:///${code}.vl`).tokenize();
      expect(result.diagnostics.map((diagnostic) => diagnostic.code), source).toContain(code);
      expect(result.tokens.at(-1)?.kind, source).toBe(TokenKind.Eof);
    }
  });

  it("covers slash comments, escapes, and empty chars", () => {
    const result = new Lexer("module m { // slash\nU8 c = '\\n'; Ptr<U8> s = \"a\\t\\\\\\\"\\0\"; U8 empty = ''; U8 wide = 'Ā'; }", "file:///test.vl").tokenize();
    const comments = result.allTokens.filter((token) => token.kind === TokenKind.Comment);
    expect(comments.map((token) => token.lexeme)).toContain("// slash");
    expect(result.tokens.find((token) => token.kind === TokenKind.CharLiteral && token.lexeme === "'\\n'")?.value).toBe("\n");
    expect(result.tokens.find((token) => token.kind === TokenKind.StringLiteral)?.value).toBe("a\t\\\"\0");
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.lex.emptyChar");
    expect(result.tokens.at(-1)?.kind).toBe(TokenKind.Eof);
  });

  it("matches Python Unicode identifier categories while keeping UTF-16 ranges", () => {
    const source = "café αβ 变量 𐐀name";
    const result = new Lexer(source, "file:///unicode-identifiers.vl").tokenize();
    const identifiers = result.tokens.filter((token) => token.kind === TokenKind.Identifier);

    expect(result.diagnostics).toEqual([]);
    expect(identifiers.map((token) => token.value)).toEqual(["café", "αβ", "变量", "𐐀name"]);
    const astral = identifiers.at(-1)!;
    expect(astral.range.end.offset - astral.range.start.offset).toBe("𐐀name".length);
    expect(astral.range.end.column - astral.range.start.column).toBe("𐐀name".length);

    const combining = new Lexer("e\u0301", "file:///combining-mark.vl").tokenize();
    expect(combining.tokens.find((token) => token.kind === TokenKind.Identifier)?.value).toBe("e");
    expect(combining.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.lex.unexpectedCharacter"]);

    const velaSource = "module δοκιμή { I16 变量 = 1; I16 𐐀value() { ret 变量; } }";
    const { state } = fixtureIndex(velaSource);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    expect(state.analysis.symbols.map((symbol) => symbol.name)).toEqual(expect.arrayContaining(["δοκιμή", "变量", "𐐀value"]));
  });

  it("scans an astral char as one code point and reports one semantic range error", () => {
    const lexed = new Lexer("'😀'", "file:///astral-char.vl").tokenize();
    const literal = lexed.tokens.find((token) => token.kind === TokenKind.CharLiteral)!;
    expect(lexed.diagnostics).toEqual([]);
    expect(literal).toMatchObject({ value: "😀", lexeme: "'😀'" });
    expect(literal.range).toMatchObject({
      start: { line: 1, column: 1, offset: 0 },
      end: { line: 1, column: 5, offset: 4 },
    });

    const { state } = fixtureIndex("module app { U8 value = '😀'; }");
    const errors = state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1);
    expect(errors.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.charOutOfRange"]);
  });
});

describe("Vela parser", () => {
  it("parses imports, classes, tags, methods, and builtin expressions", () => {
    const parsed = parseText(`
      module app {
        import stdlib::types::{int};
        class Box {
          [[get, set]] I16 value;
          OnAlloc(I16 v) { value = v; }
          I16 Inc() { value++; ret value; }
        }
        I16 main() {
          Box b = Init<Box>(v: 1);
          ret b.Inc();
        }
      }
    `);
    const module = parsed.program.modules[0]!;
    expect(module.imports[0]?.items[0]?.path).toEqual(["stdlib", "types", "int"]);
    expect(module.body.some((node) => node.kind === "ClassDecl")).toBe(true);
    expect(parsed.diagnostics).toEqual([]);
  });

  it("parses the prompt-listed declaration, statement, expression, and ASM forms", () => {
    const source = `module app {
    import stdlib::{math};
    import stdlib::types::{*};

    alias Word <- Ptr<Ptr<I16>>;
    I16 global = 1;

    type Drawable {
        skeleton U0 Draw(I16 color);
    }

    class Actor : Drawable {
        [[get, set, visible]] I16 value;

        OnAlloc(I16 initial) {
            value = initial;
        }

        OnFree() {
            Free(null);
        }

        U0 Draw(I16 color) {
            ret;
        }
    }

    class Plain {
        OnFree {
            ret;
        }
    }

    I16 helper(I16 a, I16 b) {
        ret a + b;
    }

    I16 main() {
        I16 total = 0;
        Ptr<I16> ptr = &global;
        Actor a = Init<Actor>(initial: 1);
        Actor b = Init<Actor>(initial: helper(1, 2));
        total = -total + *ptr;
        total += a.value;
        total -= b.value;
        total *= 2;
        total /= 1;
        if (!(total == 0) && true || false) {
            total++;
        } else if (total < 10) {
            total--;
        } else {
            total = Cast<I16>(SizeOf<Ptr<I16>>());
        }
        while (total <= 20) {
            total = total + 1;
        }
        for (I16 i = 0; i < 3; i++) {
            ptr[i] = total % 2;
        }
        Print(total);
        ASM(
            [[in]] R0 = total;
            [[out]] R1 = total;
        ) {
            MOV R1, R0
        }
        {a, b}.Draw(total);
        Free(Init<Ptr<Actor>>(initial: 2));
        ret Malloc(2)[0];
    }
}`;
    const parsed = parseText(source);
    expect(parsed.diagnostics).toEqual([]);
    const [module] = parsed.program.modules;
    expect(module?.imports).toHaveLength(2);
    expect(module?.imports[1]?.items[0]?.glob).toBe(true);

    // `Ptr<T>` is a generic type of the prelude: a named type with a type argument.
    const alias = module?.body.find((node) => node.kind === "AliasDecl") as any;
    expect(alias?.targetType).toMatchObject({ kind: "NamedType", name: "Ptr", args: [{ kind: "NamedType", name: "Ptr", args: [{ kind: "NamedType", name: "I16" }] }] });

    const drawable = module?.body.find((node) => node.kind === "TypeDecl" && node.name === "Drawable") as any;
    expect(drawable?.methods[0]).toMatchObject({ kind: "FunctionDecl", name: "Draw", isSkeleton: true });

    const actor = module?.body.find((node) => node.kind === "ClassDecl" && node.name === "Actor") as any;
    // The parent is a written type, as any other type position.
    expect(actor?.parent).toMatchObject({ kind: "NamedType", name: "Drawable" });
    expect(actor?.fields[0]?.tags).toEqual(["get", "set", "visible"]);
    expect(actor?.onAlloc?.params.map((param: any) => param.name)).toEqual(["initial"]);
    expect(actor?.onFree?.name).toBe("OnFree");
    expect(actor?.methods.map((method: any) => method.name)).toContain("Draw");

    const plain = module?.body.find((node) => node.kind === "ClassDecl" && node.name === "Plain") as any;
    expect(plain?.onFree?.body[0]?.kind).toBe("ReturnStmt");

    const main = module?.body.find((node) => node.kind === "FunctionDecl" && node.name === "main") as any;
    const statements = main?.body ?? [];
    expect(statements.map((stmt: any) => stmt.kind)).toEqual(expect.arrayContaining([
      "VarDecl",
      "Assignment",
      "IfStmt",
      "WhileStmt",
      "ForStmt",
      "AsmBlock",
      "ExprStmt",
      "ReturnStmt",
    ]));
    // Print and Free are prelude functions: their statements are calls (one call form).
    const calls = (statements as StmtNode[])
      .filter((stmt): stmt is ExprStmtNode => stmt.kind === "ExprStmt")
      .map((stmt) => stmt.expr)
      .filter((expr): expr is CallExprNode => expr.kind === "CallExpr");
    expect(calls.map((call) => call.callee.name)).toEqual(["Print", "Free"]);
    expect(calls[1]?.args[0]?.value).toMatchObject({ kind: "CallExpr", callee: { name: "Init" }, typeArgs: [{ kind: "NamedType", name: "Ptr", args: [{ name: "Actor" }] }], args: [{ name: "initial" }] });
    const assignments = statements.filter((stmt: any) => stmt.kind === "Assignment");
    expect(assignments.map((stmt: any) => stmt.op)).toEqual(["=", "+=", "-=", "*=", "/="]);

    const ptrDecl = statements.find((stmt: any) => stmt.kind === "VarDecl" && stmt.name === "ptr");
    expect(ptrDecl?.initializer?.kind).toBe("AddressOfExpr");
    const actorInit = statements.find((stmt: any) => stmt.kind === "VarDecl" && stmt.name === "a");
    expect(actorInit?.initializer).toMatchObject({ kind: "CallExpr", callee: { name: "Init" }, typeArgs: [{ kind: "NamedType", name: "Actor" }], args: [{ name: "initial", value: { kind: "IntLiteral" } }] });
    const ifCondition = (statements as StmtNode[]).find((stmt): stmt is IfStmtNode => stmt.kind === "IfStmt")?.condition;
    expect(ifCondition).toMatchObject({ right: { kind: "BoolLiteral", value: false } });

    expect(assignments[0]?.value.kind).toBe("BinaryExpr");
    const ifStmt = statements.find((stmt: any) => stmt.kind === "IfStmt");
    expect(ifStmt?.elseBody[0]?.kind).toBe("IfStmt");
    const forStmt = statements.find((stmt: any) => stmt.kind === "ForStmt");
    expect(forStmt?.init?.kind).toBe("VarDecl");
    expect(forStmt?.update?.kind).toBe("ExprStmt");
    expect(forStmt?.body[0]).toMatchObject({ kind: "Assignment", target: { kind: "IndexExpr" } });
    const elseCast = ifStmt?.elseBody[0]?.elseBody[0]?.value;
    expect(elseCast).toMatchObject({ kind: "CallExpr", callee: { name: "Cast" }, args: [{ value: { kind: "CallExpr", callee: { name: "SizeOf" }, typeArgs: [{ name: "Ptr" }], args: [] } }] });
    const asm = statements.find((stmt: any) => stmt.kind === "AsmBlock");
    expect(asm?.bindings.map((binding: any) => [binding.direction, binding.register, binding.variable])).toEqual([
      ["in", "R0", "total"],
      ["out", "R1", "total"],
    ]);
    expect(asm?.body.join("\n")).toContain("MOV R1 , R0");
    const multiDispatch = statements.find((stmt: any) => stmt.kind === "ExprStmt" && stmt.expr.kind === "MultiDispatchExpr");
    expect(multiDispatch?.expr).toMatchObject({ kind: "MultiDispatchExpr", method: "Draw" });
    const ret = statements.at(-1);
    expect(ret?.kind).toBe("ReturnStmt");
    expect(ret?.value?.kind).toBe("IndexExpr");
  });

  it("rejects standalone nested blocks without breaking multi-dispatch statements", () => {
    const nested = parseText("module app { I16 main() { { I16 x = 1; } ret 0; } }");
    expect(nested.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedBlockStatement"]);

    const multiDispatch = parseText(`
      module app {
        class A { OnAlloc() {} U0 Draw() { ret; } }
        class B { OnAlloc() {} U0 Draw() { ret; } }
        I16 main() {
          A a = Init<A>();
          B b = Init<B>();
          {a, b}.Draw();
          Free(a);
          Free(b);
          ret 0;
        }
      }
    `);
    expect(multiDispatch.diagnostics).toEqual([]);
  });

  it("rejects trailing commas in call argument lists without rejecting multi-dispatch target commas", () => {
    const call = parseText("module app { I16 f(I16 x) { ret x; } I16 main() { ret f(1,); } }");
    expect(call.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedTrailingComma"]);

    const method = parseText("module app { class Box { OnAlloc() {} I16 Read(I16 x) { ret x; } } I16 main() { Box box = Init<Box>(); I16 result = box.Read(1,); Free(box); ret result; } }");
    expect(method.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedTrailingComma"]);

    const multiDispatchArg = parseText("module app { class A { OnAlloc() {} U0 Draw(I16 x) { ret; } } class B { OnAlloc() {} U0 Draw(I16 x) { ret; } } I16 main() { A a = Init<A>(); B b = Init<B>(); {a, b}.Draw(1,); Free(a); Free(b); ret 0; } }");
    expect(multiDispatchArg.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedTrailingComma"]);

    const multiDispatchTarget = parseText("module app { class A { OnAlloc() {} U0 Draw() { ret; } } class B { OnAlloc() {} U0 Draw() { ret; } } I16 main() { A a = Init<A>(); B b = Init<B>(); {a, b,}.Draw(); Free(a); Free(b); ret 0; } }");
    expect(multiDispatchTarget.diagnostics).toEqual([]);
  });

  it("rejects trailing commas in parameter lists", () => {
    const fn = parseText("module app { I16 f(I16 x,) { ret x; } I16 main() { ret 0; } }");
    expect(fn.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedTrailingComma"]);

    const onAlloc = parseText("module app { class Box { I16 value; OnAlloc(I16 value,) { self.value = value; } } I16 main() { ret 0; } }");
    expect(onAlloc.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedTrailingComma"]);

    const skeleton = parseText("module app { type Shape { skeleton I16 Area(I16 scale,); } }");
    expect(skeleton.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedTrailingComma"]);
  });

  it("diagnoses invalid lifecycle declarations without cascading", () => {
    const onAlloc = parseText("module app { class Box { OnAlloc { ret; } } I16 main() { ret 0; } }");
    expect(onAlloc.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.expectedOnAllocParameters"]);
    const alloc = onAlloc.program.modules[0]?.body.find((node: any) => node.kind === "ClassDecl") as any;
    expect(alloc?.onAlloc?.body[0]?.kind).toBe("ReturnStmt");

    const onFree = parseText("module app { class Box { OnFree(I16 value) { ret; } } I16 main() { ret 0; } }");
    expect(onFree.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.unexpectedOnFreeParameters"]);
    const free = onFree.program.modules[0]?.body.find((node: any) => node.kind === "ClassDecl") as any;
    expect(free?.onFree?.body[0]?.kind).toBe("ReturnStmt");
  });

  it("diagnoses invalid type skeleton declarations without cascading", () => {
    const missingKeyword = parseText("module app { type Shape { I16 Area(); } }");
    expect(missingKeyword.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.expectedSkeleton"]);

    const methodBody = parseText("module app { type Shape { skeleton I16 Area() { ret 1; } } }");
    expect(methodBody.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.expectedSkeletonTerminator"]);

    const { index, state } = fixtureIndex("module app { type Shape { skeleton I16 Area() { ret 1; } } I16 main() { ret 0; } }");
    const diagnostics = index.lspDiagnostics(state.uri);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.parse.expectedSkeletonTerminator");
    expect(diagnostics.filter((diagnostic) => diagnostic.code === "vela.parse.expectedToken")).toEqual([]);
  });

  it("diagnoses ASM bindings without direction tags without cascading", () => {
    const source = "module app { I16 main() { I16 x = 1; ASM(R0 = x;) { MOV R0, R0 } ret x; } }";
    const parsed = parseText(source);
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.expectedAsmBindingTag"]);

    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.parse.expectedAsmBindingTag");
    expect(diagnostics.filter((diagnostic) => diagnostic.code === "vela.parse.expectedToken")).toEqual([]);
  });

  it("recovers enough structure from partial files", () => {
    const parsed = parseText("module app { I16 main() { I16 x = ; ret x; }");
    expect(parsed.program.modules[0]?.body.length).toBeGreaterThan(0);
    expect(parsed.diagnostics.length).toBeGreaterThan(0);
  });

  it("recovers from assignment-style for updates without cascading diagnostics", () => {
    const source = "module app { I16 main() { I16 total = 0; for (I16 i = 0; i < 3; i = i + 1) { total += i; } ret total; } }";
    const parsed = parseText(source);
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.parse.forUpdateAssignment"]);

    const { index, state } = workspaceFixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    expect(diagnostics.filter((diagnostic) => diagnostic.code === "vela.parse.forUpdateAssignment")).toHaveLength(1);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.parse.expectedToken")).toBe(false);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.missingReturn")).toBe(false);
  });

  it("diagnoses for loops with missing required parts", () => {
    const cases = [
      ["initializer", "module app { I16 main() { I16 i = 0; for (; i < 3; i++) { ret 0; } ret 0; } }"],
      ["condition", "module app { I16 main() { for (I16 i = 0; ; i++) { ret 0; } ret 0; } }"],
      ["update", "module app { I16 main() { for (I16 i = 0; i < 3; ) { ret 0; } ret 0; } }"],
    ] as const;

    for (const [part, source] of cases) {
      const parsed = parseText(source);
      expect(parsed.diagnostics.map((diagnostic) => diagnostic.code), part).toContain("vela.parse.expectedForPart");
      expect(parsed.diagnostics.map((diagnostic) => diagnostic.message), part).toContain(`expected ${part} in for loop`);

      const { index, state } = fixtureIndex(source);
      const diagnostics = index.lspDiagnostics(state.uri);
      expect(diagnostics.map((diagnostic) => diagnostic.code), part).toContain("vela.parse.expectedForPart");
      expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.missingReturn"), part).toBe(false);
    }
  });

  it("rejects the null literal as a module name and as a path segment", () => {
    for (const source of ["module null {}", "module app { import stdlib::types::{null}; }", "module app { I16 main() { ret stdlib::types::null::x; } }"]) {
      expect(parseText(source).diagnostics.some((diagnostic) => diagnostic.severity === 1), source).toBe(true);
    }
  });

  it.each(["true", "false"])("rejects the %s literal as a module name, as the compiler does", (name) => {
    // `true` and `false` are B8 literals, never names (PROMPT 3.6).
    const parsed = parseText(`module ${name} {}`);
    expect(parsed.diagnostics.map((diagnostic) => [diagnostic.message, diagnostic.range.start.line, diagnostic.range.start.column])).toEqual([["expected module name", 1, 8]]);
  });

  it("keeps missing-token diagnostics clamped to a zero-width EOF range", () => {
    const source = "module app {";
    const parsed = parseText(source);
    const missingBrace = parsed.diagnostics.find((diagnostic) => diagnostic.message.includes("expected '}'"));
    expect(missingBrace).toBeDefined();
    expect(missingBrace?.range.start.offset).toBe(source.length);
    expect(missingBrace?.range.end.offset).toBe(source.length);
    expect(missingBrace?.range.end.column).toBeLessThanOrEqual(source.length + 1);
  });
});

describe("Workspace index and LSP features", () => {
  it("keeps imported symbols indexed when an importer is reanalyzed", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-symbol-owner-"));
    const libraryPath = join(tempRoot, "lib", "math.vl");
    const appPath = join(tempRoot, "app.vl");
    const libraryUri = pathToFileURL(libraryPath).toString();
    const appUri = pathToFileURL(appPath).toString();
    try {
      mkdirSync(join(tempRoot, "lib"), { recursive: true });
      const librarySource = "module math { I16 Add(I16 left, I16 right) { ret left + right; } }";
      const appSource = "module app { import lib::{math}; I16 main() { ret Add(1, 2); } }";
      writeFileSync(libraryPath, librarySource);
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { requireMainDiagnostic: "off" });
      const library = index.updateOpenDocument(libraryUri, librarySource, 1);
      index.updateOpenDocument(appUri, appSource, 1);
      const add = library.analysis.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "Add")!;

      expect(index.symbolById(add.id)?.uri).toBe(libraryUri);
      index.updateOpenDocument(appUri, "module app { I16 main() { ret 0; } }", 2);
      expect(index.symbolById(add.id)?.uri).toBe(libraryUri);
      expect(index.allSymbols().some((symbol) => symbol.id === add.id)).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("never resolves imported declarations by coincident source offsets", () => {
    const source = `module app {
    import stdlib::types::{int};

    type Drawable {
        skeleton U0 Draw();
    }

    class Sprite : Drawable {
        U0 Draw() {
            ret;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri } = workspaceFixtureIndex(source);
    const drawablePosition = positionAt(source, "Drawable {");
    expect(index.findSymbolAt(uri, drawablePosition)).toMatchObject({ name: "Drawable", kind: "type", uri });
    expect(prepareTypeHierarchy(index, uri, drawablePosition).map((item) => item.name)).toEqual(["Drawable"]);
  });

  it("keeps token ranges end-exclusive while navigation resolves an identifier's right edge", () => {
    const source = "module app { I16 main() { I16 value = 1; ret value; } }";
    const { index, uri } = fixtureIndex(source);
    const semicolon = positionAt(source, "value;", "value".length);

    expect(index.tokenAt(uri, semicolon)?.value).toBe(";");
    expect(index.findSymbolAt(uri, semicolon)).toBeUndefined();
    expect(prepareRename(index, uri, semicolon)).toMatchObject({ placeholder: "value" });
  });


  it("indexes examples and provides symbols, hover, references, and completions", () => {
    const root = resolve("..", "..");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([root], { requireMainDiagnostic: "off" });
    index.indexWorkspace();
    const uri = `file:///${resolve(root, "examples", "hello.vl").replaceAll("\\", "/")}`;
    const state = index.get(uri) ?? index.ensureFileByPath(resolve(root, "examples", "hello.vl"));
    expect(state).toBeDefined();
    expect(state!.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    expect(documentSymbols(state!).some((symbol) => symbol.name === "hello")).toBe(true);
    const topLevelCompletions = completions(index, uri, { line: 2, character: 8 });
    expect(topLevelCompletions.some((item) => item.label === "Print")).toBe(true);
    const print = topLevelCompletions.find((item) => item.label === "Print");
    expect(print?.commitCharacters).toBeUndefined();
    expect(print?.insertText).toBe("Print(${1:value})");
    expect(print?.insertTextFormat).toBe(InsertTextFormat.Snippet);
    // The prelude's functions complete like any function: one placeholder per parameter, and the type
    // arguments a call cannot infer from its arguments (Init's `...` takes any arguments).
    const builtinSnippets = new Map([
      ["Malloc", "Malloc(${1:size})"],
      ["Free", "Free(${1:pointer})"],
      ["Init", "Init<${1:T}>($2)"],
      ["SizeOf", "SizeOf<${1:T}>()"],
      ["Cast", "Cast<${1:T}>(${2:value})"],
      ["Print", "Print(${1:value})"],
    ]);
    for (const [label, snippet] of builtinSnippets) {
      const item = topLevelCompletions.find((candidate) => candidate.label === label);
      expect(item?.insertText, label).toBe(snippet);
      expect(item?.insertTextFormat, label).toBe(InsertTextFormat.Snippet);
      expect(item?.commitCharacters, label).toBeUndefined();
    }
    const ptr = topLevelCompletions.find((item) => item.label === "Ptr");
    // A generic type completes with its declared type parameters: `primitive Ptr<T>`.
    expect(ptr?.insertText).toBe("Ptr<${1:T}>");
    expect(ptr?.commitCharacters).toBeUndefined();
    expect(topLevelCompletions.find((item) => item.label === "OnFree")).toBeUndefined();
    expect(hover(index, uri, { line: 2, character: 12 })?.contents).toBeDefined();
    const refLocations = references(index, uri, { line: 2, character: 12 }, true);
    expect(refLocations.length).toBeGreaterThan(0);
  });

  it("adds stdlib auto-import completion edits only when the import is missing", () => {
    // A prelude name such as I16 needs no import (PROMPT 3.1); the box classes Int, Bool and the generic
    // Array are stdlib classes: completing one imports it, as does any stdlib element such as Clamp.
    // One indexed workspace; each case edits the open document, as the editor does.
    const prelude = workspaceFixtureIndex(`module app {
    I16 main() {
        In
    }
}`);
    const preludeItems = completions(prelude.index, prelude.uri, positionAt(prelude.state.text, "In", "In".length));
    expect(preludeItems.find((item) => item.label === "I16")?.additionalTextEdits).toBeUndefined();
    for (const [label, edit] of [
      ["Int", "    import stdlib::types::int::{Int};\n"],
      ["Bool", "    import stdlib::types::bool::{Bool};\n"],
      ["Array", "    import stdlib::types::array::{Array};\n"],
    ]) {
      expect(preludeItems.find((item) => item.label === label)?.additionalTextEdits?.map((textEdit) => textEdit.newText), label).toEqual([edit]);
    }

    const missingImport = `module app {
    I16 main() {
        Cl
    }
}`;
    const { index, uri } = prelude;
    index.updateOpenDocument(uri, missingImport);
    const missingClamp = completions(index, uri, positionAt(missingImport, "Cl", "Cl".length)).find((item) => item.label === "Clamp");
    expect(missingClamp?.additionalTextEdits?.[0]?.newText).toBe("    import stdlib::math::{Clamp};\n");

    const samePackageImport = `module app {
    import stdlib::math::{Abs};

    I16 main() {
        Cl
    }
}`;
    const samePackage = index.updateOpenDocument(uri, samePackageImport);
    const samePackageClamp = completions(index, uri, positionAt(samePackageImport, "Cl", "Cl".length)).find((item) => item.label === "Clamp");
    expect(samePackageClamp?.additionalTextEdits).toHaveLength(1);
    expect(applyEdit(samePackage.text, samePackageClamp?.additionalTextEdits?.[0]!)).toContain("    import stdlib::math::{Abs, Clamp};");

    const wildcardImport = `module app {
    import stdlib::math::{*};

    I16 main() {
        Cl
    }
}`;
    index.updateOpenDocument(uri, wildcardImport);
    const wildcardClamp = completions(index, uri, positionAt(wildcardImport, "Cl", "Cl".length)).find((item) => item.label === "Clamp");
    expect(wildcardClamp).toBeDefined();
    expect(wildcardClamp?.additionalTextEdits).toBeUndefined();

    const explicitImport = `module app {
    import stdlib::math::{ Clamp };

    I16 main() {
        Cl
    }
}`;
    index.updateOpenDocument(uri, explicitImport);
    const explicitClamp = completions(index, uri, positionAt(explicitImport, "Cl", "Cl".length)).find((item) => item.label === "Clamp");
    expect(explicitClamp).toBeDefined();
    expect(explicitClamp?.additionalTextEdits).toBeUndefined();
  });

  it("scopes local and field completion candidates to the current function and class", () => {
    const source = `module app {
    class A {
        I16 onlyA;
    }

    class B {
        I16 own;

        I16 Read() {
            o
            ret own;
        }
    }

    I16 first() {
        I16 secret = 1;
        ret secret;
    }

    I16 main() {
        I16 local = 0;
        lo
        ret local;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const mainLabels = completions(index, uri, positionAt(source, "lo\n        ret local", "lo".length)).map((item) => item.label);
    expect(mainLabels).toContain("local");
    expect(mainLabels).not.toContain("secret");
    expect(mainLabels).not.toContain("onlyA");
    expect(mainLabels).not.toContain("own");

    const methodLabels = completions(index, uri, positionAt(source, "o\n            ret own", "o".length)).map((item) => item.label);
    expect(methodLabels).toContain("own");
    expect(methodLabels).not.toContain("onlyA");
    expect(methodLabels).not.toContain("secret");
  });

  it("does not offer block and for-loop locals after their lexical scope", () => {
    const source = `module app {
    I16 main() {
        I16 value = 0;
        if (true) {
            I16 branchValue = 1;
            I16 value = 2;
            Print(branchV);
            Print(val);
        }
        Print(branchV);
        for (I16 loopValue = 0; loopValue < 1; loopValue++) {
            Print(loopV);
        }
        Print(loopV);
        while (false) {
            I16 whileValue = 1;
            Print(whileV);
        }
        Print(whileV);
        ret value;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const labelsAt = (needle: string, prefixLength: number) =>
      completions(index, uri, positionAt(source, needle, prefixLength)).map((item) => item.label);

    expect(labelsAt("Print(branchV);\n            Print(val)", "Print(branchV".length)).toContain("branchValue");
    expect(labelsAt("Print(branchV);\n        for", "Print(branchV".length)).not.toContain("branchValue");
    expect(labelsAt("Print(loopV);\n        }", "Print(loopV".length)).toContain("loopValue");
    expect(labelsAt("Print(loopV);\n        while", "Print(loopV".length)).not.toContain("loopValue");
    expect(labelsAt("Print(whileV);\n        }", "Print(whileV".length)).toContain("whileValue");
    expect(labelsAt("Print(whileV);\n        ret", "Print(whileV".length)).not.toContain("whileValue");
    expect(labelsAt("Print(val);", "Print(val".length).filter((label) => label === "value")).toHaveLength(1);
  });

  it("does not leak top-level completions across modules in the same file", () => {
    const source = `module first {
    class Hidden {
    }

    I16 hidden() {
        ret 1;
    }
}

module second {
    I16 visible() {
        ret 2;
    }

    I16 main() {

        ret visible();
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const labels = completions(index, uri, positionAt(source, "ret visible")).map((item) => item.label);
    expect(labels).toContain("visible");
    expect(labels).not.toContain("hidden");
    expect(labels).not.toContain("Hidden");
  });

  it("reports class, skeleton, and tag-generated methods as document symbols", () => {
    const source = `module app {
    type Shape {
        skeleton U0 Draw();
    }

    class Box : Shape {
        [[get, set]] I16 value;

        U0 Draw() {
            ret;
        }
    }

    I16 main(I16 seed) {
        I16 total = seed;
        if (true) {
            I16 inner = total;
        }
        for (I16 i = 0; i < 2; i++) {
            I16 loopValue = i;
        }
        ret total;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const [module] = documentSymbols(state);
    const shape = module?.children?.find((symbol) => symbol.name === "Shape");
    expect(shape?.children?.find((symbol) => symbol.name === "Draw")?.kind).toBe(SymbolKind.Method);

    const box = module?.children?.find((symbol) => symbol.name === "Box");
    const children = box?.children ?? [];
    expect(children.find((symbol) => symbol.name === "Draw")?.kind).toBe(SymbolKind.Method);
    expect(children.find((symbol) => symbol.name === "GetValue")?.kind).toBe(SymbolKind.Method);
    expect(children.find((symbol) => symbol.name === "SetValue")?.kind).toBe(SymbolKind.Method);
    expect(children.find((symbol) => symbol.name === "value")?.kind).toBe(SymbolKind.Field);

    const main = module?.children?.find((symbol) => symbol.name === "main");
    expect(main?.children?.map((symbol) => symbol.name)).toEqual(["seed", "total", "inner", "i", "loopValue"]);
    expect(main?.children?.every((symbol) => symbol.kind === SymbolKind.Variable)).toBe(true);
  });

  it("orders workspace symbols by match quality", () => {
    const source = `module app {
    I16 SpriteRender() {
        ret 0;
    }

    I16 RenderSprite() {
        ret 0;
    }

    I16 Render() {
        ret 0;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const names = workspaceSymbols(index, "Render")
      .filter((symbol) => symbol.location.uri === uri)
      .map((symbol) => symbol.name);
    expect(names).toEqual(["Render", "RenderSprite", "SpriteRender"]);
  });

  it("yields while collecting large workspace-symbol results so cancellation can run", async () => {
    const declarations = Array.from({ length: 600 }, (_, index) => `    I16 Symbol${index}() { ret ${index % 8}; }`).join("\n");
    const { index } = fixtureIndex(`module app {\n${declarations}\n}`);
    let cancelled = false;
    setImmediate(() => setImmediate(() => {
      cancelled = true;
    }));

    const symbols = await workspaceSymbolsCooperative(index, "Symbol", false, () => cancelled);
    expect(cancelled).toBe(true);
    expect(symbols).toEqual([]);
  });

  it("returns resolvable workspace symbols with stable data and resolved ranges", () => {
    const source = `module app {
    I16 Render() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    const [symbol] = resolvableWorkspaceSymbols(index, "Render").filter((item) => item.location.uri === uri);
    expect(symbol?.name).toBe("Render");
    expect("range" in symbol!.location).toBe(false);
    expect(symbol?.data).toMatchObject({ symbolId: expect.any(String) });

    const resolved = resolveWorkspaceSymbol(index, symbol!);
    expect(resolved.location.uri).toBe(uri);
    expect("range" in resolved.location).toBe(true);
    expect(rangeText(state.text, (resolved.location as { range: { start: { line: number; character: number }; end: { line: number; character: number } } }).range)).toBe("Render");
  });

  it("refreshes closed disk files without replacing open document snapshots", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-"));
    const filePath = join(tempRoot, "lib.vl");
    const uri = pathToFileURL(filePath).toString();
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      writeFileSync(filePath, "module app { I16 value() { ret 1; } }");
      index.refreshDiskFile(filePath);
      expect(workspaceSymbols(index, "value").some((symbol) => symbol.name === "value")).toBe(true);

      writeFileSync(filePath, "module app { I16 changed() { ret 2; } }");
      index.refreshDiskFile(filePath);
      expect(workspaceSymbols(index, "changed").some((symbol) => symbol.name === "changed")).toBe(true);
      expect(workspaceSymbols(index, "value").some((symbol) => symbol.name === "value")).toBe(false);

      index.updateOpenDocument(uri, "module app { I16 openName() { ret 3; } }");
      writeFileSync(filePath, "module app { I16 diskName() { ret 4; } }");
      index.refreshDiskFile(filePath);
      expect(index.get(uri)?.text).toContain("openName");
      expect(index.get(uri)?.text).not.toContain("diskName");

      index.closeDocument(uri);
      expect(index.get(uri)?.text).toContain("diskName");
      expect(workspaceSymbols(index, "diskName").some((symbol) => symbol.name === "diskName")).toBe(true);
      expect(workspaceSymbols(index, "openName").some((symbol) => symbol.name === "openName")).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("reanalyzes importers when an imported file changes", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-deps-"));
    const libRoot = join(tempRoot, "lib");
    const helperPath = join(libRoot, "helpers.vl");
    const appPath = join(tempRoot, "app.vl");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      mkdirSync(libRoot, { recursive: true });
      writeFileSync(helperPath, "module helpers { [[visible]] I16 Helper() { ret 1; } }");
      writeFileSync(appPath, "module app { import lib::helpers::{Helper}; I16 main() { ret Helper(); } }");
      index.indexWorkspace();
      const appUri = pathToFileURL(appPath).toString();
      const helperUri = pathToFileURL(helperPath).toString();
      expect(index.lspDiagnostics(appUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      index.updateOpenDocument(helperUri, "module helpers { [[visible]] I16 Renamed() { ret 1; } }");
      expect(index.lspDiagnostics(appUri).some((diagnostic) =>
        diagnostic.code === "vela.sem.unknownIdentifier"
        && typeof diagnostic.message === "string"
        && diagnostic.message.includes("'Helper'"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps cached importer analyses when only an imported implementation changes", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-deps-cache-"));
    const libRoot = join(tempRoot, "lib");
    const helperPath = join(libRoot, "helpers.vl");
    const appPath = join(tempRoot, "app.vl");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      mkdirSync(libRoot, { recursive: true });
      writeFileSync(helperPath, "module helpers { I16 Prelude() { ret 1; } [[visible]] I16 Helper() { ret 2; } }");
      writeFileSync(appPath, "module app { import lib::helpers::{Helper}; I16 main() { ret Helper(); } }");
      index.indexWorkspace();
      const appUri = pathToFileURL(appPath).toString();
      const helperUri = pathToFileURL(helperPath).toString();
      const previousAppAnalysis = index.get(appUri)?.analysis;
      const previousHelperAnalysis = index.get(helperUri)?.analysis;

      index.updateOpenDocument(helperUri, "module helpers { I16 Prelude() { I16 expanded = 1 + 2; ret expanded; } [[visible]] I16 Helper() { ret 2; } }");

      expect(index.get(helperUri)?.analysis).not.toBe(previousHelperAnalysis);
      expect(index.get(appUri)?.analysis).toBe(previousAppAnalysis);
      expect(index.lspDiagnostics(appUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      index.indexWorkspace();
      expect(index.get(appUri)?.analysis).toBe(previousAppAnalysis);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("invalidates direct importers without invalidating unrelated transitive consumers when a callable interface changes", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-transitive-cache-"));
    const libRoot = join(tempRoot, "lib");
    const basePath = join(libRoot, "base.vl");
    const middlePath = join(libRoot, "middle.vl");
    const appPath = join(tempRoot, "app.vl");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      mkdirSync(libRoot, { recursive: true });
      writeFileSync(basePath, "module base { [[visible]] I16 Base(I16 value) { ret value; } }");
      writeFileSync(middlePath, "module middle { import lib::base::{Base}; [[visible]] I16 Middle() { ret Base(1); } }");
      writeFileSync(appPath, "module app { import lib::middle::{Middle}; I16 main() { ret Middle(); } }");
      index.indexWorkspace();
      const baseUri = pathToFileURL(basePath).toString();
      const middleUri = pathToFileURL(middlePath).toString();
      const appUri = pathToFileURL(appPath).toString();
      const previousMiddleAnalysis = index.get(middleUri)?.analysis;
      const previousAppAnalysis = index.get(appUri)?.analysis;

      index.updateOpenDocument(baseUri, "module base { [[visible]] I16 Base(Ptr<U0> value) { ret 0; } }");

      expect(index.get(middleUri)?.analysis).not.toBe(previousMiddleAnalysis);
      expect(index.get(appUri)?.analysis).toBe(previousAppAnalysis);
      expect(index.lspDiagnostics(middleUri).some((diagnostic) => diagnostic.code === "vela.sem.argumentType")).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("updates importer dependency mappings when open document imports change", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-dep-map-"));
    const libRoot = join(tempRoot, "lib");
    const helperPath = join(libRoot, "helpers.vl");
    const otherPath = join(libRoot, "other.vl");
    const appPath = join(tempRoot, "app.vl");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      mkdirSync(libRoot, { recursive: true });
      writeFileSync(helperPath, "module helpers { [[visible]] I16 Helper() { ret 1; } }");
      writeFileSync(otherPath, "module other { [[visible]] I16 Other() { ret 2; } }");
      writeFileSync(appPath, "module app { import lib::helpers::{Helper}; I16 main() { ret Helper(); } }");
      index.indexWorkspace();

      const appUri = pathToFileURL(appPath).toString();
      const otherUri = pathToFileURL(otherPath).toString();
      const internals = index as unknown as { importedPathToUris: Map<string, Set<string>> };
      const dependencyKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
      expect(internals.importedPathToUris.get(dependencyKey(helperPath))?.has(appUri)).toBe(true);
      expect(internals.importedPathToUris.get(dependencyKey(otherPath))?.has(appUri)).not.toBe(true);

      index.updateOpenDocument(appUri, "module app { import lib::other::{Other}; I16 main() { ret Other(); } }");
      expect(index.lspDiagnostics(appUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      expect(internals.importedPathToUris.get(dependencyKey(helperPath))?.has(appUri)).not.toBe(true);
      expect(internals.importedPathToUris.get(dependencyKey(otherPath))?.has(appUri)).toBe(true);

      rmSync(otherPath, { force: true });
      index.removeFile(otherUri);
      // The compiler: "folder 'lib' has no module or folder 'helpers'" on the import, then the unbound name.
      expect(index.lspDiagnostics(appUri).some((diagnostic) => diagnostic.code === "vela.sem.unknownPathElement")).toBe(true);
      expect(index.lspDiagnostics(appUri).some((diagnostic) =>
        diagnostic.code === "vela.sem.unknownIdentifier"
        && typeof diagnostic.message === "string"
        && diagnostic.message.includes("'Other'"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("updates symbol and reference indexes when open documents change", () => {
    const uri = pathToFileURL(resolve("reference-index.vl")).toString();
    const index = new WorkspaceIndex(resolve("."));
    index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
    index.updateOpenDocument(uri, `module app {
    I16 Helper() {
        ret 1;
    }

    I16 main() {
        ret Helper();
    }
}`);

    let helper = index.allSymbols().find((symbol) => symbol.kind === "function" && symbol.name === "Helper");
    expect(helper).toBeDefined();
    const helperId = helper!.id;
    expect(index.symbolById(helperId)?.name).toBe("Helper");
    expect(index.referencesFor(helperId, true)).toHaveLength(2);
    expect(index.referencesFor(helperId, false)).toHaveLength(1);

    index.updateOpenDocument(uri, `module app {
    I16 Helper() {
        ret 1;
    }

    I16 main() {
        ret 0;
    }
}`);
    helper = index.allSymbols().find((symbol) => symbol.kind === "function" && symbol.name === "Helper");
    expect(helper).toBeDefined();
    expect(index.referencesFor(helper!.id, true)).toHaveLength(1);
    expect(index.referencesFor(helper!.id, false)).toEqual([]);

    index.updateOpenDocument(uri, "module app { I16 main() { ret 0; } }");
    expect(index.symbolById(helperId)).toBeUndefined();
    expect(index.allSymbols().some((symbol) => symbol.id === helperId || symbol.name === "Helper")).toBe(false);
  });

  it("reanalyzes importers when an imported file is removed", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-remove-"));
    const libRoot = join(tempRoot, "lib");
    const helperPath = join(libRoot, "helpers.vl");
    const appPath = join(tempRoot, "app.vl");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      mkdirSync(libRoot, { recursive: true });
      writeFileSync(helperPath, "module helpers { [[visible]] I16 Helper() { ret 1; } }");
      writeFileSync(appPath, "module app { import lib::helpers::{Helper}; I16 main() { ret Helper(); } }");
      index.indexWorkspace();
      const appUri = pathToFileURL(appPath).toString();
      const helperUri = pathToFileURL(helperPath).toString();
      expect(index.lspDiagnostics(appUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      rmSync(helperPath, { force: true });
      index.removeFile(helperUri);
      // The compiler: "folder 'lib' has no module or folder 'helpers'" on the import, then the unbound name.
      expect(index.lspDiagnostics(appUri).some((diagnostic) => diagnostic.code === "vela.sem.unknownPathElement")).toBe(true);
      expect(index.lspDiagnostics(appUri).some((diagnostic) =>
        diagnostic.code === "vela.sem.unknownIdentifier"
        && typeof diagnostic.message === "string"
        && diagnostic.message.includes("'Helper'"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("reanalyzes wildcard importers when an imported file is removed", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-wildcard-remove-"));
    const libRoot = join(tempRoot, "lib");
    const helperPath = join(libRoot, "helpers.vl");
    const appPath = join(tempRoot, "app.vl");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([tempRoot], { requireMainDiagnostic: "off" });

    try {
      mkdirSync(libRoot, { recursive: true });
      writeFileSync(helperPath, "module helpers { [[visible]] I16 Helper() { ret 1; } }");
      writeFileSync(appPath, "module app { import lib::{*}; I16 main() { ret helpers::Helper(); } }");
      index.indexWorkspace();
      const appUri = pathToFileURL(appPath).toString();
      const helperUri = pathToFileURL(helperPath).toString();
      expect(index.lspDiagnostics(appUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      rmSync(helperPath, { force: true });
      index.removeFile(helperUri);
      // `lib::{*}` bound the module name; the compiler: "undefined module or folder 'helpers'".
      expect(index.lspDiagnostics(appUri).some((diagnostic) => diagnostic.code === "vela.sem.undefinedPath")).toBe(true);
      expect(index.lspDiagnostics(appUri).some((diagnostic) =>
        diagnostic.code === "vela.sem.undefinedPath"
        && typeof diagnostic.message === "string"
        && diagnostic.message.includes("'helpers'"))).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("prunes closed files from removed workspace roots while keeping open documents", () => {
    const leftRoot = mkdtempSync(join(tmpdir(), "vela-lsp-left-"));
    const rightRoot = mkdtempSync(join(tmpdir(), "vela-lsp-right-"));
    const leftPath = join(leftRoot, "left.vl");
    const rightPath = join(rightRoot, "right.vl");
    const index = new WorkspaceIndex(resolve("."));

    try {
      writeFileSync(leftPath, "module left { I16 closedLeft() { ret 1; } }");
      writeFileSync(rightPath, "module right { I16 rightOnly() { ret 2; } }");
      index.configure([leftRoot, rightRoot], { requireMainDiagnostic: "off" });
      index.indexWorkspace();
      expect(workspaceSymbols(index, "closedLeft").some((symbol) => symbol.name === "closedLeft")).toBe(true);
      expect(workspaceSymbols(index, "rightOnly").some((symbol) => symbol.name === "rightOnly")).toBe(true);

      index.configure([rightRoot], index.settingsSnapshot());
      index.indexWorkspace();
      expect(workspaceSymbols(index, "closedLeft").some((symbol) => symbol.name === "closedLeft")).toBe(false);
      expect(workspaceSymbols(index, "rightOnly").some((symbol) => symbol.name === "rightOnly")).toBe(true);

      const leftUri = pathToFileURL(leftPath).toString();
      index.updateOpenDocument(leftUri, "module left { I16 openLeft() { ret 3; } }");
      index.indexWorkspace();
      expect(workspaceSymbols(index, "openLeft").some((symbol) => symbol.name === "openLeft")).toBe(true);
    } finally {
      rmSync(leftRoot, { recursive: true, force: true });
      rmSync(rightRoot, { recursive: true, force: true });
    }
  });

  it("uses the workspace folder as project root while keeping bundled stdlib", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-root-"));
    try {
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { requireMainDiagnostic: "off" });
      expect(index.projectRoot()).toBe(resolve(tempRoot));
      expect(index.stdlibDirectory().replaceAll("\\", "/")).toContain("/stdlib");
      expect(index.stdlibDirectory().replaceAll("\\", "/")).not.toContain(tempRoot.replaceAll("\\", "/"));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // The compiler's `ModuleResolver` searches the project roots before the stdlib root, so a
  // project's own `stdlib/types/int.vl` answers `stdlib::types::int` (§3.2).
  it("resolves stdlib imports through the project roots before the configured stdlib, like the compiler", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-stdlib-shadow-"));
    const workspaceStdlibModule = join(tempRoot, "stdlib", "types", "int.vl");
    const sourcePath = join(tempRoot, "app.vl");
    const sourceUri = pathToFileURL(sourcePath).toString();
    try {
      mkdirSync(join(tempRoot, "stdlib", "types"), { recursive: true });
      writeFileSync(workspaceStdlibModule, "module int { class ShadowInt { } }");
      writeFileSync(sourcePath, "module app { import stdlib::types::{int}; I16 main() { ret 0; } }");

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { requireMainDiagnostic: "off" });
      index.updateOpenDocument(sourceUri, readFileSync(sourcePath, "utf8"));

      const imp = index.get(sourceUri)?.parse.program.modules[0]?.imports[0];
      expect(imp).toBeDefined();
      const resolved = index.moduleFile(imp!.items[0]!.path, sourceUri);

      expect(resolved?.path).toBe(workspaceStdlibModule);
      expect(resolved?.path).not.toBe(resolve("..", "..", "stdlib", "types", "int.vl"));
      expect(resolved?.defaultLibrary).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not index packaged extension runtime assets as workspace Vela files", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-extension-assets-"));
    const realStdlib = join(tempRoot, "stdlib", "types");
    const copiedStdlib = join(tempRoot, "external", "extensions", "vela-vsc-extension", "stdlib", "types");
    const ordinaryExternalSource = join(tempRoot, "external", "extensions", "ordinary-vela-package");
    try {
      mkdirSync(join(tempRoot, "src", "lexer"), { recursive: true });
      mkdirSync(realStdlib, { recursive: true });
      mkdirSync(copiedStdlib, { recursive: true });
      mkdirSync(ordinaryExternalSource, { recursive: true });
      writeFileSync(join(tempRoot, "src", "lexer", "lexer.py"), "");
      writeFileSync(join(realStdlib, "int.vl"), "module int { class Int { OnAlloc() {} } }");
      writeFileSync(join(copiedStdlib, "int.vl"), "module copied_int { I16 copied = 1; }");
      writeFileSync(join(ordinaryExternalSource, "lib.vl"), "module lib { I16 ExternalValue() { ret 1; } }");

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { requireMainDiagnostic: "off" });
      index.indexWorkspace();

      expect(index.allFiles().some((file) => file.path.replaceAll("\\", "/").includes("/external/extensions/vela-vsc-extension/"))).toBe(false);
      expect(index.allFiles().some((file) => file.path === join(ordinaryExternalSource, "lib.vl"))).toBe(true);
      const intState = index.allFiles().find((file) => file.path === join(realStdlib, "int.vl"));
      expect(intState?.defaultLibrary).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves relative projectRoot and stdlibPath settings from the workspace", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-relative-settings-"));
    const projectRoot = join(tempRoot, "project");
    const customStdlib = join(projectRoot, "vendor", "stdlib");
    try {
      mkdirSync(customStdlib, { recursive: true });
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], {
        projectRoot: "project",
        stdlibPath: "vendor",
        requireMainDiagnostic: "off",
      });
      expect(index.projectRoot()).toBe(resolve(projectRoot));
      expect(index.stdlibDirectory()).toBe(resolve(customStdlib));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("selects the owning workspace root for a file in a multi-root workspace", () => {
    const leftRoot = resolve("left-workspace");
    const rightRoot = resolve("right-workspace");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([leftRoot, rightRoot], { requireMainDiagnostic: "off" });

    expect(index.projectRootForUri(pathToFileURL(join(rightRoot, "src", "app.vl")).toString())).toBe(rightRoot);
    expect(index.projectRootForUri(pathToFileURL(join(leftRoot, "main.vl")).toString())).toBe(leftRoot);
  });

  it("builds stdlib auto-imports from a configured external stdlib root", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-custom-auto-import-"));
    const stdlibDir = join(tempRoot, "sdk", "stdlib", "types");
    const appPath = join(tempRoot, "app.vl");
    try {
      mkdirSync(stdlibDir, { recursive: true });
      writeFileSync(join(stdlibDir, "custom.vl"), "module custom { [[visible]] class CustomType {} }");
      writeFileSync(appPath, "module app { I16 main() { ret 0; } }");
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { stdlibPath: join(tempRoot, "sdk"), requireMainDiagnostic: "off" });
      index.indexWorkspace();

      expect(index.importableElements("CustomType", pathToFileURL(appPath).toString())).toEqual([["stdlib", "types", "custom"]]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps development commands disabled unless explicitly enabled", () => {
    const index = new WorkspaceIndex(resolve("."));
    index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
    expect(index.settingsSnapshot().devCommands.dumpSymbolIndex).toBe(false);

    index.configure([resolve("..", "..")], { requireMainDiagnostic: "off", devCommands: { dumpSymbolIndex: true } });
    expect(index.settingsSnapshot().devCommands.dumpSymbolIndex).toBe(true);
  });

  it("offers Init<T> named argument completions from OnAlloc", () => {
    const source = classFixture.replace("Init<Box>(initial: 1, step: 2)", "Init<Box>()");
    const { index, uri } = fixtureIndex(source);
    const items = completions(index, uri, positionAt(source, "Init<Box>(", "Init<Box>(".length));
    expect(items.find((item) => item.label === "initial")?.insertText).toBe("initial: $0");
    expect(items.find((item) => item.label === "initial")?.commitCharacters).toBeUndefined();
    expect(items.find((item) => item.label === "step")?.insertText).toBe("step: $0");

    const populated = fixtureIndex(classFixture);
    const editing = completions(populated.index, populated.uri, positionAt(classFixture, "initial: 1", "initial".length));
    expect(editing.some((item) => item.label === "initial")).toBe(true);
    expect(editing.some((item) => item.label === "step")).toBe(false);

    const valueSource = classFixture.replace("Init<Box>(initial: 1, step: 2)", "Init<Box>(initial: local, step: 2)").replace("Box b =", "I16 local = 1;\n        Box b =");
    const valueFixture = fixtureIndex(valueSource);
    const valueItems = completions(valueFixture.index, valueFixture.uri, positionAt(valueSource, "initial: local", "initial: lo".length));
    expect(valueItems.some((item) => item.label === "local")).toBe(true);
    expect(valueItems.some((item) => item.label === "initial" && item.insertText === "initial: $0")).toBe(false);
  });

  // A class inherits its parent's effective OnAlloc (§3.6; compiler: "Init<Child> expects 1 argument, got 0").
  it("inherits the parent's effective OnAlloc and hides lifecycle hooks from ordinary members", () => {
    const source = `module app {
    class Parent {
        OnAlloc(I16 inherited) {
        }

        OnFree() {
        }

        I16 Ping() {
            ret 1;
        }
    }

    class Child : Parent {
    }

    I16 main() {
        Child child = Init<Child>(inherited: 1);
        Free(Init<Ptr<Child>>(inherited: 2));
        ret child.Ping();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const initItems = completions(index, uri, positionAt(source, "Init<Child>(", "Init<Child>(".length));
    expect(initItems.map((item) => item.label)).toContain("inherited");
    expect(signatureHelp(index, uri, positionAt(source, "Init<Child>(", "Init<Child>(".length))?.signatures[0]?.label).toBe("Child Init<Child>(I16 inherited)");

    const memberLabels = completions(index, uri, positionAt(source, "child.Ping", "child.".length)).map((item) => item.label);
    expect(memberLabels).toContain("Ping");
    expect(memberLabels).not.toContain("OnAlloc");
    expect(memberLabels).not.toContain("OnFree");

    // Freeing the heap Child runs the OnFree it inherits: main's outgoing calls reach it.
    const [main] = prepareCallHierarchy(index, uri, positionAt(source, "main()"));
    const onFree = outgoingCalls(index, main!).filter((call) => call.to.name === "OnFree");
    expect(onFree).toHaveLength(1);
    expect(onFree[0]?.to.name).toBe("OnFree");

    const invalidSource = source.replace("Init<Child>(inherited: 1)", "Init<Child>()");
    const invalid = fixtureIndex(invalidSource).state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1);
    expect(invalid.filter((diagnostic) => diagnostic.code === "vela.sem.arity")).toHaveLength(1);
    expect(invalid.find((diagnostic) => diagnostic.code === "vela.sem.arity")?.message).toContain("expects 1 argument, got 0");
  });

  it("returns signature help for Init<T> and builtins", () => {
    const { index, uri } = fixtureIndex(classFixture);
    const firstInitHelp = signatureHelp(index, uri, positionAt(classFixture, "initial: 1", "initial: ".length));
    // Init<T> shows the OnAlloc parameters it binds, written like a function's (PROMPT 3.4).
    expect(firstInitHelp?.signatures[0]?.label).toBe("Box Init<Box>(I16 initial, I16 step)");
    expect(firstInitHelp?.signatures[0]?.parameters?.map((param) => param.label)).toEqual(["I16 initial", "I16 step"]);
    expect(firstInitHelp?.activeParameter).toBe(0);

    const initHelp = signatureHelp(index, uri, positionAt(classFixture, "step: 2"));
    expect(initHelp?.signatures[0]?.label).toBe("Box Init<Box>(I16 initial, I16 step)");
    const heapInitHelp = signatureHelp(index, uri, positionAt(classFixture, "initial: 3", "initial: ".length));
    expect(heapInitHelp?.signatures[0]?.label).toBe("Ptr<Box> Init<Ptr<Box>>(I16 initial, I16 step)");
    expect(initHelp?.activeParameter).toBe(1);

    const nestedSource = classFixture
      .replace("    I16 main()", "    I16 helper(I16 left, I16 right) {\n        ret left + right;\n    }\n\n    I16 main()")
      .replace("step: 2", "step: helper(1, 2)");
    const nested = fixtureIndex(nestedSource);
    const nestedInitHelp = signatureHelp(nested.index, nested.uri, positionAt(nestedSource, "step: helper(1, 2)", "step: helper(1, ".length));
    expect(nestedInitHelp?.signatures[0]?.label).toBe("I16 helper(I16 left, I16 right)");
    expect(nestedInitHelp?.activeParameter).toBe(1);

    const printHelp = signatureHelp(index, uri, positionAt(classFixture, "Print(", "Print(".length));
    // Print is the prelude's generic function: its type argument is inferred from the argument.
    expect(printHelp?.signatures[0]?.label).toBe("U0 Print<I16>(I16 value)");
  });

  it("resolves prelude names to their declarations in stdlib::core::prelude", () => {
    const source = `module app {
    I16 main() {
        Print(SizeOf<I16>());
        Ptr<U8> p = Malloc(1);
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const preludeUri = "vela-stdlib:/core/prelude.vl";
    const preludeText = readFileSync(index.stdlibPathFromVirtualUri(preludeUri)!, "utf8");
    for (const [needle, name] of [["Print(", "Print"], ["SizeOf<", "SizeOf"], ["I16>", "I16"], ["Ptr<", "Ptr"], ["U8>", "U8"], ["Malloc(", "Malloc"]] as const) {
      const [target] = definition(index, uri, positionAt(source, needle));
      expect(target?.uri, needle).toBe(preludeUri);
      expect(rangeText(preludeText, target!.range), needle).toBe(name);
    }
  });

  it("does not fall back to enclosing declarations for prelude or non-symbol positions", () => {
    const source = `module app {
    I16 helper() {
        ret 1;
    }

    I16 main() {
        Print(helper());
        ret helper();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const printPosition = positionAt(source, "Print(");
    const [printDefinition] = definition(index, uri, printPosition);
    expect(printDefinition?.uri).toBe("vela-stdlib:/core/prelude.vl");
    // Print is the prelude's: its uses are its references, and it is read-only.
    expect(references(index, uri, printPosition, false).map((location) => rangeText(source, location.range))).toEqual(["Print"]);
    expect(highlights(index, uri, printPosition).map((highlight) => rangeText(source, highlight.range))).toEqual(["Print"]);
    expect(prepareRename(index, uri, printPosition)).toBeNull();
    expect(rename(index, { textDocument: { uri }, position: printPosition, newName: "Other" })).toEqual({});

    const literalPosition = positionAt(source, "ret 1", "ret ".length);
    expect(moniker(index, uri, literalPosition)).toEqual([]);
    expect(references(index, uri, literalPosition, true)).toEqual([]);
    expect(prepareRename(index, uri, literalPosition)).toBeNull();
  });

  it("scopes monikers according to symbol visibility", () => {
    const source = `module app {
    I16 helper(I16 value) {
        I16 local = value;
        ret local;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    expect(moniker(index, uri, positionAt(source, "helper(I16"))[0]).toMatchObject({
      kind: "export",
      unique: "global",
    });
    expect(moniker(index, uri, positionAt(source, "value)"))[0]).toMatchObject({
      kind: "local",
      unique: "document",
    });
    expect(moniker(index, uri, positionAt(source, "ret local", "ret ".length))[0]).toMatchObject({
      kind: "local",
      unique: "document",
    });
  });

  it("returns signature help inside function and method declarations", () => {
    const source = `module app {
    class Box {
        OnAlloc(I16 initial, I16 step) {
        }

        OnFree() {
        }

        I16 Inc(I16 amount, I16 delta) {
            ret amount + delta;
        }
    }

    I16 helper(I16 left, I16 right) {
        ret left + right;
    }

    I16 main() {
        ret helper(1, 2);
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const onAllocHelp = signatureHelp(index, uri, positionAt(source, "step)"));
    expect(onAllocHelp?.signatures[0]?.label).toBe("U0 OnAlloc(I16 initial, I16 step)");
    expect(onAllocHelp?.activeParameter).toBe(1);

    const onFreeHelp = signatureHelp(index, uri, positionAt(source, "OnFree(", "OnFree(".length));
    expect(onFreeHelp?.signatures[0]?.label).toBe("U0 OnFree()");

    const methodHelp = signatureHelp(index, uri, positionAt(source, "delta)"));
    expect(methodHelp?.signatures[0]?.label).toBe("I16 Inc(I16 amount, I16 delta)");
    expect(methodHelp?.activeParameter).toBe(1);

    const functionHelp = signatureHelp(index, uri, positionAt(source, "right)"));
    expect(functionHelp?.signatures[0]?.label).toBe("I16 helper(I16 left, I16 right)");
    expect(functionHelp?.activeParameter).toBe(1);
  });

  it("resolves method signature help from the receiver type", () => {
    const source = `module app {
    class A {
        I16 Run(I16 only) {
            ret only;
        }
    }

    class B {
        U16 Run(U16 left, U16 right) {
            ret left;
        }
    }

    I16 main() {
        B b;
        U16 value = b.Run(1, 2);
        ret Cast<I16>(value);
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const help = signatureHelp(index, uri, positionAt(source, "2);"));
    expect(help?.signatures[0]?.label).toBe("U16 B.Run(U16 left, U16 right)");
    expect(help?.activeParameter).toBe(1);
  });

  it("uses the innermost nested call for signature help", () => {
    const source = `module app {
    I16 first() {
        ret 1;
    }

    I16 second(I16 left, I16 right) {
        ret left + right;
    }

    I16 outer(I16 left, I16 right) {
        ret left + right;
    }

    I16 main() {
        ret outer(second(1, 2), first());
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const inner = signatureHelp(index, uri, positionAt(source, "2),"));
    expect(inner?.signatures[0]?.label).toBe("I16 second(I16 left, I16 right)");
    expect(inner?.activeParameter).toBe(1);

    const outer = signatureHelp(index, uri, positionAt(source, "second(1, 2),", "second(1, 2),".length));
    expect(outer?.signatures[0]?.label).toBe("I16 outer(I16 left, I16 right)");
    expect(outer?.activeParameter).toBe(1);
  });

  it("keeps signature help active parameter within known parameters", () => {
    const source = `module app {
    I16 helper(I16 left, I16 right) {
        ret left + right;
    }

    I16 main() {
        ret helper(1, 2, 3);
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.arity")).toBe(true);
    const help = signatureHelp(index, uri, positionAt(source, "3);"));
    expect(help?.signatures[0]?.label).toBe("I16 helper(I16 left, I16 right)");
    expect(help?.signatures[0]?.parameters).toHaveLength(2);
    expect(help?.activeParameter).toBe(1);
  });

  it("does not guess method signature help when receiver type is unresolved", () => {
    const source = `module app {
    class A {
        I16 Run(I16 only) {
            ret only;
        }
    }

    class B {
        U16 Run(U16 left, U16 right) {
            ret left;
        }
    }

    I16 main() {
        ret missing.Run(1);
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier")).toBe(true);
    expect(signatureHelp(index, uri, positionAt(source, "1);"))).toBeNull();
  });

  it("provides parameter inlay hints for calls and Init<T> arguments", () => {
    const source = `module app {
    class Box {
        OnAlloc(I16 initial, I16 step) {
        }
    }

    U0 Take(I16 amount) {
        ret;
    }

    I16 main() {
        Take(1);
        Ptr<U0> raw = Malloc(2);
        Print(Cast<I16>(SizeOf<I16>()));
        Free(raw);
        Ptr<Box> b = Init<Ptr<Box>>(1, step: 2);
        Free(b);
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const hints = inlayHints(index, state);
    expect(hints.some((hint) => hint.label === "amount:" && hint.position.line === positionAt(source, "Take(1", "Take(".length).line)).toBe(true);
    expect(hints.some((hint) => hint.label === "size:" && hint.position.line === positionAt(source, "Malloc(2", "Malloc(".length).line)).toBe(true);
    expect(hints.some((hint) => hint.label === "value:" && hint.position.line === positionAt(source, "Print(Cast", "Print(".length).line)).toBe(true);
    // The hints name the prelude's declared parameters: Cast(value), Free(pointer); SizeOf<T>() has none.
    const at = (needle: string, prefix: string) => positionAt(source, needle, prefix.length);
    expect(hints.filter((hint) => hint.position.line === at("Print(Cast", "").line).map((hint) => [hint.label, hint.position.character])).toEqual([
      ["value:", at("Print(Cast", "Print(").character],
      ["value:", at("Cast<I16>(SizeOf", "Cast<I16>(").character],
    ]);
    expect(hints.some((hint) => hint.label === "pointer:" && hint.position.line === at("Free(raw", "Free(").line)).toBe(true);
    // Init<T> names its positional arguments after OnAlloc's parameters; a named argument needs no hint.
    expect(hints.some((hint) => hint.label === "initial:" && hint.position.line === at("(1, step", "(").line && hint.position.character === at("(1, step", "(").character)).toBe(true);
    expect(hints.some((hint) => hint.label === "step:")).toBe(false);
  });

  it("provides useful inferred type inlay hints without unknown error noise", () => {
    const source = `module app {
    I16 main() {
        Ptr<U0> raw = null;
        I16 value = 1 + 2;
        if (value == 3) {
            returnMissing;
        }
        ret value;
    }
}`;
    const uri = pathToFileURL(resolve("inferred-hints.vl")).toString();
    const index = new WorkspaceIndex(resolve("."));
    index.configure([resolve("..", "..")], {
      requireMainDiagnostic: "off",
      inlayHints: { parameterNames: false, inferredTypes: true, layout: false },
    });
    const state = index.updateOpenDocument(uri, source);
    expect(state.analysis.diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier")).toBe(true);

    const hints = inlayHints(index, state);
    expect(hints.some((hint) => hint.label === ": Ptr<U0>" && hint.position.line === positionAt(source, "null").line)).toBe(true);
    expect(hints.some((hint) => hint.label === ": I16" && hint.position.line === positionAt(source, "1 + 2").line)).toBe(true);
    expect(hints.some((hint) => hint.label === ": Bool" && hint.position.line === positionAt(source, "value == 3").line)).toBe(false);
    expect(hints.some((hint) => String(hint.label).includes("unknown") || String(hint.label).includes("Missing"))).toBe(false);
  });

  it("provides layout inlay hints for class size, field offsets, and vtable slots", () => {
    const source = `module app {
    class Base {
        I16 root;

        I16 Foo() {
            ret root;
        }
    }

    class Child : Base {
        U8 leaf;

        I16 Foo() {
            ret 1;
        }

        U0 Reset() {
            ret;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
    const uri = pathToFileURL(resolve("layout-hints.vl")).toString();
    const index = new WorkspaceIndex(resolve("."));
    index.configure([resolve("..", "..")], {
      requireMainDiagnostic: "off",
      inlayHints: { parameterNames: false, inferredTypes: false, layout: true },
    });
    const state = index.updateOpenDocument(uri, source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const hints = inlayHints(index, state);
    expect(hints.some((hint) => hint.label === " size 5" && hint.position.line === positionAt(source, "Child :").line)).toBe(true);
    expect(hints.some((hint) => hint.label === " @4" && hint.position.line === positionAt(source, "leaf;").line)).toBe(true);
    expect(hints.some((hint) => hint.label === " vslot 3" && hint.position.line === positionAt(source, "Foo() {\n            ret 1").line)).toBe(true);
    expect(hints.some((hint) => hint.label === " vslot 4" && hint.position.line === positionAt(source, "Reset()").line)).toBe(true);
    expect(hints.some((hint) => hint.label === " size 2")).toBe(false);
    expect(hints.every((hint) => hint.position.line >= 0 && hint.position.line < source.split("\n").length)).toBe(true);
  });

  it("records outgoing call hierarchy edges for Init, method calls, and Free", () => {
    const { index, uri } = fixtureIndex(classFixture);
    const [main] = prepareCallHierarchy(index, uri, positionAt(classFixture, "main"));
    expect(main).toBeDefined();
    const names = outgoingCalls(index, main!).map((call) => call.to.name);
    expect(names).toEqual(expect.arrayContaining(["OnAlloc", "Inc", "OnFree"]));
  });

  it("disambiguates call hierarchy items for duplicate method names", () => {
    const source = `module app {
    class A {
        I16 Run() {
            ret 1;
        }
    }

    class B {
        I16 Run() {
            ret 2;
        }
    }

    I16 main() {
        B b;
        ret b.Run();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const [aRun] = prepareCallHierarchy(index, uri, positionAt(source, "Run()"));
    const [bRun] = prepareCallHierarchy(index, uri, positionAt(source, "Run() {\n            ret 2"));
    expect(aRun?.data).not.toBe(bRun?.data);
    expect(incomingCalls(index, aRun!)).toEqual([]);
    expect(incomingCalls(index, bRun!).map((call) => call.from.name)).toEqual(["main"]);
  });

  it("resolves all target methods for multi-dispatch navigation", () => {
    // Multi-dispatch targets share an ancestor declaring the method (compiler: "multi-dispatch
    // targets A and B have no common ancestor other than Storeable with a method 'Ping'").
    const source = `module app {
    type Pinger {
        skeleton U0 Ping();
    }

    class A : Pinger {
        U0 Ping() {
            ret;
        }
    }

    class B : Pinger {
        U0 Ping() {
            ret;
        }
    }

    I16 main() {
        A a;
        B b;
        {a, b}.Ping();
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const callPosition = positionAt(source, "{a, b}.Ping", "{a, b}.".length);
    const targetLines = definition(index, uri, callPosition).map((location) => location.range.start.line).sort((a, b) => a - b);
    const expectedLines = [
      positionAt(source, "class A : Pinger {\n        U0 Ping", "class A : Pinger {\n        U0 ".length).line,
      positionAt(source, "class B : Pinger {\n        U0 Ping", "class B : Pinger {\n        U0 ".length).line,
    ];
    expect(targetLines).toEqual(expectedLines);

    const [main] = prepareCallHierarchy(index, uri, positionAt(source, "main()"));
    const outgoingPingLines = outgoingCalls(index, main!)
      .filter((call) => call.to.name === "Ping")
      .map((call) => call.to.selectionRange.start.line)
      .sort((a, b) => a - b);
    expect(outgoingPingLines).toEqual(expectedLines);
    const preparedPingLines = prepareCallHierarchy(index, uri, callPosition)
      .map((item) => item.selectionRange.start.line)
      .sort((a, b) => a - b);
    expect(preparedPingLines).toEqual(expectedLines);
    const referenceLines = references(index, uri, callPosition, true)
      .map((location) => location.range.start.line)
      .sort((a, b) => a - b);
    // The skeleton both methods implement is the same method family.
    const skeletonLine = positionAt(source, "skeleton U0 Ping").line;
    expect(referenceLines).toEqual([skeletonLine, ...expectedLines, callPosition.line]);
    const highlightLines = highlights(index, uri, callPosition)
      .map((highlight) => highlight.range.start.line)
      .sort((a, b) => a - b);
    expect(highlightLines).toEqual([skeletonLine, ...expectedLines, callPosition.line]);
    expect(highlights(index, uri, callPosition).filter((highlight) => highlight.range.start.line === callPosition.line)).toHaveLength(1);
    expect(prepareRename(index, uri, callPosition)).toBeNull();
    expect(rename(index, { textDocument: { uri }, position: callPosition, newName: "Pong" })).toEqual({});
    const pingMonikers = moniker(index, uri, callPosition).map((item) => item.identifier).sort();
    expect(pingMonikers).toHaveLength(2);
    // Symbol ids carry the full path of the method (`app::A.Ping`).
    expect(pingMonikers).toEqual([expect.stringContaining("#app::A.Ping:method"), expect.stringContaining("#app::B.Ping:method")]);
    const pingHover = hover(index, uri, callPosition);
    expect((pingHover?.contents as { value?: string } | undefined)?.value).toContain("A.Ping");
    expect((pingHover?.contents as { value?: string } | undefined)?.value).toContain("B.Ping");
    expect(pingHover?.range).toEqual({ start: callPosition, end: { line: callPosition.line, character: callPosition.character + "Ping".length } });

    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);
    const callToken = tokens.find((token) => token.line === callPosition.line && token.character === callPosition.character);
    expect(callToken).toMatchObject({ text: "Ping", tokenType: "method" });
  });

  it("keeps same-file member references separated by module", () => {
    const source = `module first {
    class Box {
        I16 Read() {
            ret 1;
        }
    }

    I16 firstUse() {
        Box firstBox;
        ret firstBox.Read();
    }
}

module second {
    class Box {
        I16 Read() {
            ret 2;
        }
    }

    I16 main() {
        Box secondBox;
        ret secondBox.Read();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    // Modules are namespaces (§3.5): two classes Box in two modules do not collide (compiler OK).
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const firstRead = positionAt(source, "I16 Read() {\n            ret 1", "I16 ".length);
    const secondRead = positionAt(source, "I16 Read() {\n            ret 2", "I16 ".length);
    const secondCall = positionAt(source, "secondBox.Read", "secondBox.".length);
    const referenceLines = references(index, uri, secondCall, true)
      .map((location) => location.range.start.line)
      .sort((a, b) => a - b);
    expect(referenceLines).toEqual([secondRead.line, secondCall.line].sort((a, b) => a - b));
    expect(referenceLines).not.toContain(firstRead.line);
  });

  it("binds imported receiver members when another module has a same-named class", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-receiver-owner-"));
    try {
      const libDir = join(tempRoot, "lib");
      mkdirSync(libDir, { recursive: true });
      const boxSource = `module box {
    [[visible]] class Box {
        [[visible]] I16 value;

        OnFree() {
        }

        [[visible]] I16 Read() {
            ret value;
        }
    }
}
`;
      const boxPath = join(libDir, "box.vl");
      writeFileSync(boxPath, boxSource);
      const source = `module hidden {
    class Box {
        I16 value;

        OnFree() {
        }

        I16 Read() {
            ret 1;
        }
    }
}

module app {
    import lib::box::{Box};

    I16 main() {
        Box box;
        Free(Init<Ptr<Box>>());
        ret box.Read() + box.value;
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const boxUri = pathToFileURL(boxPath).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      const [methodTarget] = definition(index, uri, positionAt(source, "Read() +"));
      expect(methodTarget?.uri).toBe(boxUri);
      expect(rangeText(boxSource, methodTarget!.range)).toBe("Read");

      const [fieldTarget] = definition(index, uri, positionAt(source, "box.value", "box.".length));
      expect(fieldTarget?.uri).toBe(boxUri);
      expect(rangeText(boxSource, fieldTarget!.range)).toBe("value");

      const [main] = prepareCallHierarchy(index, uri, positionAt(source, "main()"));
      const onFreeTargets = outgoingCalls(index, main!).filter((call) => call.to.name === "OnFree");
      expect(onFreeTargets).toHaveLength(1);
      expect(onFreeTargets[0]?.to.uri).toBe(boxUri);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves stdlib import modules for definition, hover, and document links", () => {
    const source = `module app {
    import stdlib::types::{int};

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    const importPosition = positionAt(source, "int};");
    const [target] = definition(index, uri, importPosition);
    expect(target?.uri).toBe("vela-stdlib:/types/int.vl");

    const importHover = hover(index, uri, importPosition)?.contents as { value?: string } | undefined;
    expect(importHover?.value).toContain("stdlib");
    expect(importHover?.value).toContain("int.vl");

    const [link] = documentLinks(index, state);
    expect(link?.target).toBeUndefined();
    const resolvedLink = resolveDocumentLink(index, link!);
    expect(resolvedLink.target).toBe("vela-stdlib:/types/int.vl");
    expect(index.stdlibPathFromVirtualUri(resolvedLink.target!)?.replaceAll("\\", "/")).toContain("stdlib/types/int.vl");
  });

  it("serves language features for stdlib virtual documents through the indexed stdlib file", () => {
    const source = `module app {
    import stdlib::types::{int};

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = workspaceFixtureIndex(source);
    const [link] = documentLinks(index, state);
    const stdlibUri = resolveDocumentLink(index, link!).target!;
    const stdlibState = index.get(stdlibUri)!;

    expect(stdlibUri).toBe("vela-stdlib:/types/int.vl");
    expect(stdlibState.defaultLibrary).toBe(true);
    expect(stdlibState.uri).toContain("/stdlib/types/int.vl");
    expect(index.canonicalUri(stdlibUri)).toBe(stdlibState.uri);

    const classHover = hover(index, stdlibUri, positionAt(stdlibState.text, "Int {"))?.contents as { value?: string } | undefined;
    expect(classHover?.value).toContain("class Int");

    const [valueDefinition] = definition(index, stdlibUri, positionAt(stdlibState.text, "value + other"));
    expect(valueDefinition?.uri).toBe(stdlibUri);
    expect(rangeText(stdlibState.text, valueDefinition!.range)).toBe("value");

    const valueHighlights = highlights(index, stdlibUri, positionAt(stdlibState.text, "value + other"));
    expect(valueHighlights.length).toBeGreaterThan(1);
    expect(valueHighlights.some((item) => item.kind === DocumentHighlightKind.Write)).toBe(true);

    const tokens = decodedSemanticTokens(stdlibState.text, semanticTokens(stdlibState).data);
    expect(tokens).toContainEqual(expect.objectContaining({
      text: "Int",
      tokenType: "class",
      tokenModifiers: expect.arrayContaining(["defaultLibrary"]),
    }));
  });

  it("exposes document links for wildcard import targets", () => {
    const source = `module app {
    import stdlib::types::{*};

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const targets = documentLinks(index, state).map((link) => resolveDocumentLink(index, link).target ?? "");
    expect(targets).toContain("vela-stdlib:/types/int.vl");
    expect(targets).toContain("vela-stdlib:/types/string.vl");
  });

  it("diagnoses unresolved modules inside partially resolved import lists", () => {
    const source = `module app {
    import stdlib::types::{int, missing};

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    const [target] = definition(index, uri, positionAt(source, "int,"));
    expect(target?.uri).toBe("vela-stdlib:/types/int.vl");
    // The compiler: "folder 'stdlib::types' has no module or folder 'missing'", on the segment.
    const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.unknownPathElement");
    expect(diagnostic?.message).toContain("folder 'stdlib::types' has no module or folder 'missing'");
    expect(source.slice(lspPositionToOffset(source, diagnostic!.range.start), lspPositionToOffset(source, diagnostic!.range.end))).toBe("missing");
    expect(diagnostic?.relatedInformation?.[0]?.message).toBe("import package path");
  });

  it("uses source docblocks for stdlib functions, generated accessors, and implicit Storeable methods", () => {
    const mathSource = `module app {
    import stdlib::math::{Abs};

    I16 main() {
        ret Abs(-2);
    }
    }`;
    const { index, uri } = workspaceFixtureIndex(mathSource);
    const absDocs = index.allSymbols().find((symbol) => symbol.defaultLibrary && symbol.kind === "function" && symbol.name === "Abs")?.documentation;
    expect(absDocs).toBeDefined();
    const absHover = hover(index, uri, positionAt(mathSource, "Abs("))?.contents as { value?: string } | undefined;
    expect(absHover?.value).toContain(absDocs!.split("\n")[0]);
    const absCompletion = completions(index, uri, positionAt(mathSource, "ret Abs", "ret ".length)).find((item) => item.label === "Abs");
    expect(documentationText(absCompletion?.documentation)).toContain(absDocs!.split("\n")[0]);

    const storeableSource = `module app {
    class Box {
    }

    I16 main() {
        Box b;
        ret b.GetSize();
    }
    }`;
    const { index: storeableIndex, uri: storeableUri } = fixtureIndex(storeableSource);
    const sizeDocs = storeableIndex.allSymbols().find((symbol) => symbol.defaultLibrary && symbol.kind === "method" && symbol.className === "Storeable" && symbol.name === "GetSize")?.documentation;
    expect(sizeDocs).toBeDefined();
    const sizeHover = hover(storeableIndex, storeableUri, positionAt(storeableSource, "GetSize"))?.contents as { value?: string } | undefined;
    expect(sizeHover?.value).toContain(sizeDocs!.split("\n")[0]);
    const storeableCompletions = completions(storeableIndex, storeableUri, positionAt(storeableSource, "b.GetSize", "b.".length));
    expect(documentationText(storeableCompletions.find((item) => item.label === "GetSize")?.documentation)).toContain(sizeDocs!.split("\n")[0]);

    const intSource = `module app {
    import stdlib::types::int::{Int};

    I16 main() {
        Int i = Init<Int>(val: 1);
        ret i.GetValue();
    }
    }`;
    const { index: intIndex, uri: intUri, state: intState } = workspaceFixtureIndex(intSource);
    expect(intState.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const getterDocs = intIndex.allSymbols().find((symbol) => symbol.defaultLibrary && symbol.kind === "method" && symbol.className === "Int" && symbol.name === "GetValue")?.documentation;
    expect(getterDocs).toBeDefined();
    const intCompletions = completions(intIndex, intUri, positionAt(intSource, "i.GetValue", "i.".length));
    expect(documentationText(intCompletions.find((item) => item.label === "GetValue")?.documentation)).toContain(getterDocs!.split("\n")[0]);
    // `[[get, visible]]` publishes the getter only: the field stays private to stdlib::types::int.
    expect(intCompletions.map((item) => item.label)).not.toContain("value");
    // Inside its module, the field completes with the docblock it shares with its getter.
    const intModulePath = resolve("..", "..", "stdlib", "types", "int.vl");
    const intModuleSource = readFileSync(intModulePath, "utf8").replace("        OnAlloc(I16 val) {", "        I16 Probe(Int other) { ret other.value; }\n        OnAlloc(I16 val) {");
    const intModuleUri = pathToFileURL(intModulePath).toString();
    intIndex.updateOpenDocument(intModuleUri, intModuleSource);
    const fieldCompletions = completions(intIndex, intModuleUri, positionAt(intModuleSource, "other.value", "other.".length));
    const valueCompletion = fieldCompletions.find((item) => item.label === "value");
    expect(valueCompletion?.detail).toBe("field value: I16");
    expect(documentationText(valueCompletion?.documentation)).toContain(getterDocs!.split("\n")[0]);
  });

  it("indexes the prompt-listed stdlib API from real stdlib sources", () => {
    type ExpectedCallable = {
      name: string;
      returns: string;
      params: string[];
    };
    type ExpectedClass = {
      module: string;
      className: string;
      methods: ExpectedCallable[];
    };
    const root = resolve("..", "..");
    const source = `module app {
    I16 main() {
        ret 0;
    }
}`;
    const { index, uri } = workspaceFixtureIndex(source);
    const symbols = index.allSymbols().filter((symbol) => symbol.defaultLibrary);
    const findStdlibSymbol = (moduleName: string, kind: string, name: string, className?: string): VelaSymbol | undefined =>
      symbols.find((symbol) =>
        symbol.moduleName === moduleName
        && symbol.kind === kind
        && symbol.name === name
        && symbol.className === className);
    const expectDocFor = (symbol: VelaSymbol, expectedName: string) => {
      const normalized = (symbol.documentation ?? "").replace(/\s+/gu, " ");
      expect(normalized.length, `${symbol.id} (${expectedName}) should have substantive stdlib docs`).toBeGreaterThan(20);
    };
    // Symbols carry their module's full path; class types print by name, like the compiler.
    const modulePath = (module: string) => module === "math" ? "stdlib::math" : module === "storeable" ? "stdlib::core::storeable" : `stdlib::types::${module}`;
    const expectCallable = (moduleName: string, expected: ExpectedCallable, className?: string) => {
      const symbol = findStdlibSymbol(modulePath(moduleName), className ? "method" : "function", expected.name, className);
      expect(symbol, `${className ? `${className}.` : ""}${expected.name}`).toBeDefined();
      expect(typeToString(symbol!.returnType ?? symbol!.type)).toBe(expected.returns);
      expect(symbol!.params?.map((param) => `${typeToString(param.type)} ${param.name}`) ?? []).toEqual(expected.params);
      expectDocFor(symbol!, expected.name);
    };
    const expectImport = (name: string, packageSegments: string[], moduleName: string) => {
      expect(index.importableElements(name, uri), `${name} import module`).toContainEqual([...packageSegments, moduleName]);
      const completion = completions(index, uri, positionAt(source, "ret 0", "ret ".length)).find((item) => item.label === name);
      expect(completion, `${name} completion`).toBeDefined();
      // The prelude holds only primitives and intrinsics (PROMPT 3.1): every stdlib element is imported.
      expect(completion?.additionalTextEdits, `${name} completion should add a missing import`).toBeDefined();
    };
    const mathFunctions: ExpectedCallable[] = [
      { name: "Abs", returns: "I16", params: ["I16 x"] },
      { name: "Min", returns: "I16", params: ["I16 a", "I16 b"] },
      { name: "Max", returns: "I16", params: ["I16 a", "I16 b"] },
      { name: "Square", returns: "I16", params: ["I16 x"] },
      { name: "Cube", returns: "I16", params: ["I16 x"] },
      { name: "IsEven", returns: "B8", params: ["I16 x"] },
      { name: "IsOdd", returns: "B8", params: ["I16 x"] },
      { name: "AbsDiff", returns: "I16", params: ["I16 a", "I16 b"] },
      { name: "InRange", returns: "B8", params: ["I16 x", "I16 lo", "I16 hi"] },
      { name: "Clamp", returns: "I16", params: ["I16 x", "I16 lo", "I16 hi"] },
      { name: "Pow", returns: "I16", params: ["I16 base", "I16 exp"] },
      { name: "Gcd", returns: "I16", params: ["I16 a", "I16 b"] },
      { name: "Sign", returns: "I16", params: ["I16 x"] },
    ];
    const classes: ExpectedClass[] = [
      {
        module: "storeable",
        className: "Storeable",
        methods: [
          { name: "OnAlloc", returns: "U0", params: [] },
          { name: "GetSize", returns: "I16", params: [] },
          { name: "Pointer", returns: "Ptr<Self>", params: [] },
          { name: "Reference", returns: "Ref<Self>", params: [] },
        ],
      },
      {
        module: "int",
        className: "Int",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["I16 val"] },
          { name: "GetValue", returns: "I16", params: [] },
          { name: "Abs", returns: "I16", params: [] },
          { name: "Negate", returns: "I16", params: [] },
          { name: "IsPositive", returns: "B8", params: [] },
          { name: "IsNegative", returns: "B8", params: [] },
          { name: "IsZero", returns: "B8", params: [] },
          { name: "Add", returns: "I16", params: ["I16 other"] },
          { name: "Sub", returns: "I16", params: ["I16 other"] },
          { name: "Mul", returns: "I16", params: ["I16 other"] },
          { name: "Div", returns: "I16", params: ["I16 other"] },
          { name: "Mod", returns: "I16", params: ["I16 other"] },
          { name: "Square", returns: "I16", params: [] },
          { name: "IsEven", returns: "B8", params: [] },
          { name: "IsOdd", returns: "B8", params: [] },
          { name: "Equals", returns: "B8", params: ["I16 other"] },
          { name: "LessThan", returns: "B8", params: ["I16 other"] },
          { name: "GreaterThan", returns: "B8", params: ["I16 other"] },
          { name: "Compare", returns: "I16", params: ["I16 other"] },
          { name: "AbsDiff", returns: "I16", params: ["I16 other"] },
          { name: "MinWith", returns: "I16", params: ["I16 other"] },
          { name: "MaxWith", returns: "I16", params: ["I16 other"] },
          { name: "Clamp", returns: "I16", params: ["I16 lo", "I16 hi"] },
          { name: "Between", returns: "B8", params: ["I16 lo", "I16 hi"] },
          { name: "GcdWith", returns: "I16", params: ["I16 other"] },
        ],
      },
      {
        module: "float",
        className: "Float",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["F16 val"] },
          { name: "GetValue", returns: "F16", params: [] },
          { name: "IsPositive", returns: "B8", params: [] },
          { name: "IsNegative", returns: "B8", params: [] },
          { name: "IsZero", returns: "B8", params: [] },
          { name: "Abs", returns: "F16", params: [] },
          { name: "Negate", returns: "F16", params: [] },
          { name: "Add", returns: "F16", params: ["F16 other"] },
          { name: "Sub", returns: "F16", params: ["F16 other"] },
          { name: "Mul", returns: "F16", params: ["F16 other"] },
          { name: "Div", returns: "F16", params: ["F16 other"] },
          { name: "Equals", returns: "B8", params: ["F16 other"] },
          { name: "GreaterThan", returns: "B8", params: ["F16 other"] },
          { name: "LessThan", returns: "B8", params: ["F16 other"] },
          { name: "GreaterOrEqual", returns: "B8", params: ["F16 other"] },
          { name: "LessOrEqual", returns: "B8", params: ["F16 other"] },
          { name: "MinWith", returns: "F16", params: ["F16 other"] },
          { name: "MaxWith", returns: "F16", params: ["F16 other"] },
          { name: "Clamp", returns: "F16", params: ["F16 lo", "F16 hi"] },
        ],
      },
      {
        module: "bool",
        className: "Bool",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["B8 val"] },
          { name: "GetValue", returns: "B8", params: [] },
          { name: "Not", returns: "B8", params: [] },
          { name: "IsTrue", returns: "B8", params: [] },
          { name: "IsFalse", returns: "B8", params: [] },
          { name: "And", returns: "B8", params: ["Bool other"] },
          { name: "Or", returns: "B8", params: ["Bool other"] },
          { name: "Xor", returns: "B8", params: ["Bool other"] },
          { name: "Nand", returns: "B8", params: ["Bool other"] },
          { name: "Nor", returns: "B8", params: ["Bool other"] },
          { name: "Implies", returns: "B8", params: ["Bool other"] },
          { name: "ToInt", returns: "I16", params: [] },
          { name: "Equals", returns: "B8", params: ["Bool other"] },
        ],
      },
      {
        module: "char",
        className: "Char",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["U8 val"] },
          { name: "GetValue", returns: "U8", params: [] },
          { name: "IsAlpha", returns: "B8", params: [] },
          { name: "IsDigit", returns: "B8", params: [] },
          { name: "IsAlnum", returns: "B8", params: [] },
          { name: "IsHexDigit", returns: "B8", params: [] },
          { name: "IsUpper", returns: "B8", params: [] },
          { name: "IsLower", returns: "B8", params: [] },
          { name: "IsSpace", returns: "B8", params: [] },
          { name: "IsWhitespace", returns: "B8", params: [] },
          { name: "IsAscii", returns: "B8", params: [] },
          { name: "IsControl", returns: "B8", params: [] },
          { name: "IsPrintable", returns: "B8", params: [] },
          { name: "ToUpper", returns: "U8", params: [] },
          { name: "ToLower", returns: "U8", params: [] },
          { name: "ToInt", returns: "I16", params: [] },
          { name: "HexValue", returns: "I16", params: [] },
          { name: "Equals", returns: "B8", params: ["U8 other"] },
        ],
      },
      {
        module: "string",
        className: "String",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["Ptr<U8> value"] },
          { name: "GetPtr", returns: "Ptr<U8>", params: [] },
          { name: "GetLen", returns: "I16", params: [] },
          { name: "IsEmpty", returns: "B8", params: [] },
          { name: "CharAt", returns: "U8", params: ["I16 index"] },
          { name: "First", returns: "U8", params: [] },
          { name: "Last", returns: "U8", params: [] },
          { name: "Equals", returns: "B8", params: ["String other"] },
          { name: "StartsWith", returns: "B8", params: ["String prefix"] },
          { name: "EndsWith", returns: "B8", params: ["String suffix"] },
          { name: "Contains", returns: "B8", params: ["U8 ch"] },
          { name: "Count", returns: "I16", params: ["U8 ch"] },
          { name: "IndexOf", returns: "I16", params: ["U8 ch"] },
          { name: "IndexOfFrom", returns: "I16", params: ["U8 ch", "I16 start"] },
          { name: "LastIndexOf", returns: "I16", params: ["U8 ch"] },
          { name: "CopyTo", returns: "I16", params: ["Ptr<U8> dest", "I16 maxLen"] },
        ],
      },
      {
        module: "array",
        className: "Array",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["I16 cap"] },
          { name: "OnFree", returns: "U0", params: [] },
          { name: "GetLength", returns: "I16", params: [] },
          { name: "Get", returns: "T", params: ["I16 index"] },
          { name: "At", returns: "Ptr<T>", params: ["I16 index"] },
          { name: "Capacity", returns: "I16", params: [] },
          { name: "Remaining", returns: "I16", params: [] },
          { name: "Set", returns: "U0", params: ["I16 index", "T value"] },
          { name: "Push", returns: "U0", params: ["T value"] },
          { name: "TryPush", returns: "B8", params: ["T value"] },
          { name: "Pop", returns: "T", params: [] },
          { name: "TryPop", returns: "B8", params: ["Ptr<T> dest"] },
          { name: "IsEmpty", returns: "B8", params: [] },
          { name: "IsFull", returns: "B8", params: [] },
          { name: "First", returns: "T", params: [] },
          { name: "Last", returns: "T", params: [] },
          { name: "Contains", returns: "B8", params: ["T value"] },
          { name: "Count", returns: "I16", params: ["T value"] },
          { name: "IndexOf", returns: "I16", params: ["T value"] },
          { name: "LastIndexOf", returns: "I16", params: ["T value"] },
          { name: "Fill", returns: "U0", params: ["T value"] },
          { name: "Clear", returns: "U0", params: [] },
          { name: "Swap", returns: "U0", params: ["I16 a", "I16 b"] },
          { name: "Reverse", returns: "U0", params: [] },
          { name: "Insert", returns: "B8", params: ["I16 index", "T value"] },
          { name: "RemoveAt", returns: "B8", params: ["I16 index"] },
        ],
      },
      {
        module: "matrix",
        className: "Matrix",
        methods: [
          { name: "OnAlloc", returns: "U0", params: ["I16 r", "I16 c"] },
          { name: "OnFree", returns: "U0", params: [] },
          { name: "GetRows", returns: "I16", params: [] },
          { name: "GetCols", returns: "I16", params: [] },
          { name: "Get", returns: "I16", params: ["I16 row", "I16 col"] },
          { name: "Set", returns: "U0", params: ["I16 row", "I16 col", "I16 value"] },
          { name: "Size", returns: "I16", params: [] },
          { name: "IsSquare", returns: "B8", params: [] },
          { name: "Fill", returns: "U0", params: ["I16 value"] },
          { name: "Sum", returns: "I16", params: [] },
          { name: "MulWith", returns: "Matrix", params: ["Ref<Matrix> other"] },
          { name: "Trace", returns: "I16", params: [] },
          { name: "AddScalar", returns: "U0", params: ["I16 value"] },
          { name: "Scale", returns: "U0", params: ["I16 factor"] },
        ],
      },
    ];

    expect(index.stdlibDirectory()).toBe(resolve(root, "stdlib"));
    for (const expected of mathFunctions) {
      expectCallable("math", expected);
      expectImport(expected.name, ["stdlib"], "math");
    }
    // Reductions over an Array<I16> are module functions of stdlib::types::array (PROMPT 3.3).
    for (const name of ["Min", "Max", "Sum"]) {
      expectCallable("array", { name, returns: "I16", params: ["Ref<Array<I16>> values"] });
    }
    for (const expected of classes) {
      const classSymbol = findStdlibSymbol(modulePath(expected.module), "class", expected.className);
      expect(classSymbol, expected.className).toBeDefined();
      expectDocFor(classSymbol!, expected.className);
      expectImport(expected.className, expected.module === "storeable" ? ["stdlib", "core"] : ["stdlib", "types"], expected.module);
      for (const method of expected.methods) {
        expectCallable(expected.module, method, expected.className);
      }
    }
  });

  it("folds import groups and consecutive comment blocks", () => {
    const source = `// first
// second
module app {
    import stdlib::types::{int};
    import stdlib::types::{string};

    // one
    // two
    I16 main() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    const ranges = foldingRanges(state);
    expect(ranges.some((range) => range.kind === "comment" && range.startLine === 0 && range.endLine === 1)).toBe(true);
    expect(ranges.some((range) => range.kind === "comment" && range.startLine === 6 && range.endLine === 7)).toBe(true);
    expect(ranges.some((range) => range.kind === "imports" && range.startLine === 3 && range.endLine === 4)).toBe(true);
  });

  it("builds distinct selection ranges from token to enclosing module", () => {
    const source = `module app {
    I16 main() {
        I16 count = 1;
        ret count;
    }
}`;
    const { state } = fixtureIndex(source);
    const [selection] = selectionRanges(state, [positionAt(source, "count =")]);
    const chain = selectionRangeChain(selection);
    const keys = chain.map((range) => `${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`);
    expect(new Set(keys).size).toBe(chain.length);
    expect(rangeText(source, chain[0]!)).toBe("count");
    expect(chain.some((range) => rangeText(source, range).includes("I16 count = 1;"))).toBe(true);
    expect(chain.at(-1)?.start).toEqual({ line: 0, character: 0 });
    expect(chain.at(-1)?.end).toEqual({ line: 5, character: 1 });
  });

  it("includes braced block levels in selection ranges", () => {
    const source = `module app {
    I16 main() {
        if (true) {
            ret count;
        } else {
            ret 0;
        }
    }
}`;
    const { state } = fixtureIndex(source);
    const [selection] = selectionRanges(state, [positionAt(source, "ret count", "ret ".length)]);
    const texts = selectionRangeChain(selection).map((range) => rangeText(source, range));
    expect(texts).toEqual(expect.arrayContaining([
      "count",
      "ret count;",
      "{\n            ret count;\n        }",
      "if (true) {\n            ret count;\n        } else {\n            ret 0;\n        }",
      "{\n        if (true) {\n            ret count;\n        } else {\n            ret 0;\n        }\n    }",
    ]));
  });

  it("includes type expression nodes in selection ranges", () => {
    const source = `module app {
    alias Word <- Ptr<I16>;

    Ptr<I16> main(Ptr<U8> bytes) {
        ret Cast<Ptr<I16>>(bytes);
    }
}`;
    const { state } = fixtureIndex(source);
    const [aliasSelection] = selectionRanges(state, [positionAt(source, "I16>;")]);
    const aliasTexts = selectionRangeChain(aliasSelection).map((range) => rangeText(source, range));
    expect(aliasTexts).toEqual(expect.arrayContaining(["I16", "Ptr<I16>", "alias Word <- Ptr<I16>;"]));

    const [paramSelection] = selectionRanges(state, [positionAt(source, "U8> bytes")]);
    const paramTexts = selectionRangeChain(paramSelection).map((range) => rangeText(source, range));
    expect(paramTexts).toEqual(expect.arrayContaining(["U8", "Ptr<U8>", "Ptr<U8> bytes"]));
  });

  it("formats documents with a valid full-document range", () => {
    const source = `module app{I16 main(){I16 x=1+2;ret x;}}`;
    const { state } = fixtureIndex(source);
    const [edit] = formatting(state);
    expect(edit?.range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: source.length } });
    expect(edit?.newText).toContain("module app {");
    expect(edit?.newText).toContain("I16 x = 1 + 2;");
    expect(edit?.newText).toContain("ret x;");
  });

  it("respects editor indentation options and preserves the document newline style", () => {
    const source = "module app{\r\nI16 main(){ret 0;}\r\n}";
    const { state } = fixtureIndex(source);
    const [tabs] = formatting(state, undefined, { tabSize: 8, insertSpaces: false });
    expect(tabs?.newText).toContain("\r\n\tI16 main() {\r\n\t\tret 0;\r\n");
    expect(tabs?.newText.replaceAll("\r\n", "")).not.toContain("\n");

    const [twoSpaces] = formatting(state, undefined, { tabSize: 2, insertSpaces: true });
    expect(twoSpaces?.newText).toContain("\r\n  I16 main() {\r\n    ret 0;\r\n");
  });

  it("preserves trailing comments, tag closes, and raw ASM body while formatting", () => {
    const source = `module app {
    class Box {
        [[get,set]] I16 value;

        I16 Run() {
            I16 x=1+2; // keep x
            ASM(
                [[in]] R0 = x;
                [[out]] R1 = x;
            ) {
                MOV R1, R0
                ADD R1, 1
            }
            ret x;
        }
    }
}`;
    const { state } = fixtureIndex(source);
    const [edit] = formatting(state);
    expect(edit?.newText).toContain("[[get, set]] I16 value;");
    expect(edit?.newText).toContain("I16 x = 1 + 2; // keep x");
    expect(edit?.newText).toContain("                MOV R1, R0\n                ADD R1, 1");
    expect(edit?.newText).toContain("            }\n            ret x;");
    expect(edit?.newText).not.toContain("[[get, set ]]");
    expect(edit?.newText).not.toContain("MOV R1, R0 ADD R1, 1");
  });

  it("formats for-loop headers without splitting semicolon clauses", () => {
    const source = `module app{I16 main(){I16 total=0;for(I16 i=0;i<3;i++){total+=i;}ret total;}}`;
    const { state } = fixtureIndex(source);
    const [edit] = formatting(state);
    expect(edit?.newText).toContain("for (I16 i = 0; i < 3; i++) {");
    expect(edit?.newText).toContain("total += i;");
    expect(edit?.newText).not.toContain("for (I16 i = 0;\n");
    expect(edit?.newText).not.toContain("i ++");
  });

  it("formats generic type brackets and prefix unary operators without extra spaces", () => {
    const source = `module app{I16 g;I16 main(){Ptr<I16> p=&g;if(!false){I16 x=*p;ret -x;}ret 0;}}`;
    const { state } = fixtureIndex(source);
    const [edit] = formatting(state);
    expect(edit?.newText).toContain("Ptr<I16> p = &g;");
    expect(edit?.newText).toContain("if (!false) {");
    expect(edit?.newText).toContain("I16 x = *p;");
    expect(edit?.newText).toContain("ret -x;");
    expect(edit?.newText).not.toContain("Ptr < I16 >");
    expect(edit?.newText).not.toContain("& g");
    expect(edit?.newText).not.toContain("* p");
  });

  it("formats type arguments, named arguments and tag lines of the new model (PROMPT 3.10)", () => {
    const source = `module app {
    [[visible]]
    class   Pair< A , B > {
        A x; B y0;
        [[get, set]]
        I16 tagged;
        OnAlloc(A x, B y0) { self.x = x; self.y0 = y0; }
    }
    [[visible]] I16 Two() { ret 2; }
    I16 main() {
        Array < I16 > a = Init< Array< I16 > >( 3 );
        Pair<U8,I16> p = Init< Pair < U8, I16 > >(3, y0 : 4);
        Ptr< Pair<U8, I16> > q = p.Pointer();
        ret SizeOf< Pair<U8,I16> >() + Cast< I16 >(p.x);
    }
}`;
    // A tag list on its own line stays there; one before the declaration stays before it. The file ends with a newline.
    const expected = `module app {
    [[visible]]
    class Pair<A, B> {
        A x;
        B y0;
        [[get, set]]
        I16 tagged;
        OnAlloc(A x, B y0) {
            self.x = x;
            self.y0 = y0;
        }
    }
    [[visible]] I16 Two() {
        ret 2;
    }
    I16 main() {
        Array<I16> a = Init<Array<I16>>(3);
        Pair<U8, I16> p = Init<Pair<U8, I16>>(3, y0: 4);
        Ptr<Pair<U8, I16>> q = p.Pointer();
        ret SizeOf<Pair<U8, I16>>() + Cast<I16>(p.x);
    }
}
`;
    expect(formatSource(source)).toBe(expected);
    expect(formatSource(expected)).toBe(expected);
  });

  it("range-formats only the requested line span", () => {
    const source = `module app {
    I16 main() {
        I16 x=1+2;
        I16 y=3+4;
        ret x+y;
    }
}`;
    const { state } = fixtureIndex(source);
    const [edit] = formatting(state, { start: { line: 2, character: 0 }, end: { line: 2, character: 18 } });
    expect(edit?.range).toEqual({ start: { line: 2, character: 0 }, end: { line: 3, character: 0 } });
    const updated = applyEdit(state.text, edit!);
    expect(updated).toContain("        I16 x = 1 + 2;\n");
    expect(updated).toContain("        I16 y=3+4;\n");
    expect(updated).toContain("        ret x+y;");
  });

  it("range-formats the requested source tokens when earlier formatting shifts lines", () => {
    const source = "module app { I16 first(){ret 1;}\nI16 second() { ret 2; }\n}";
    const { state } = fixtureIndex(source);
    const [edit] = formatting(state, { start: { line: 1, character: 0 }, end: { line: 1, character: 30 } });
    const updated = applyEdit(source, edit!);

    expect(edit?.range).toEqual({ start: { line: 1, character: 0 }, end: { line: 2, character: 0 } });
    expect(updated).toContain("module app { I16 first(){ret 1;}\n");
    expect(updated).toContain("    I16 second() {\n        ret 2;\n    }\n");
    expect(updated).not.toContain("I16 first() {\n");
  });

  it("does not format lexically invalid partial source destructively", () => {
    const source = "module app { I16 main() { ret 0 @ 1; } }";
    const { state } = fixtureIndex(source);

    expect(state.parse.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.lex.unexpectedCharacter");
    expect(formatting(state)).toEqual([]);
  });

  it("formats bundled examples and stdlib idempotently", () => {
    const root = resolve("..", "..");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([root], { requireMainDiagnostic: "off" });
    index.indexWorkspace();
    const unstable = index.allFiles()
      .filter((state) => /[\\/](examples|stdlib)[\\/].*\.vl$/.test(state.path))
      .filter((state) => {
        const [edit] = formatting(state);
        const formatted = edit ? applyEdit(state.text, edit) : state.text;
        const formattedIndex = new WorkspaceIndex(resolve("."));
        formattedIndex.configure([root], { requireMainDiagnostic: "off" });
        const formattedState = formattedIndex.updateOpenDocument(state.uri, formatted);
        return formatting(formattedState).length > 0;
      })
      .map((state) => state.path);
    expect(unstable).toEqual([]);
  });

  it("formats documented Vela code blocks idempotently", () => {
    const root = resolve("..", "..");
    const blocks = [
      ...velaCodeBlocksFromMarkdown(resolve(root, "docs", "language.md")),
      ...velaCodeBlocksFromMarkdown(resolve(root, "docs", "stdlib.md")),
    ];
    const unstable = blocks.filter((block) => {
      const formatted = formatSource(block.source, pathToFileURL(resolve(`${block.label.replace(/[^A-Za-z0-9_-]/gu, "_")}.vl`)).toString());
      const reformatted = formatSource(formatted, pathToFileURL(resolve(`${block.label.replace(/[^A-Za-z0-9_-]/gu, "_")}.formatted.vl`)).toString());
      return formatted !== reformatted;
    }).map((block) => block.label);

    expect(blocks.length).toBeGreaterThan(0);
    expect(unstable).toEqual([]);
  });

  it("offers wildcard completion for import module lists", () => {
    const source = `module app {
    import stdlib::types::{int};

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const moduleItems = completions(index, uri, positionAt(source, "{int", 1));
    expect(moduleItems.map((item) => item.label)).toEqual(expect.arrayContaining(["*", "bool", "int", "string"]));
    expect(moduleItems.find((item) => item.label === "*")?.detail).toBe("Wildcard import all modules in package");
    expect(moduleItems.find((item) => item.label === "int")?.commitCharacters).toEqual([",", "}"]);
    expect(moduleItems.find((item) => item.label === "int")?.sortText).toBe("1_int");
    expect(documentationText(moduleItems.find((item) => item.label === "int")?.documentation)).toContain("workspace or bundled stdlib");
    expect(moduleItems.find((item) => item.label === "*")?.commitCharacters).toEqual(["}"]);

    const packageItems = completions(index, uri, positionAt(source, "types::{"));
    expect(packageItems.some((item) => item.label === "*")).toBe(false);
  });

  it("separates import package segment and module completions from workspace and stdlib", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-import-completion-"));
    try {
      mkdirSync(join(tempRoot, "lib", "math"), { recursive: true });
      mkdirSync(join(tempRoot, "lib", "io"), { recursive: true });
      writeFileSync(join(tempRoot, "lib", "math", "arith.vl"), "module arith { I16 Add(I16 a, I16 b) { ret a + b; } }");
      writeFileSync(join(tempRoot, "lib", "io", "console.vl"), "module console { U0 Flush() { ret; } }");
      writeFileSync(join(tempRoot, "main.vl"), "");
      const source = `module app {
    import lib::math::{arith};
    import stdlib::types::{int};
    import stdlib::{math};

    I16 main() {
        ret 0;
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "main.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      index.updateOpenDocument(uri, source);

      const topPackages = completions(index, uri, positionAt(source, "lib::", "li".length)).map((item) => item.label);
      expect(topPackages).toEqual(expect.arrayContaining(["lib", "stdlib"]));
      expect(topPackages).not.toContain("main");

      const libPackages = completions(index, uri, positionAt(source, "math::{")).map((item) => item.label);
      expect(libPackages).toEqual(expect.arrayContaining(["io", "math"]));
      expect(libPackages).not.toContain("arith");
      expect(libPackages).not.toContain("*");

      const workspaceModules = completions(index, uri, positionAt(source, "{arith", 1));
      expect(workspaceModules.map((item) => item.label)).toEqual(expect.arrayContaining(["*", "arith"]));
      expect(workspaceModules.map((item) => item.label)).not.toContain("io");
      expect(workspaceModules.find((item) => item.label === "arith")?.detail).toBe("Vela import module");
      expect(workspaceModules.find((item) => item.label === "arith")?.commitCharacters).toEqual([",", "}"]);

      const stdlibPackages = completions(index, uri, positionAt(source, "types::{"));
      // A path continues through folders and modules alike (`stdlib::math::{Abs}`, §3.5).
      expect(stdlibPackages.map((item) => item.label)).toEqual(expect.arrayContaining(["core", "types", "math"]));
      expect(stdlibPackages.find((item) => item.label === "math")?.detail).toBe("Vela import module");
      expect(stdlibPackages.find((item) => item.label === "types")?.detail).toBe("Vela import package segment");
      expect(stdlibPackages.find((item) => item.label === "types")?.commitCharacters).toEqual([":"]);

      const stdlibModules = completions(index, uri, positionAt(source, "{math", 1));
      // An import tree item is a module or a folder that continues the tree (`stdlib::{types::{int}, math}`).
      expect(stdlibModules.map((item) => item.label)).toEqual(expect.arrayContaining(["*", "math", "types"]));
      expect(stdlibModules.find((item) => item.label === "types")?.detail).toBe("Vela import package segment");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("offers safe refactors between explicit and wildcard imports", () => {
    const explicit = `module app {
    import stdlib::types::{array, bool, char, float, int, matrix, string};

    I16 main() {
        ret 0;
    }
}`;
    const { index: explicitIndex, state: explicitState } = fixtureIndex(explicit);
    const collapse = codeActions(explicitIndex, explicitState, []).find((item) => item.title === "Convert import list to wildcard stdlib::types::{*}");
    const collapseEdit = collapse?.edit?.changes?.[explicitState.uri]?.[0];
    expect(collapse?.kind).toBe("refactor.rewrite");
    expect(applyEdit(explicitState.text, collapseEdit!)).toContain("    import stdlib::types::{*};");

    const wildcard = `module app {
    import stdlib::types::{*};

    I16 main() {
        ret 0;
    }
}`;
    const { index: wildcardIndex, state: wildcardState } = fixtureIndex(wildcard);
    const expand = codeActions(wildcardIndex, wildcardState, []).find((item) => item.title === "Expand wildcard import stdlib::types::{*}");
    const expandEdit = expand?.edit?.changes?.[wildcardState.uri]?.[0];
    expect(applyEdit(wildcardState.text, expandEdit!)).toContain("    import stdlib::types::{array, bool, char, float, int, matrix, string};");

    const partial = `module app {
    import stdlib::types::{int, string};

    I16 main() {
        ret 0;
    }
}`;
    const { index: partialIndex, state: partialState } = fixtureIndex(partial);
    expect(codeActions(partialIndex, partialState, []).some((item) => item.title === "Convert import list to wildcard stdlib::types::{*}")).toBe(false);
  });

  it("updates explicit imports when a workspace file is renamed", () => {
    const source = `module app {
    import lib::{math, util};

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const oldUri = pathToFileURL(resolve("..", "..", "lib", "math.vl")).toString();
    index.updateOpenDocument(oldUri, `module math {
    I16 Add() {
        ret 1;
    }
}`);
    const edit = fileRenameImportEdit(index, [{
      oldUri,
      newUri: pathToFileURL(resolve("..", "..", "lib", "arith.vl")).toString(),
    }]);
    const updated = applyEdits(state.text, edit?.changes?.[state.uri] ?? []);
    expect(updated).toContain("    import lib::{arith, util};");
    const renamedModule = applyEdits(index.get(oldUri)!.text, edit?.changes?.[oldUri] ?? []);
    expect(renamedModule).toContain("module arith {");

    const movedSource = `module app {
    import lib::{math, util};
    import core::{io};

    I16 main() {
        ret 0;
    }
}`;
    const { index: movedIndex, state: movedState } = fixtureIndex(movedSource);
    const movedEdit = fileRenameImportEdit(movedIndex, [{
      oldUri: pathToFileURL(resolve("..", "..", "lib", "math.vl")).toString(),
      newUri: pathToFileURL(resolve("..", "..", "core", "arith.vl")).toString(),
    }]);
    const movedUpdated = applyEdits(movedState.text, movedEdit?.changes?.[movedState.uri] ?? []);
    expect(movedUpdated).toContain("    import lib::{util};");
    expect(movedUpdated).toContain("    import core::{io, arith};");
    expect(movedUpdated).not.toContain("lib::{math");

    const literalSource = `module app {
    import lib::{maybe};

    I16 main() {
        ret 0;
    }
}`;
    const { index: literalIndex, state: literalState } = fixtureIndex(literalSource);
    const literalOldUri = pathToFileURL(resolve("..", "..", "lib", "maybe.vl")).toString();
    literalIndex.updateOpenDocument(literalOldUri, `module maybe {
    alias Maybe <- Ptr<U0>;
}`);
    const literalEdit = fileRenameImportEdit(literalIndex, [{
      oldUri: literalOldUri,
      newUri: pathToFileURL(resolve("..", "..", "lib", "null.vl")).toString(),
    }]);
    // `null` is a literal, not a module name: the rename leaves the imports and the module alone.
    expect(applyEdits(literalState.text, literalEdit?.changes?.[literalState.uri] ?? [])).toContain("    import lib::{maybe};");
    expect(applyEdits(literalIndex.get(literalOldUri)!.text, literalEdit?.changes?.[literalOldUri] ?? [])).toContain("module maybe {");
  });

  it("creates non-overlapping import edits for a batch of file moves", () => {
    const source = `module app {
    import old::{a, b, keep};

    I16 main() { ret 0; }
}`;
    const { index, state } = fixtureIndex(source);
    const oldRoot = resolve("..", "..", "old");
    const newRoot = resolve("..", "..", "new");
    const edit = fileRenameImportEdit(index, [
      { oldUri: pathToFileURL(join(oldRoot, "a.vl")).toString(), newUri: pathToFileURL(join(newRoot, "a.vl")).toString() },
      { oldUri: pathToFileURL(join(oldRoot, "b.vl")).toString(), newUri: pathToFileURL(join(newRoot, "b.vl")).toString() },
    ]);
    const edits = edit?.changes?.[state.uri] ?? [];

    expect(edits).toHaveLength(1);
    const updated = applyEdits(source, edits);
    expect(updated).toContain("    import old::{keep};");
    expect(updated).toContain("    import new::{a, b};");
  });

  it("removes explicit imports when workspace files are deleted", () => {
    const source = `module app {
    import lib::{math, util, vector};
    import core::{io};

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const deleteEdit = fileDeleteImportEdit(index, [{
      uri: pathToFileURL(resolve("..", "..", "lib", "math.vl")).toString(),
    }]);
    const updated = applyEdits(state.text, deleteEdit?.changes?.[state.uri] ?? []);
    expect(updated).toContain("    import lib::{util, vector};");
    expect(updated).toContain("    import core::{io};");

    const multiDeleteEdit = fileDeleteImportEdit(index, [
      { uri: pathToFileURL(resolve("..", "..", "lib", "math.vl")).toString() },
      { uri: pathToFileURL(resolve("..", "..", "lib", "util.vl")).toString() },
    ]);
    const multiUpdated = applyEdits(state.text, multiDeleteEdit?.changes?.[state.uri] ?? []);
    expect(multiUpdated).toContain("    import lib::{vector};");

    const singleSource = `module app {
    import lib::{math};

    I16 main() {
        ret 0;
    }
}`;
    const { index: singleIndex, state: singleState } = fixtureIndex(singleSource);
    const removeLineEdit = fileDeleteImportEdit(singleIndex, [{
      uri: pathToFileURL(resolve("..", "..", "lib", "math.vl")).toString(),
    }]);
    expect(applyEdits(singleState.text, removeLineEdit?.changes?.[singleState.uri] ?? [])).not.toContain("import lib");
  });

  it("offers quick fixes to import missing workspace symbols", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-import-"));
    try {
      const libDir = join(tempRoot, "lib");
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, "helpers.vl"), `module helpers {
    [[visible]] type Drawable {
        skeleton U0 Draw();
    }

    [[visible]] class Widget {
    }

    [[visible]] I16 Seed = 3;

    [[visible]] I16 Double(I16 value) {
        ret value + value;
    }
}
`);
      const appPath = join(tempRoot, "app.vl");
      const source = `module app {
    class Sprite : Drawable {
    }

    I16 main() {
        Widget w = null;
        ret Double(Seed);
    }
}`;
      writeFileSync(appPath, source);
      const uri = pathToFileURL(appPath).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      const diagnostics = index.lspDiagnostics(state.uri);

      const doubleDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier" && typeof diagnostic.message === "string" && diagnostic.message.includes("'Double'"));
      expect(doubleDiagnostic).toBeDefined();
      const doubleAction = codeActions(index, state, [doubleDiagnostic!]).find((item) => item.title === "Import 'Double' from lib::helpers");
      expect(doubleAction?.diagnostics).toEqual([doubleDiagnostic]);
      // An element is imported by name from its module (§3.5).
      expect(applyEdit(state.text, doubleAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("    import lib::helpers::{Double};\n");

      const widgetDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownType" && typeof diagnostic.message === "string" && diagnostic.message.includes("'Widget'"));
      expect(widgetDiagnostic).toBeDefined();
      const widgetAction = codeActions(index, state, [widgetDiagnostic!]).find((item) => item.title === "Import 'Widget' from lib::helpers");
      expect(widgetAction?.edit?.changes?.[state.uri]?.[0]?.newText).toBe("    import lib::helpers::{Widget};\n");

      const seedDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier" && typeof diagnostic.message === "string" && diagnostic.message.includes("'Seed'"));
      expect(seedDiagnostic).toBeDefined();
      const seedAction = codeActions(index, state, [seedDiagnostic!]).find((item) => item.title === "Import 'Seed' from lib::helpers");
      expect(seedAction?.edit?.changes?.[state.uri]?.[0]?.newText).toBe("    import lib::helpers::{Seed};\n");

      const parentDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownParent" && typeof diagnostic.message === "string" && diagnostic.message.includes("'Drawable'"));
      expect(parentDiagnostic).toBeDefined();
      const parentAction = codeActions(index, state, [parentDiagnostic!]).find((item) => item.title === "Import 'Drawable' from lib::helpers");
      expect(parentAction?.edit?.changes?.[state.uri]?.[0]?.newText).toBe("    import lib::helpers::{Drawable};\n");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("suggests workspace imports only for [[visible]] elements of the file's module", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-multi-import-"));
    try {
      const libDir = join(tempRoot, "lib");
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, "multi.vl"), `module multi {
    [[visible]] I16 Visible() {
        ret 1;
    }

    I16 Hidden() {
        ret 2;
    }
}
`);
      const appPath = join(tempRoot, "app.vl");
      const source = `module app {
    I16 main() {
        ret Hidden();
    }
}`;
      writeFileSync(appPath, source);
      const uri = pathToFileURL(appPath).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.unknownIdentifier" && typeof item.message === "string" && item.message.includes("'Hidden'"));
      expect(diagnostic).toBeDefined();
      const actions = codeActions(index, state, [diagnostic!]);
      expect(actions.some((item) => item.title === "Import 'Hidden' from lib::multi")).toBe(false);
      expect(index.importableElements("Visible", state.uri)).toEqual([["lib", "multi"]]);
      expect(index.importableElements("Hidden", state.uri)).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("merges missing imports into existing same-package import lists", () => {
    // Bool is a prelude name (§3.5); an element of an already imported module is merged instead.
    const source = `module app {
    import stdlib::math::{Abs};

    I16 main() {
        ret Clamp(Abs(1), 0, 2);
    }
}`;
    const { index, state } = workspaceFixtureIndex(source);
    const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.unknownIdentifier" && typeof item.message === "string" && item.message.includes("'Clamp'"));
    expect(diagnostic).toBeDefined();
    const action = codeActions(index, state, [diagnostic!]).find((item) => item.title === "Import 'Clamp' from stdlib::math");
    const edit = action?.edit?.changes?.[state.uri]?.[0];
    // The import tree is rewritten with the element added (`import a::{x}` becomes `import a::{x, Y}`).
    expect(edit?.newText).toBe("import stdlib::math::{Abs, Clamp};");
    const updated = applyEdit(state.text, edit!);
    expect(updated).toContain("    import stdlib::math::{Abs, Clamp};");
    expect(updated).not.toContain("import stdlib::math::{Clamp};");
  });

  it("sorts imports without changing line indentation", () => {
    const source = `module app {
    import stdlib::types::{string};
    import stdlib::types::{int};

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const sort = codeActions(index, state, []).find((item) => item.title === "Sort imports");
    const edits = sort?.edit?.changes?.[state.uri] ?? [];
    const organized = applyEdits(state.text, edits);
    expect(organized).toContain("    import stdlib::types::{int};\n    import stdlib::types::{string};");
    expect(organized).not.toContain("        import stdlib");

    const unsortedModules = `module app {
    import stdlib::types::{string, int};

    I16 main() {
        ret 0;
    }
}`;
    const { index: moduleIndex, state: moduleState } = fixtureIndex(unsortedModules);
    const moduleSort = codeActions(moduleIndex, moduleState, []).find((item) => item.title === "Sort imports");
    const moduleOrganized = applyEdits(moduleState.text, moduleSort?.edit?.changes?.[moduleState.uri] ?? []);
    expect(moduleOrganized).toContain("    import stdlib::types::{int, string};");
  });

  it("removes unused explicit import modules", () => {
    // An import binds the module name: `int` is used through `int::Int`.
    const source = `module app {
    import stdlib::types::{int, string};

    I16 main() {
        int::Int value = 1;
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const removeString = codeActions(index, state, []).find((item) => item.title === "Remove unused import 'string'");
    expect(removeString?.kind).toBe("source.organizeImports");
    const removeStringEdit = removeString?.edit?.changes?.[state.uri]?.[0];
    const withoutString = applyEdit(state.text, removeStringEdit!);
    expect(withoutString).toContain("    import stdlib::types::{int};");
    expect(withoutString).toContain("int::Int value");
    expect(codeActions(index, state, []).some((item) => item.title === "Remove unused import 'int'")).toBe(false);

    const onlyUnused = `module app {
    import stdlib::types::{string};

    I16 main() {
        ret 0;
    }
}`;
    const { index: onlyIndex, state: onlyState } = fixtureIndex(onlyUnused);
    const removeOnly = codeActions(onlyIndex, onlyState, []).find((item) => item.title === "Remove unused import 'string'");
    const removeOnlyEdit = removeOnly?.edit?.changes?.[onlyState.uri]?.[0];
    const withoutImport = applyEdit(onlyState.text, removeOnlyEdit!);
    expect(withoutImport).not.toContain("import stdlib::types::{string};");
    expect(withoutImport).toContain("    I16 main()");
  });

  it("removes unused wildcard imports only when no covered exports are referenced", () => {
    const unused = `module app {
    import stdlib::types::{*};

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(unused);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const removeWildcard = codeActions(index, state, []).find((item) => item.title === "Remove unused import stdlib::types::{*}");
    expect(removeWildcard?.kind).toBe("source.organizeImports");
    const withoutWildcard = applyEdit(state.text, removeWildcard?.edit?.changes?.[state.uri]?.[0]!);
    expect(withoutWildcard).not.toContain("import stdlib::types::{*};");
    expect(withoutWildcard).toContain("    I16 main()");

    const used = `module app {
    import stdlib::types::{*};

    I16 main() {
        int::Int value = 1;
        ret value.GetValue();
    }
}`;
    const { index: usedIndex, state: usedState } = fixtureIndex(used);
    expect(usedState.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    expect(codeActions(usedIndex, usedState, []).some((item) => item.title === "Remove unused import stdlib::types::{*}")).toBe(false);
  });

  it("scopes unused import removal to the module that owns the import", () => {
    const source = `module first {
    import stdlib::types::{int};

    I16 first() {
        ret 0;
    }
}

module second {
    import stdlib::types::{int};

    I16 main() {
        int::Int value = 7;
        ret value.GetValue();
    }
}`;
    const { index, state } = workspaceFixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const remove = codeActions(index, state, []).find((item) => item.title === "Remove unused import 'int'");
    const updated = applyEdit(state.text, remove?.edit?.changes?.[state.uri]?.[0]!);
    expect(updated).toContain("module first {\n\n    I16 first()");
    expect(updated).toContain("module second {\n    import stdlib::types::{int};");
  });

  it("resolves type definitions for aliases, interfaces, and class-typed values", () => {
    const source = `module app {
    alias Word <- I16;

    type Drawable {
        skeleton U0 Draw();
    }

    class Sprite : Drawable {
        U0 Draw() {
            ret;
        }
    }

    I16 main() {
        Word w = 0;
        Sprite s;
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const [aliasTarget] = typeDefinition(index, uri, positionAt(source, "Word w"));
    expect(aliasTarget?.range.start.line).toBe(positionAt(source, "Word <-").line);

    const [typeTarget] = typeDefinition(index, uri, positionAt(source, "Drawable {"));
    expect(typeTarget?.range.start.line).toBe(positionAt(source, "Drawable {\n        skeleton").line);

    const [classTarget] = typeDefinition(index, uri, positionAt(source, "s;\n        ret"));
    expect(classTarget?.range.start.line).toBe(positionAt(source, "Sprite :").line);
    const spriteReferenceLines = references(index, uri, positionAt(source, "Sprite :"), true).map((location) => location.range.start.line);
    expect(spriteReferenceLines).toContain(positionAt(source, "Sprite :").line);
    expect(spriteReferenceLines).toContain(positionAt(source, "Sprite s").line);

    const shadowSource = `module app {
    import stdlib::types::{int};

    I16 main() {
        I16 Int = 0;
        ret Int;
    }
}`;
    const shadow = workspaceFixtureIndex(shadowSource);
    expect(shadow.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    expect(typeDefinition(shadow.index, shadow.uri, positionAt(shadowSource, "ret Int", "ret ".length))).toEqual([]);

    const scopedSource = `module first {
    class Hidden {
    }
}

module second {
    I16 main() {
        Hidden value;
        ret 0;
    }
}`;
    const scoped = fixtureIndex(scopedSource);
    expect(scoped.index.lspDiagnostics(scoped.uri).some((diagnostic) => diagnostic.code === "vela.sem.unknownType")).toBe(true);
    expect(typeDefinition(scoped.index, scoped.uri, positionAt(scopedSource, "Hidden value"))).toEqual([]);

    const initScopedSource = `module first {
    class Hidden {
        OnAlloc(I16 secret) {
        }
    }
}

module second {
    I16 main() {
        Init<Hidden>();
        ret 0;
    }
}`;
    const initScoped = fixtureIndex(initScopedSource);
    // Init's type argument is a type: an invisible class is an unknown type, as the compiler says.
    const initHidden = initScoped.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1);
    expect(initHidden.map((diagnostic) => [diagnostic.code, diagnostic.message, diagnostic.range.start.line])).toEqual([["vela.sem.unknownType", "unknown type 'Hidden'", 10]]);
    const hiddenInitPosition = positionAt(initScopedSource, "Init<Hidden>(", "Init<Hidden>(".length);
    expect(completions(initScoped.index, initScoped.uri, hiddenInitPosition).some((item) => item.label === "secret")).toBe(false);
    expect(signatureHelp(initScoped.index, initScoped.uri, hiddenInitPosition)).toBeNull();
  });

  it("does not inherit members or skeleton requirements from invisible parents", () => {
    const source = `module first {
    type HiddenShape {
        skeleton I16 Draw();
    }

    class HiddenBase {
        I16 Leak() {
            ret 1;
        }
    }
}

module second {
    class Child : HiddenShape {
    }

    class Other : HiddenBase {
    }

    I16 main() {
        Other other;
        ret other.Leak();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    expect(diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.unknownParent")).toHaveLength(2);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.missingSkeleton")).toBe(false);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier" && typeof diagnostic.message === "string" && diagnostic.message.includes("method 'Leak'"))).toBe(true);
    expect(definition(index, uri, positionAt(source, "Leak();"))).toEqual([]);
    const [other] = prepareTypeHierarchy(index, uri, positionAt(source, "Other :"));
    // Only the implicit root remains (§3.6: Storeable is the root of every class).
    expect(supertypes(index, other!).map((item) => item.name)).toEqual(["Storeable"]);
    const [hiddenBase] = prepareTypeHierarchy(index, uri, positionAt(source, "HiddenBase {"));
    expect(subtypes(index, hiddenBase!).map((item) => item.name)).not.toContain("Other");
  });

  it("uses the visible imported parent when hidden workspace classes share its name", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-parent-visibility-"));
    try {
      const hiddenSource = `module hidden {
    class Base {
        I16 HiddenOnly() {
            ret 1;
        }
    }

    class HiddenChild : Base {
        I16 taken;
    }
}
`;
      const hiddenPath = join(tempRoot, "aaa-hidden.vl");
      writeFileSync(hiddenPath, hiddenSource);
      const libDir = join(tempRoot, "lib");
      mkdirSync(libDir, { recursive: true });
      const baseSource = `module base {
    [[visible]] class Base {
        I16 value;

        [[visible]] I16 VisibleOnly() {
            ret 2;
        }
    }
}
`;
      const basePath = join(libDir, "base.vl");
      writeFileSync(basePath, baseSource);
      const source = `module app {
    import lib::base::{Base};

    class Child : Base {
    }

    I16 main() {
        Child child;
        ret child.VisibleOnly();
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      const memberLabels = completions(index, uri, positionAt(source, "child.", "child.".length)).map((item) => item.label);
      expect(memberLabels).toContain("VisibleOnly");
      expect(memberLabels).not.toContain("HiddenOnly");

      const [child] = prepareTypeHierarchy(index, uri, positionAt(source, "Child :"));
      const [parent] = supertypes(index, child!);
      expect(parent?.name).toBe("Base");
      expect(parent?.uri.replaceAll("\\", "/")).toContain("/lib/base.vl");

      const hiddenUri = pathToFileURL(hiddenPath).toString();
      const baseUri = pathToFileURL(basePath).toString();
      const [hiddenBase] = prepareTypeHierarchy(index, hiddenUri, positionAt(hiddenSource, "Base {"));
      const [visibleBase] = prepareTypeHierarchy(index, baseUri, positionAt(baseSource, "Base {"));
      expect(subtypes(index, hiddenBase!).map((item) => item.name)).not.toContain("Child");
      expect(subtypes(index, visibleBase!).map((item) => item.name)).toContain("Child");
      expect(implementation(index, hiddenUri, positionAt(hiddenSource, "Base {")).map((location) => location.uri)).not.toContain(uri);
      expect(implementation(index, baseUri, positionAt(baseSource, "Base {")).map((location) => location.uri)).toContain(uri);
      expect(signatureHelp(index, uri, positionAt(source, "VisibleOnly(", "VisibleOnly(".length))?.signatures[0]?.label).toBe("I16 Base.VisibleOnly()");
      const baseHover = hover(index, baseUri, positionAt(baseSource, "Base {"))?.contents as { value?: string } | undefined;
      expect(baseHover?.value).toContain("VisibleOnly");
      expect(baseHover?.value).not.toContain("HiddenOnly");
      const fieldRename = rename(index, { textDocument: { uri: baseUri }, position: positionAt(baseSource, "value;"), newName: "taken" });
      expect(applyEdit(baseSource, fieldRename.changes?.[baseUri]?.[0]!)).toContain("I16 taken;");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("uses the visible imported type when hidden workspace types share its name", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-type-visibility-"));
    try {
      const hiddenSource = `module hidden {
    type Shape {
        skeleton U0 Draw();
    }

    class HiddenSprite : Shape {
        U0 Draw() {
            ret;
        }
    }
}
`;
      const hiddenPath = join(tempRoot, "aaa-hidden.vl");
      writeFileSync(hiddenPath, hiddenSource);
      const libDir = join(tempRoot, "lib");
      mkdirSync(libDir, { recursive: true });
      const shapeSource = `module shape {
    [[visible]] type Shape {
        skeleton U0 Draw();
    }
}
`;
      const shapePath = join(libDir, "shape.vl");
      writeFileSync(shapePath, shapeSource);
      const source = `module app {
    import lib::shape::{Shape};

    class Sprite : Shape {
        U0 Draw() {
            ret;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      const hiddenUri = pathToFileURL(hiddenPath).toString();
      const shapeUri = pathToFileURL(shapePath).toString();
      const [hiddenShape] = prepareTypeHierarchy(index, hiddenUri, positionAt(hiddenSource, "Shape {"));
      const [visibleShape] = prepareTypeHierarchy(index, shapeUri, positionAt(shapeSource, "Shape {"));
      expect(subtypes(index, hiddenShape!).map((item) => item.name)).not.toContain("Sprite");
      expect(subtypes(index, visibleShape!).map((item) => item.name)).toContain("Sprite");
      expect(implementation(index, hiddenUri, positionAt(hiddenSource, "skeleton U0 Draw", "skeleton U0 ".length)).map((location) => location.uri)).not.toContain(uri);
      expect(implementation(index, shapeUri, positionAt(shapeSource, "skeleton U0 Draw", "skeleton U0 ".length)).map((location) => location.uri)).toContain(uri);
      const [drawDeclaration] = declaration(index, uri, positionAt(source, "Draw() {\n            ret;"));
      expect(drawDeclaration?.uri).toBe(shapeUri);
      expect(rangeText(shapeSource, drawDeclaration!.range)).toBe("Draw");
      const skeletonRename = rename(index, { textDocument: { uri: shapeUri }, position: positionAt(shapeSource, "skeleton U0 Draw", "skeleton U0 ".length), newName: "Render" });
      expect(Object.keys(skeletonRename.changes ?? {})).not.toContain(hiddenUri);
      expect(applyEdits(shapeSource, skeletonRename.changes?.[shapeUri] ?? [])).toContain("skeleton U0 Render();");
      expect(applyEdits(source, skeletonRename.changes?.[uri] ?? [])).toContain("U0 Render() {");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves self and bare field references inside methods", () => {
    const source = `module app {
    class Box {
        I16 value;

        I16 Read() {
            self.value = value + self.value;
            ret value;
        }
    }

    I16 main() {
        Box b;
        ret b.Read();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const selfPosition = positionAt(source, "self.value");
    const [selfDefinition] = definition(index, uri, selfPosition);
    expect(selfDefinition?.range.start.line).toBe(positionAt(source, "Box {").line);
    const [selfType] = typeDefinition(index, uri, selfPosition);
    expect(selfType?.range.start.line).toBe(positionAt(source, "Box {").line);
    expect(prepareRename(index, uri, selfPosition)).toBeNull();

    const fieldPosition = positionAt(source, "ret value", "ret ".length);
    const [fieldDefinition] = definition(index, uri, fieldPosition);
    expect(fieldDefinition?.range.start.line).toBe(positionAt(source, "value;").line);
    const fieldReferences = references(index, uri, fieldPosition, true)
      .map((location) => rangeText(source, location.range))
      .filter((text) => text === "value");
    expect(fieldReferences).toHaveLength(5);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);
    const selfToken = tokens.find((token) => token.line === selfPosition.line && token.character === selfPosition.character);
    expect(selfToken).toBeUndefined();
    const retValueToken = tokens.find((token) => token.line === fieldPosition.line && token.character === fieldPosition.character);
    expect(retValueToken).toMatchObject({ text: "value", tokenType: "property" });

    const thisSource = source.replace("self.value;\n            ret value;", "this.value;\n            ret value;");
    const thisFixture = fixtureIndex(thisSource);
    expect(thisFixture.index.lspDiagnostics(thisFixture.state.uri).some((diagnostic) =>
      diagnostic.code === "vela.sem.unsupportedReceiverName"
      && typeof diagnostic.message === "string"
      && diagnostic.message.includes("'this'"))).toBe(true);
  });

  it("marks document highlight reads and writes for locals, fields, and ASM bindings", () => {
    const source = `module app {
    class Box {
        I16 value;

        I16 Read() {
            I16 x = 1;
            x = x + 1;
            value = x;
            self.value = value + x;
            ASM(
                [[in]] R0 = x;
                [[out]] R1 = x;
            ) {
                MOV R1, R0
            }
            ret x;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const localHighlights = highlights(index, uri, positionAt(source, "ret x", "ret ".length));
    const localWriteRanges = localHighlights
      .filter((highlight) => highlight.kind === DocumentHighlightKind.Write)
      .map((highlight) => rangeText(source, highlight.range));
    expect(localHighlights.filter((highlight) => highlight.kind === DocumentHighlightKind.Read)).toHaveLength(6);
    expect(localWriteRanges).toEqual(["x", "x"]);
    expect(rangeText(source, localHighlights.find((highlight) => highlight.range.start.line === positionAt(source, "I16 x").line)!.range)).toBe("x");

    const fieldHighlights = highlights(index, uri, positionAt(source, "self.value", "self.".length));
    const fieldWriteLines = fieldHighlights
      .filter((highlight) => highlight.kind === DocumentHighlightKind.Write)
      .map((highlight) => highlight.range.start.line)
      .sort((a, b) => a - b);
    expect(fieldHighlights.filter((highlight) => highlight.kind === DocumentHighlightKind.Read)).toHaveLength(2);
    expect(fieldWriteLines).toEqual([
      positionAt(source, "value = x").line,
      positionAt(source, "self.value").line,
    ]);
  });

  it("keeps field references distinct from shadowing parameters during rename", () => {
    const source = `module app {
    class Box {
        I16 value;

        I16 Read(I16 value) {
            self.value = self.value;
            value = value + 1;
            ret value;
        }
    }

    I16 main() {
        Box b;
        ret b.Read(0);
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const fieldPosition = positionAt(source, "self.value", "self.".length);
    const paramPosition = positionAt(source, "I16 value)", "I16 ".length);
    const [fieldDefinition] = definition(index, uri, fieldPosition);
    const [paramDefinition] = definition(index, uri, positionAt(source, "ret value", "ret ".length));
    expect(fieldDefinition?.range.start.line).toBe(positionAt(source, "value;").line);
    expect(paramDefinition?.range.start.line).toBe(positionAt(source, "I16 value)").line);

    const fieldEdit = rename(index, { textDocument: { uri }, position: fieldPosition, newName: "count" });
    const fieldUpdated = applyEdits(source, fieldEdit.changes?.[uri] ?? []);
    expect(fieldUpdated).toContain("I16 count;");
    expect(fieldUpdated).toContain("self.count = self.count;");
    expect(fieldUpdated).toContain("I16 Read(I16 value)");
    expect(fieldUpdated).toContain("ret value;");

    const paramEdit = rename(index, { textDocument: { uri }, position: paramPosition, newName: "amount" });
    const paramUpdated = applyEdits(source, paramEdit.changes?.[uri] ?? []);
    expect(paramUpdated).toContain("I16 value;");
    expect(paramUpdated).toContain("self.value = self.value;");
    expect(paramUpdated).toContain("I16 Read(I16 amount)");
    expect(paramUpdated).toContain("amount = amount + 1;");
    expect(paramUpdated).toContain("ret amount;");
  });

  it("allows safe scoped renames and rejects renames that would capture existing references", () => {
    const source = `module app {
    I16 main() {
        I16 outer = 1;
        if (true) {
            I16 inner = 2;
            Print(outer);
            Print(inner);
        }
        if (false) {
            I16 sibling = 3;
            Print(sibling);
        }
        ret outer;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const siblingEdit = rename(index, {
      textDocument: { uri },
      position: positionAt(source, "I16 sibling", "I16 ".length),
      newName: "inner",
    });
    const siblingUpdated = applyEdits(source, siblingEdit.changes?.[uri] ?? []);
    expect(siblingUpdated).toContain("I16 inner = 3;");
    expect(siblingUpdated).toContain("Print(inner);\n        }\n        ret outer;");

    const capturedInner = rename(index, {
      textDocument: { uri },
      position: positionAt(source, "I16 inner", "I16 ".length),
      newName: "outer",
    });
    expect(capturedInner).toEqual({});

    const safeSource = source.replace("            Print(outer);\n", "");
    const safe = fixtureIndex(safeSource);
    const safeEdit = rename(safe.index, {
      textDocument: { uri: safe.uri },
      position: positionAt(safeSource, "I16 inner", "I16 ".length),
      newName: "outer",
    });
    const safeUpdated = applyEdits(safeSource, safeEdit.changes?.[safe.uri] ?? []);
    expect(safeUpdated).toContain("I16 outer = 2;");
    expect(safeUpdated).toContain("Print(outer);");
  });

  it("finds implementations for type declarations and class bases", () => {
    const source = `module app {
    type Drawable {
        skeleton U0 Draw();
    }

    class Base {
        I16 Value() {
            ret 1;
        }
    }

    class Sprite : Drawable {
        U0 Draw() {
            ret;
        }
    }

    class Child : Base {
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const typeImpls = implementation(index, uri, positionAt(source, "Drawable {")).map((location) => location.range.start.line);
    expect(typeImpls).toContain(positionAt(source, "Sprite :").line);
    const skeletonImpls = implementation(index, uri, positionAt(source, "skeleton U0 Draw", "skeleton U0 ".length)).map((location) => location.range.start.line);
    expect(skeletonImpls).toContain(positionAt(source, "Draw() {\n            ret;").line);
    const classImpls = implementation(index, uri, positionAt(source, "Base {")).map((location) => location.range.start.line);
    expect(classImpls).toContain(positionAt(source, "Child :").line);
  });

  it("resolves method declarations to overridden parents and skeletons", () => {
    const source = `module app {
    type Drawable {
        skeleton U0 Draw();
    }

    class Base {
        I16 Value() {
            ret 1;
        }
    }

    class Child : Base {
        I16 Value() {
            ret 2;
        }
    }

    class Sprite : Drawable {
        U0 Draw() {
            ret;
        }
    }

    I16 main() {
        Child c;
        Sprite s;
        c.Value();
        s.Draw();
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const childValue = positionAt(source, "Value() {\n            ret 2");
    const [valueDeclaration] = declaration(index, uri, childValue);
    expect(valueDeclaration?.range.start.line).toBe(positionAt(source, "Value() {\n            ret 1").line);
    const [valueDefinition] = definition(index, uri, childValue);
    expect(valueDefinition?.range.start.line).toBe(childValue.line);

    const spriteDraw = positionAt(source, "Draw() {\n            ret;");
    const [drawDeclaration] = declaration(index, uri, spriteDraw);
    expect(drawDeclaration?.range.start.line).toBe(positionAt(source, "skeleton U0 Draw").line);

    const drawCall = positionAt(source, "s.Draw", "s.".length);
    const [callDeclaration] = declaration(index, uri, drawCall);
    expect(callDeclaration?.range.start.line).toBe(positionAt(source, "skeleton U0 Draw").line);

    const skeletonDraw = positionAt(source, "skeleton U0 Draw", "skeleton U0 ".length);
    const [skeletonDefinition] = definition(index, uri, skeletonDraw);
    expect(skeletonDefinition?.range.start.line).toBe(skeletonDraw.line);
    const skeletonHover = hover(index, uri, skeletonDraw)?.contents as { value?: string } | undefined;
    expect(skeletonHover?.value).toContain("U0 Draw()");
    const skeletonToken = decodedSemanticTokens(source, semanticTokens(state).data)
      .find((token) => token.line === skeletonDraw.line && token.character === skeletonDraw.character);
    expect(skeletonToken).toMatchObject({ text: "Draw", tokenType: "method" });
    expect(skeletonToken?.tokenModifiers).toEqual(expect.arrayContaining(["declaration", "definition"]));
    const familyReferenceLines = references(index, uri, skeletonDraw, true)
      .map((location) => location.range.start.line)
      .sort((a, b) => a - b);
    expect(familyReferenceLines).toEqual([skeletonDraw.line, spriteDraw.line, drawCall.line].sort((a, b) => a - b));
    const familyHighlightLines = highlights(index, uri, drawCall)
      .map((highlight) => highlight.range.start.line)
      .sort((a, b) => a - b);
    expect(familyHighlightLines).toEqual([skeletonDraw.line, spriteDraw.line, drawCall.line].sort((a, b) => a - b));

    expect(prepareRename(index, uri, skeletonDraw)).toMatchObject({ placeholder: "Draw" });
    const skeletonRename = applyEdits(source, rename(index, { textDocument: { uri }, position: skeletonDraw, newName: "Render" }).changes?.[uri] ?? []);
    expect(skeletonRename).toContain("skeleton U0 Render();");
    expect(skeletonRename).toContain("U0 Render() {\n            ret;");
    expect(skeletonRename).toContain("s.Render();");

    const implementationRename = applyEdits(source, rename(index, { textDocument: { uri }, position: spriteDraw, newName: "Paint" }).changes?.[uri] ?? []);
    expect(implementationRename).toContain("skeleton U0 Paint();");
    expect(implementationRename).toContain("U0 Paint() {\n            ret;");
    expect(implementationRename).toContain("s.Paint();");
  });

  it("renames tagged fields together with generated accessor calls", () => {
    const source = `module app {
    class Box {
        [[get, set]] I16 value;
    }

    I16 main() {
        Box box;
        box.SetValue(2);
        ret box.GetValue();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(prepareRename(index, uri, positionAt(source, "value;"))).toMatchObject({ placeholder: "value" });
    const edit = rename(index, { textDocument: { uri }, position: positionAt(source, "value;"), newName: "amount" });
    const renamed = applyEdits(state.text, edit.changes?.[uri] ?? []);
    expect(renamed).toContain("[[get, set]] I16 amount;");
    expect(renamed).toContain("box.SetAmount(2);");
    expect(renamed).toContain("ret box.GetAmount();");
    expect(renamed).not.toContain("GetValue");
    expect(renamed).not.toContain("SetValue");

    const getPosition = positionAt(source, "GetValue");
    const accessorPrepare = prepareRename(index, uri, getPosition) as { range: { start: { line: number; character: number }; end: { line: number; character: number } }; placeholder: string } | null;
    expect(accessorPrepare?.placeholder).toBe("GetValue");
    expect(rangeText(source, accessorPrepare!.range)).toBe("GetValue");
    const accessorEdit = rename(index, { textDocument: { uri }, position: getPosition, newName: "GetAmount" });
    const accessorRenamed = applyEdits(state.text, accessorEdit.changes?.[uri] ?? []);
    expect(accessorRenamed).toContain("[[get, set]] I16 amount;");
    expect(accessorRenamed).toContain("box.SetAmount(2);");
    expect(accessorRenamed).toContain("ret box.GetAmount();");
    expect(rename(index, { textDocument: { uri }, position: getPosition, newName: "FetchAmount" })).toEqual({});
    // `null`, `true` and `false` are literals (PROMPT 3.6): no field can take those names.
    for (const newName of ["GetNull", "GetTrue", "GetFalse"]) {
      expect(rename(index, { textDocument: { uri }, position: getPosition, newName }), newName).toEqual({});
    }
  });

  it("renames generated accessors for the selected class when hidden classes share its name", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-accessor-visibility-"));
    try {
      const hiddenSource = `module hidden {
    class Box {
        [[get, set]] I16 value;
    }

    I16 hiddenUse() {
        Box box;
        box.SetValue(1);
        ret box.GetValue();
    }
}
`;
      const hiddenPath = join(tempRoot, "aaa-hidden.vl");
      writeFileSync(hiddenPath, hiddenSource);

      const source = `module app {
    class Box {
        [[get, set]] I16 value;
    }

    I16 main() {
        Box box;
        box.SetValue(2);
        ret box.GetValue();
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      const hiddenUri = pathToFileURL(hiddenPath).toString();
      const edit = rename(index, { textDocument: { uri }, position: positionAt(source, "value;"), newName: "amount" });
      expect(Object.keys(edit.changes ?? {})).not.toContain(hiddenUri);
      const renamed = applyEdits(state.text, edit.changes?.[uri] ?? []);
      expect(renamed).toContain("[[get, set]] I16 amount;");
      expect(renamed).toContain("box.SetAmount(2);");
      expect(renamed).toContain("ret box.GetAmount();");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("builds an imported class with its implicit Storeable hierarchy", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-transitive-storeable-"));
    const libraryDir = join(tempRoot, "lib");
    const boxPath = join(libraryDir, "box.vl");
    const appPath = join(tempRoot, "app.vl");
    const appUri = pathToFileURL(appPath).toString();
    const appSource = `module app {
    import lib::box::{Box};

    I16 main() {
        Box box = Init<Box>();
        I16 size = box.GetSize();
        ret size;
    }
}`;
    try {
      mkdirSync(libraryDir, { recursive: true });
      writeFileSync(boxPath, `module box {
    [[visible]] class Box {
        OnAlloc() {}
    }
}`);
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const state = index.updateOpenDocument(appUri, appSource, 1);

      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      const target = definition(index, appUri, positionAt(appSource, "GetSize"))[0];
      expect(target?.uri).toContain("storeable.vl");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves transitive base members without exposing the base name lexically", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-transitive-base-"));
    const libraryDir = join(tempRoot, "lib");
    const basePath = join(libraryDir, "base.vl");
    const childPath = join(libraryDir, "child.vl");
    const appPath = join(tempRoot, "app.vl");
    const appUri = pathToFileURL(appPath).toString();
    const baseUri = pathToFileURL(basePath).toString();
    const baseSource = `module base {
    [[visible]] class Base {
        [[visible]] I16 Inherited() {
            ret 7;
        }
    }
}`;
    const appSource = `module app {
    import lib::child::{Child, MakeBase};

    I16 main() {
        Child child = Init<Child>();
        I16 inherited = child.Inherited();
        ret inherited + MakeBase().Inherited();
    }
}`;
    try {
      mkdirSync(libraryDir, { recursive: true });
      writeFileSync(basePath, baseSource);
      writeFileSync(childPath, `module child {
    import lib::base::{Base};

    [[visible]] class Child : Base {
        OnAlloc() {}
    }

    [[visible]] Base MakeBase() {
        Base base;
        ret base;
    }
}`);
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const state = index.updateOpenDocument(appUri, appSource, 1);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      const target = definition(index, appUri, positionAt(appSource, "Inherited"))[0];
      expect(target?.uri).toBe(pathToFileURL(basePath).toString());

      const hiddenBaseSource = appSource.replace(
        "I16 inherited = child.Inherited();",
        "Base leaked;\n        I16 inherited = child.Inherited();",
      );
      const hiddenBaseState = index.updateOpenDocument(appUri, hiddenBaseSource, 2);
      expect(hiddenBaseState.analysis.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "vela.sem.unknownType", message: expect.stringContaining("'Base'") }),
      ]));
      expect(hiddenBaseState.analysis.diagnostics).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "vela.sem.unknownMethod", message: expect.stringContaining("'Inherited'") }),
      ]));
      expect(index.visibleSymbols(appUri).some((symbol) => symbol.name === "Base" && !symbol.defaultLibrary)).toBe(false);

      index.updateOpenDocument(baseUri, baseSource.replace("Inherited()", "Inherited(I16 value)"), 2);
      expect(index.get(appUri)?.analysis.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "vela.sem.arity", message: expect.stringContaining("Inherited expects 1 argument") }),
      ]));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps same-named functions apart across an a-to-b-to-c import closure", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-transitive-collision-"));
    const libraryDir = join(tempRoot, "lib");
    const bPath = join(libraryDir, "b.vl");
    const cPath = join(libraryDir, "c.vl");
    const appPath = join(tempRoot, "a.vl");
    const appUri = pathToFileURL(appPath).toString();
    // Modules are namespaces (§3.5): b::collide and c::collide are different functions.
    const appSource = `module a {
    import lib::{b::{collide}, c};

    I16 main() {
        ret collide() + c::collide();
    }
}

module mirror {
    import lib::b::{collide};

    I16 useCollision() {
        ret collide();
    }
}`;
    try {
      mkdirSync(libraryDir, { recursive: true });
      writeFileSync(cPath, "module c { [[visible]] I16 collide() { ret 1; } }");
      writeFileSync(bPath, "module b { import lib::{c}; [[visible]] I16 collide() { ret 2; } }");
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const state = index.updateOpenDocument(appUri, appSource, 1);
      const codes = state.analysis.diagnostics.map((diagnostic) => diagnostic.code);

      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      expect(codes).not.toContain("vela.sem.includedTopLevelCollision");
      expect(codes).not.toContain("vela.sem.flatAssemblyCollision");
      expect(definition(index, appUri, positionAt(appSource, "collide() +"))[0]?.uri).toBe(pathToFileURL(bPath).toString());
      expect(definition(index, appUri, positionAt(appSource, "c::collide", "c::".length))[0]?.uri).toBe(pathToFileURL(cPath).toString());
      expect(definition(index, appUri, positionAt(appSource, "ret collide();", "ret ".length))[0]?.uri).toBe(pathToFileURL(bPath).toString());
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("deduplicates a shared dependency in a diamond import graph", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-import-diamond-"));
    const libraryDir = join(tempRoot, "lib");
    const appPath = join(tempRoot, "app.vl");
    const appUri = pathToFileURL(appPath).toString();
    const appSource = `module app {
    import lib::{b::{MakeB}, d::{MakeD}};

    I16 main() {
        ret MakeB().GetSize() + MakeD().GetSize();
    }
}`;
    try {
      mkdirSync(libraryDir, { recursive: true });
      writeFileSync(join(libraryDir, "c.vl"), "module c { [[visible]] class Common { OnAlloc() {} } }");
      writeFileSync(join(libraryDir, "b.vl"), "module b { import lib::c::{Common}; [[visible]] Common MakeB() { Common value; ret value; } }");
      writeFileSync(join(libraryDir, "d.vl"), "module d { import lib::c::{Common}; [[visible]] Common MakeD() { Common value; ret value; } }");
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const state = index.updateOpenDocument(appUri, appSource, 1);
      const codes = state.analysis.diagnostics.map((diagnostic) => diagnostic.code);

      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      expect(codes).not.toContain("vela.sem.includedTopLevelCollision");
      expect(codes).not.toContain("vela.sem.flatAssemblyCollision");
      expect(index.visibleSymbols(appUri).some((symbol) => symbol.name === "Common" && !symbol.defaultLibrary)).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("analyzes a module in an import cycle as the module its importers load", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-cycle-self-"));
    const pkgDir = join(tempRoot, "pkg");
    const appPath = join(tempRoot, "main.vl");
    const bPath = join(pkgDir, "b.vl");
    const appSource = "module app { import pkg::{a, b}; I16 main() { a::A x = Init<a::A>(); ret b::Read(x.Reference()); } }";
    const bSource = "module b { import pkg::{a}; [[visible]] class B { [[visible]] I16 Value() { ret 1; } } [[visible]] I16 Read(Ref<a::A> x) { Ref<B> up = x; ret up.Value(); } }";
    try {
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, "a.vl"), "module a { import pkg::{b}; [[visible]] class A : b::B { [[visible]] I16 Value() { ret 7; } } }");
      writeFileSync(bPath, bSource);
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const appUri = pathToFileURL(appPath).toString();
      const bUri = pathToFileURL(bPath).toString();
      index.updateOpenDocument(appUri, appSource, 1);
      index.updateOpenDocument(bUri, bSource, 1);
      // a::A extends this very b::B, so the upcast in b is valid; the importer sees no error from b.
      expect(index.diagnostics(bUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      expect(index.diagnostics(appUri).filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("accepts circular imports between modules", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-import-cycle-"));
    const libraryDir = join(tempRoot, "lib");
    const appPath = join(libraryDir, "a.vl");
    const appUri = pathToFileURL(appPath).toString();
    const bPath = join(libraryDir, "b.vl");
    // Imports may form any cycle (§3.3); only cycles between declarations are errors.
    const appSource = "module a { import lib::b::{FromB}; [[visible]] I16 One() { ret 1; } I16 main() { ret FromB(); } }";
    try {
      mkdirSync(libraryDir, { recursive: true });
      writeFileSync(appPath, appSource);
      writeFileSync(bPath, "module b { import lib::a::{One}; [[visible]] I16 FromB() { ret One(); } }");

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const state = index.updateOpenDocument(appUri, appSource, 1);

      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      expect(state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain("vela.import.circular");
      expect(definition(index, appUri, positionAt(appSource, "FromB();"))[0]?.uri).toBe(pathToFileURL(bPath).toString());
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("treats same-kind duplicate imported declarations at different ranges as collisions", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-import-duplicate-range-"));
    const libraryDir = join(tempRoot, "lib");
    const appPath = join(tempRoot, "app.vl");
    const appUri = pathToFileURL(appPath).toString();
    const duplicatePath = join(libraryDir, "duplicate.vl");
    const duplicateUri = pathToFileURL(duplicatePath).toString();
    const appSource = "module app { import lib::duplicate::{same}; I16 main() { ret same(); } }";
    const duplicateSource = "module duplicate { [[visible]] I16 same() { ret 1; } [[visible]] I16 same() { ret 2; } }";
    try {
      mkdirSync(libraryDir, { recursive: true });
      writeFileSync(duplicatePath, duplicateSource);
      writeFileSync(appPath, appSource);

      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      const state = index.updateOpenDocument(appUri, appSource, 1);
      const codes = state.analysis.diagnostics.map((diagnostic) => diagnostic.code);
      // The compiler reports the collision in the declaring module, at the second declaration.
      const duplicate = index.updateOpenDocument(duplicateUri, duplicateSource, 1);
      const collisions = duplicate.analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.duplicateTopLevel");

      expect(collisions).toHaveLength(1);
      expect(collisions[0]?.message).toBe("duplicate top-level declaration 'same'");
      expect(collisions[0]?.range.start.offset).toBe(duplicateSource.lastIndexOf("same"));
      expect(codes).not.toContain("vela.sem.includedTopLevelCollision");
      expect(codes).not.toContain("vela.sem.flatAssemblyCollision");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("accepts declarations that share a name with Storeable, its assembly labels or another module's declarations", () => {
    // Modules are namespaces and labels carry the module path (§3.5), so the compiler accepts all four programs.
    const topLevelCollision = `module app {
    I16 Storeable() {
        ret 1;
    }

    class Box {
        OnAlloc() {}
    }

    I16 main() {
        ret 0;
    }
}`;
    const topLevel = fixtureIndex(topLevelCollision);
    expect(topLevel.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const assemblyCollision = `module app {
    I16 Storeable_OnFree() {
        ret 1;
    }

    class Box {
        OnAlloc() {}
    }

    I16 main() {
        ret 0;
    }
}`;
    const assembly = fixtureIndex(assemblyCollision);
    expect(assembly.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const crossModuleTopLevel = `module first {
    I16 helper() {
        ret 1;
    }
}

module second {
    I16 helper() {
        ret 2;
    }

    I16 main() {
        ret helper();
    }
}`;
    const crossModule = fixtureIndex(crossModuleTopLevel);
    expect(crossModule.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const crossModuleAssembly = `module first {
    class Box {
        OnAlloc() {}
    }
}

module second {
    I16 Box_OnFree() {
        ret 1;
    }

    I16 main() {
        ret 0;
    }
}`;
    const crossModuleAsm = fixtureIndex(crossModuleAssembly);
    expect(crossModuleAsm.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
  });

  it("rejects rename edits that would collide in the target scope", () => {
    const source = `module app {
    class Box {
        I16 value;
        I16 other;

        I16 Read() {
            ret value;
        }
    }

    class Base {
        I16 inherited;
    }

    class Child : Base {
        I16 childOnly;
    }

    I16 helper() {
        ret 1;
    }

    I16 Box_Process() {
        ret 2;
    }

    I16 main() {
        I16 count = helper();
        I16 total = count;
        ret total;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const modulePosition = positionAt(source, "module app", "module ".length);
    // PROMPT 3.7: a file's top module is refused with the reason (its name is the file's).
    const refusal = "The module of a file has the name of the file: rename the file instead.";
    expect(() => prepareRename(index, uri, modulePosition)).toThrow(refusal);
    expect(() => rename(index, { textDocument: { uri }, position: modulePosition, newName: "renamed" })).toThrow(refusal);
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "main" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "Box_Read" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "Box_OnFree" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "Storeable" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "Storeable_OnFree" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "Box {"), newName: "main" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "space" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "__helper" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "Read() {"), newName: "Process" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "value;"), newName: "other" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "childOnly;"), newName: "inherited" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "inherited;"), newName: "childOnly" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "count ="), newName: "total" })).toEqual({});
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "count ="), newName: "if" })).toEqual({});
    // Print is a prelude function, not a keyword: a local may shadow it (compiler-verified) where no call needs it.
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "count ="), newName: "Print" }).changes?.[uri]?.map((edit) => edit.newText)).toEqual(["Print", "Print"]);
    // A local named I16 hides the type from the next declaration (compiler: "unknown type 'I16'").
    expect(rename(index, { textDocument: { uri }, position: positionAt(source, "count ="), newName: "I16" })).toEqual({});
    // `null`, `true` and `false` are literals (PROMPT 3.6), never names.
    for (const newName of ["null", "true", "false"]) {
      expect(rename(index, { textDocument: { uri }, position: positionAt(source, "count ="), newName }), newName).toEqual({});
    }

    const validRename = rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "calculate" });
    const edits = validRename.changes?.[uri] ?? [];
    const renamed = applyEdits(state.text, edits);
    expect(renamed).toContain("I16 calculate()");
    expect(renamed).toContain("I16 count = calculate();");
  });

  it("rejects flat assembly rename collisions when hidden types share a class name", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-assembly-visibility-"));
    try {
      writeFileSync(join(tempRoot, "aaa-hidden.vl"), `module hidden {
    type Box {
        skeleton I16 Read();
    }
}
`);
      const source = `module app {
    class Box {
        I16 Read() {
            ret 1;
        }
    }

    I16 helper() {
        ret 2;
    }

    I16 main() {
        Box box;
        ret box.Read();
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      expect(rename(index, { textDocument: { uri }, position: positionAt(source, "helper() {"), newName: "Box_Read" })).toEqual({});
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("offers quick fixes to rename reserved or conflicting declarations", () => {
    const reservedSource = `module app {
    I16 __helper() {
        ret 1;
    }

    I16 main() {
        ret __helper();
    }
}`;
    const { index: reservedIndex, state: reservedState } = fixtureIndex(reservedSource);
    const reserved = reservedIndex.lspDiagnostics(reservedState.uri).find((diagnostic) => diagnostic.code === "vela.sem.reservedName");
    expect(reserved).toBeDefined();
    const reservedAction = codeActions(reservedIndex, reservedState, [reserved!]).find((item) => item.title === "Rename '__helper' to 'helper'");
    const reservedText = applyEdits(reservedState.text, reservedAction?.edit?.changes?.[reservedState.uri] ?? []);
    expect(reservedText).toContain("I16 helper()");
    expect(reservedText).toContain("ret helper();");

    const duplicateSource = `module app {
    I16 helper() {
        ret 1;
    }

    I16 helper() {
        ret 2;
    }

    I16 main() {
        ret helper();
    }
}`;
    const { index: duplicateIndex, state: duplicateState } = fixtureIndex(duplicateSource);
    const duplicate = duplicateIndex.lspDiagnostics(duplicateState.uri).find((diagnostic) => diagnostic.code === "vela.sem.duplicateTopLevel");
    expect(duplicate).toBeDefined();
    const duplicateAction = codeActions(duplicateIndex, duplicateState, [duplicate!]).find((item) => item.title === "Rename 'helper' to 'helper2'");
    const duplicateText = applyEdits(duplicateState.text, duplicateAction?.edit?.changes?.[duplicateState.uri] ?? []);
    expect(duplicateText).toContain("I16 helper2() {\n        ret 2;");
  });

  it("reports related information for duplicate parameters", () => {
    const source = `module app {
    I16 helper(I16 value, I16 value) {
        ret value;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const duplicate = index.lspDiagnostics(state.uri).find((diagnostic) => diagnostic.code === "vela.sem.duplicateParameter");
    expect(duplicate).toBeDefined();
    expect(duplicate?.relatedInformation?.[0]?.message).toBe("previous parameter");
    expect(duplicate?.relatedInformation?.[0]?.location.range.start.character).toBeLessThan(duplicate!.range.start.character);
  });

  it("reports related information for duplicate members and locals", () => {
    const source = `module app {
    type Shape {
        skeleton U0 Draw();
        skeleton U0 Draw();
    }

    class Base {
        I16 inherited;
    }

    class Box : Base {
        I16 inherited;
        I16 value;
        I16 value;

        I16 Run() {
            ret 1;
        }

        I16 Run() {
            ret 2;
        }
    }

    I16 helper() {
        I16 local;
        I16 local;
        ret local;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    expect(diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.duplicateTypeMethod")?.relatedInformation?.[0]?.message).toBe("previous type method");
    expect(diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.inheritedFieldDuplicate")?.relatedInformation?.[0]?.message).toBe("inherited field");
    expect(diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.duplicateField")?.relatedInformation?.[0]?.message).toBe("previous field");
    expect(diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.duplicateMethod")?.relatedInformation?.[0]?.message).toBe("previous method");
    expect(diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.duplicateLocal")?.relatedInformation?.[0]?.message).toBe("previous declaration in this scope");
  });

  it("reports related information for tag-generated method collisions", () => {
    const source = `module app {
    class Box {
        [[get]] I16 value;

        I16 GetValue() {
            ret value;
        }
    }
}`;
    const { index, state } = fixtureIndex(source);
    const collision = index.lspDiagnostics(state.uri).find((diagnostic) => diagnostic.code === "vela.sem.tagMethodCollision");
    expect(collision).toBeDefined();
    expect(collision?.relatedInformation?.[0]?.message).toBe("explicit method");
  });

  it("reports unknown field tags at the precise tag range", () => {
    const source = `module app {
    class Box {
        [[get, exposed]] I16 value;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.unknownTag");
    expect(diagnostic?.message).toContain("exposed");
    expect(source.slice(lspPositionToOffset(source, diagnostic!.range.start), lspPositionToOffset(source, diagnostic!.range.end))).toBe("exposed");
  });

  it("does not add same-type compatibility noise for out-of-range integer literals", () => {
    const source = `module app {
    class Box {
        OnAlloc(I16 value) {
        }
    }

    I16 global = -32769;

    U0 Take(I16 value) {
        ret;
    }

    I16 main() {
        I16 local = 0;
        local = -32769;
        Take(-32769);
        Box box = Init<Box>(value: -32769);
        ret -32769;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    expect(diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.integerOutOfRange")).toHaveLength(5);
    expect(diagnostics.some((diagnostic) => [
      "vela.sem.incompatibleInitializer",
      "vela.sem.incompatibleAssignment",
      "vela.sem.incompatibleReturn",
      "vela.sem.argumentType",
      "vela.sem.initArgType",
    ].includes(String(diagnostic.code)))).toBe(false);
  });

  it("reports each out-of-range literal exactly once", () => {
    const cases = [
      { source: "module app { U16 value = 65536; }", code: "vela.sem.integerOutOfRange" },
      { source: "module app { U8 value = '€'; }", code: "vela.sem.charOutOfRange" },
      { source: "module app { I16 value = -32769; }", code: "vela.sem.integerOutOfRange" },
    ] as const;

    for (const { source, code } of cases) {
      const { state } = fixtureIndex(source);
      const errors = state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1);
      expect(errors, source).toHaveLength(1);
      expect(errors[0]?.code, source).toBe(code);
    }
  });

  it("enforces static global initializer rules", () => {
    const source = `module app {
    I16 dynamic = 1 + 2;
    Ptr<U8> text = "Hi";
    Ptr<I16> ptr = null;
    U8 letter = 'A';
    F16 ratio = 1.5;

    I16 main() {
        ret letter;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    const dynamicInitializers = diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.dynamicGlobalInitializer");
    expect(dynamicInitializers).toHaveLength(2);
    expect(dynamicInitializers.map((diagnostic) => rangeText(source, diagnostic.range))).toEqual(["1 + 2", "\"Hi\""]);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.incompatibleInitializer")).toBe(false);
    expect(diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.voidStorage")).toBe(false);
  });

  it("rejects address-of for locals that shadow addressable fields", () => {
    const source = `module app {
    class Box {
        I16 value;

        I16 Read() {
            I16 value = 1;
            Ptr<I16> localPointer = &value;
            Ptr<I16> fieldPointer = &self.value;
            ret value;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    const localAddress = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.addressOfLocal");
    expect(localAddress).toBeDefined();
    expect(rangeText(source, localAddress!.range)).toBe("&value");
    expect(diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.addressOfNonAddressable")).toEqual([]);
  });

  // Bool is an ordinary box class of B8 (PROMPT 3.6): a B8 autoboxes into it, a pointer or an integer
  // does not, and a condition takes the B8 itself. Each verdict, text and position is the compiler's.
  it("treats stdlib Bool as an ordinary box class of B8", () => {
    const accepted = `module app {
    import stdlib::types::bool::{Bool};

    U0 Take(Bool flag) {
        ret;
    }

    I16 main() {
        Bool flag = true;
        Bool other = Init<Bool>(val: false);
        flag = other;
        Take(false);
        if (flag.GetValue() && true) {
            ret 1;
        }
        ret 0;
    }
}`;
    const ok = fixtureIndex(accepted);
    expect(ok.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const rejections: [string, string, string, number, number][] = [
      ["Bool flag = true;", "Bool flag = null;", "cannot initialise Bool from Ptr<U0>", 9, 21],
      ["Bool flag = true;", "Bool flag = 1;", "cannot initialise Bool from I16", 9, 21],
      ["flag = other;", "flag = 1;", "cannot assign I16 to Bool", 11, 16],
      ["Take(false);", "Take(null);", "argument 1 of Take expects Bool, got Ptr<U0>", 12, 14],
      ["if (flag.GetValue() && true)", "if (flag)", "condition must be B8, got Bool", 13, 13],
    ];
    for (const [from, to, message, line, column] of rejections) {
      const rejected = fixtureIndex(accepted.replace(from, to));
      const first = rejected.state.analysis.diagnostics.find((diagnostic) => diagnostic.severity === 1);
      expect(first && [first.message, first.range.start.line, first.range.start.column], to).toEqual([message, line, column]);
    }
  });

  it("suggests close matches for unknown type and parent diagnostics", () => {
    const source = `module app {
    type Drawable {
        skeleton U0 Draw();
    }

    class Widget {
        I16 Value() {
            ret 0;
        }
    }

    alias Word <- I16;

    class Sprite : Drawble {
        U0 Draw() {
            ret;
        }
    }

    I16 main() {
        Widgit item;
        Wrod count = 1;
        ret count;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    const parent = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownParent");
    expect(parent?.message).toContain("did you mean 'Drawable'?");
    const widget = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownType" && typeof diagnostic.message === "string" && diagnostic.message.includes("'Widgit'"));
    expect(widget?.message).toContain("did you mean 'Widget'?");
    const word = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownType" && typeof diagnostic.message === "string" && diagnostic.message.includes("'Wrod'"));
    expect(word?.message).toContain("did you mean 'Word'?");
  });

  it("shows inferred hover types for operators and non-numeric literals", () => {
    const source = `module app {
    I16 main() {
        Ptr<U0> p = null;
        if (true && false) {
        }
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    // `&&` yields the primitive B8 (PROMPT 3.6).
    const boolHover = hover(index, uri, positionAt(source, "&&"))?.contents as { value?: string } | undefined;
    expect(boolHover?.value).toBe("`B8`");
    const trueHover = hover(index, uri, positionAt(source, "true"))?.contents as { value?: string } | undefined;
    expect(trueHover?.value).toBe("`B8`");
    const nullHover = hover(index, uri, positionAt(source, "null"))?.contents as { value?: string } | undefined;
    expect(nullHover?.value).toContain("Ptr<U0>");
  });

  it("shows class hover details for fields, methods, size, and layout", () => {
    const source = `module app {
    class Box {
        I16 value;

        I16 Read() {
            ret value;
        }
    }

    I16 main() {
        Box b;
        ret b.Read();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const classHover = hover(index, uri, positionAt(source, "Box {"))?.contents as { value?: string } | undefined;
    expect(classHover?.value).toContain("class Box");
    expect(classHover?.value).toContain("size");
    expect(classHover?.value).toContain("field I16 value");
    expect(classHover?.value).toContain("offset");
    expect(classHover?.value).toContain("I16 Read()");
    expect(classHover?.value).toContain("vtable slot");
  });

  it("classifies semantic tokens from the symbol at each identifier reference", () => {
    const source = `module app {
    class Box {
        I16 Inc(I16 amount) {
            ret amount;
        }
    }

    I16 main() {
        Box b;
        ret b.Inc(1);
    }
}`;
    const { state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);
    const incPosition = positionAt(source, "b.Inc", "b.".length);
    const incCall = tokens.find((token) => token.line === incPosition.line && token.character === incPosition.character);
    expect(incCall).toMatchObject({ text: "Inc", tokenType: "method" });

    const amountPosition = positionAt(source, "ret amount", "ret ".length);
    const amountRef = tokens.find((token) => token.line === amountPosition.line && token.character === amountPosition.character);
    expect(amountRef).toMatchObject({ text: "amount", tokenType: "parameter" });
    const incDefinition = tokens.find((token) => token.text === "Inc" && token.line === positionAt(source, "Inc(I16").line);
    expect(incDefinition?.tokenModifiers).toEqual(expect.arrayContaining(["declaration", "definition"]));
  });

  it("classifies module, import, and alias semantic tokens precisely", () => {
    const source = `module app {
    import stdlib::types::{int};
    alias Word <- I16;

    I16 main() {
        Word value = 0;
        Ptr<U0> raw = null;
        if (true) {
        }
        ret value;
    }
}`;
    const { index, state } = workspaceFixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);

    const appPosition = positionAt(source, "app {");
    expect(tokens.find((token) => token.line === appPosition.line && token.character === appPosition.character)).toMatchObject({ text: "app", tokenType: "namespace" });

    for (const text of ["stdlib", "types", "int"]) {
      const position = positionAt(source, text);
      const token = tokens.find((item) => item.line === position.line && item.character === position.character);
      expect(token).toMatchObject({ text, tokenType: "namespace" });
      expect(token?.tokenModifiers).toEqual(expect.arrayContaining(["readonly", "defaultLibrary"]));
    }

    const aliasDecl = positionAt(source, "Word <-");
    const aliasUse = positionAt(source, "Word value");
    expect(tokens.find((token) => token.line === aliasDecl.line && token.character === aliasDecl.character)).toMatchObject({ text: "Word", tokenType: "type" });
    expect(tokens.find((token) => token.line === aliasUse.line && token.character === aliasUse.character)).toMatchObject({ text: "Word", tokenType: "type" });

    // `null`, `true` and `false` are literals (PROMPT 3.6): the grammar colours them, no semantic token does.
    for (const literal of ["null", "true"]) {
      const position = positionAt(source, literal);
      expect(tokens.find((token) => token.line === position.line && token.character === position.character), literal).toBeUndefined();
    }
    // The prelude's primitives are default-library types.
    const primitivePosition = positionAt(source, "I16;");
    expect(tokens.find((token) => token.line === primitivePosition.line && token.character === primitivePosition.character)).toMatchObject({ text: "I16", tokenType: "type", tokenModifiers: expect.arrayContaining(["readonly", "defaultLibrary"]) });

    const intState = index.allFiles().find((file) => file.path.replaceAll("\\", "/").endsWith("stdlib/types/int.vl"));
    expect(intState).toBeDefined();
    const intTokens = decodedSemanticTokens(intState!.text, semanticTokens(intState!).data);
    const intModulePosition = positionAt(intState!.text, "module int", "module ".length);
    const intModule = intTokens.find((token) => token.line === intModulePosition.line && token.character === intModulePosition.character);
    expect(intModule).toMatchObject({ text: "int", tokenType: "namespace" });
    expect(intModule?.tokenModifiers).toEqual(expect.arrayContaining(["readonly", "defaultLibrary"]));
  });

  it("classifies compound, postfix, address-of, and alias-arrow tokens as operators", () => {
    const source = `module app {
    alias Word <- I16;
    I16 global = 0;

    I16 main() {
        I16 count = 1;
        count += 2;
        count++;
        Ptr<I16> pointer = &global;
        ret count;
    }
}`;
    const { state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);
    for (const [text, position] of [
      ["<-", positionAt(source, "<-")],
      ["+=", positionAt(source, "+=")],
      ["++", positionAt(source, "++")],
      ["&", positionAt(source, "&global")],
    ] as const) {
      expect(state.parse.allTokens.some((token) => token.lexeme === text && token.range.start.line === position.line + 1)).toBe(true);
      expect(tokens.find((token) => token.line === position.line && token.character === position.character)).toBeUndefined();
    }
  });

  it("limits range semantic tokens to the requested character span", () => {
    const source = `module app {
    I16 one = 1; I16 two = 2;
}`;
    const { state } = fixtureIndex(source);
    const start = positionAt(source, "one =");
    const tokens = decodedSemanticTokens(source, semanticTokens(state, {
      start,
      end: { line: start.line, character: start.character + "one".length },
    }).data);
    expect(tokens.map((token) => token.text)).toEqual(["one"]);
  });

  it("marks stdlib semantic tokens as readonly default library symbols", () => {
    const source = `module app {
    import stdlib::types::int::{Int};

    I16 main() {
        Int value = 1;
        ret value.GetValue();
    }
}`;
    const { state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);
    const intPosition = positionAt(source, "Int value");
    const intToken = tokens.find((token) => token.line === intPosition.line && token.character === intPosition.character);
    expect(intToken).toMatchObject({ text: "Int", tokenType: "class" });
    expect(intToken?.tokenModifiers).toEqual(expect.arrayContaining(["readonly", "defaultLibrary"]));

    const methodPosition = positionAt(source, "GetValue");
    const methodToken = tokens.find((token) => token.line === methodPosition.line && token.character === methodPosition.character);
    expect(methodToken).toMatchObject({ text: "GetValue", tokenType: "method" });
    expect(methodToken?.tokenModifiers).toEqual(expect.arrayContaining(["readonly", "defaultLibrary"]));
  });

  it("classifies ASM binding registers as enum members", () => {
    const source = `module app {
    class Box {
        [[get, visible]] I16 value;
    }

    I16 main() {
        I16 input = 1;
        I16 output = 0;
        ASM(
            [[in]] R0 = input;
            [[out]] R1 = output;
        ) {
start:
            MOV R1, R0
            MOV R10, V2
            MOV PC, R14
            B start
        }
        ret output;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);
    for (const register of ["R0", "R1"]) {
      const position = positionAt(source, `${register} =`);
      const token = tokens.find((item) => item.line === position.line && item.character === position.character);
      expect(token).toMatchObject({ text: register, tokenType: "enumMember" });
    }
    const bodyRegisterPosition = positionAt(source, "R1, R0", "R1, ".length);
    expect(tokens.find((item) => item.line === bodyRegisterPosition.line && item.character === bodyRegisterPosition.character)).toMatchObject({ text: "R0", tokenType: "enumMember" });
    expect((hover(index, uri, bodyRegisterPosition)?.contents as { value?: string } | undefined)?.value).toContain("ASM register");
    for (const [text, position] of [
      ["R10", positionAt(source, "R10, V2")],
      ["PC", positionAt(source, "PC, R14")],
      ["R14", positionAt(source, "PC, R14", "PC, ".length)],
    ] as const) {
      expect(tokens.find((item) => item.line === position.line && item.character === position.character)).toMatchObject({ text, tokenType: "enumMember" });
    }
    const immediatePosition = positionAt(source, "V2");
    expect(tokens.find((item) => item.line === immediatePosition.line && item.character === immediatePosition.character)).toMatchObject({ text: "V2", tokenType: "number" });
    const instructionPosition = positionAt(source, "MOV R1");
    expect(tokens.find((item) => item.line === instructionPosition.line && item.character === instructionPosition.character)).toMatchObject({ text: "MOV", tokenType: "macro" });
    expect((hover(index, uri, instructionPosition)?.contents as { value?: string } | undefined)?.value).toContain("ASM instruction mnemonic");
    const labelDefinitionPosition = positionAt(source, "start:");
    const labelDefinition = tokens.find((item) => item.line === labelDefinitionPosition.line && item.character === labelDefinitionPosition.character);
    expect(labelDefinition).toMatchObject({ text: "start", tokenType: "function" });
    expect(labelDefinition?.tokenModifiers).toContain("declaration");
    expect(labelDefinition?.tokenModifiers).toContain("definition");
    expect((hover(index, uri, labelDefinitionPosition)?.contents as { value?: string } | undefined)?.value).toContain("ASM label definition");
    const labelReferencePosition = positionAt(source, "B start", "B ".length);
    expect(tokens.find((item) => item.line === labelReferencePosition.line && item.character === labelReferencePosition.character)).toMatchObject({ text: "start", tokenType: "function" });
    expect((hover(index, uri, labelReferencePosition)?.contents as { value?: string } | undefined)?.value).toContain("ASM branch target");
    const tagPositions = [
      ["get", positionAt(source, "[[get", 2)],
      ["visible", positionAt(source, "visible")],
      ["in", positionAt(source, "[[in", 2)],
      ["out", positionAt(source, "[[out", 2)],
    ] as const;
    for (const [tag, position] of tagPositions) {
      const token = tokens.find((item) => item.line === position.line && item.character === position.character);
      expect(token).toMatchObject({ text: tag, tokenType: "enumMember" });
    }
  });

  it("classifies only valid hash-prefixed ASM shift amounts as numbers", () => {
    const source = `module app {
    I16 main() {
        ASM() {
            LSL R0, R1, #5
            LSR R2, # V+5
            MOV R3, #6
            # not a comment
        }
        ret 0;
    }
}`;
    const { state } = fixtureIndex(source);
    const tokens = decodedSemanticTokens(source, semanticTokens(state).data);

    for (const needle of ["#5", "# V+5"] as const) {
      const position = positionAt(source, needle);
      expect(state.parse.allTokens.find((token) => token.range.start.offset === source.indexOf(needle))).toMatchObject({
        kind: TokenKind.AsmImmediate,
        lexeme: needle,
      });
      expect(tokens.find((token) => token.line === position.line && token.character === position.character)).toBeUndefined();
    }

    const invalidImmediate = positionAt(source, "MOV R3, #6", "MOV R3, ".length);
    const invalidComment = positionAt(source, "# not a comment");
    for (const position of [invalidImmediate, invalidComment]) {
      expect(tokens.find((token) => token.line === position.line && token.character === position.character)).toBeUndefined();
    }
  });

  it("offers compiler-valid value completions inside ASM bindings", () => {
    const source = `module app {
    I16 global = 1;

    class Box {
        I16 value;

        I16 Abs(I16 input) {
            I16 result = 0;
            ASM(
                [[in]] R0 = input;
                [[out]] R1 = result;
            ) {
                MOV R1, R0
            }
            ret result;
        }
    }

    I16 main() {
        Box b;
        ret b.Abs(1);
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const items = completions(index, uri, positionAt(source, "R0 = input", "R0 = ".length));
    const labels = items.map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["R0", "R9", "global", "value", "input", "result", "self"]));
    const registerCompletion = items.find((item) => item.label === "R0");
    expect(registerCompletion).toMatchObject({
      detail: "ASM register",
      sortText: "0_R0",
      commitCharacters: [" ", "=", ";"],
    });
    expect(documentationText(registerCompletion?.documentation)).toBe("General-purpose CPU register usable in ASM bindings.");
    expect(items.find((item) => item.label === "result")?.sortText).toBe("1_result");
    expect(items.find((item) => item.label === "value")?.sortText).toBe("2_value");
    expect(labels).not.toContain("this");
  });

  it("adds metadata to field and ASM tag completions", () => {
    const source = `module app {
    class Box {
        [[g]] I16 value;

        U0 Load(I16 input) {
            ASM(
                [[i]] R0 = input;
            ) {
                MOV R0, R0
            }
            ret;
        }
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const fieldTags = completions(index, uri, positionAt(source, "[[g", 2));
    const getterTag = fieldTags.find((item) => item.label === "get");
    expect(getterTag).toMatchObject({
      detail: "Vela field tag",
      sortText: "0_get",
      commitCharacters: ["]", ","],
    });
    expect(documentationText(getterTag?.documentation)).toBe("Generates a getter method for the field.");
    expect(fieldTags.map((item) => item.label)).toEqual(expect.arrayContaining(["get", "set", "visible"]));

    const asmTags = completions(index, uri, positionAt(source, "[[i", 2));
    const inputTag = asmTags.find((item) => item.label === "in");
    expect(inputTag).toMatchObject({
      detail: "ASM binding tag",
      sortText: "0_in",
      commitCharacters: ["]", ","],
    });
    expect(documentationText(inputTag?.documentation)).toBe("Binds a visible Vela value as an ASM input register.");
    expect(asmTags.map((item) => item.label)).toEqual(expect.arrayContaining(["in", "out"]));
  });

  it("diagnoses invalid ASM binding tags", () => {
    const source = `module app {
    I16 main() {
        I16 input = 1;
        ASM(
            [[bad]] R0 = input;
        ) {
            MOV R0, R0
        }
        ret input;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.invalidAsmTag");
    expect(diagnostic?.message).toContain("bad");
    expect(source.slice(lspPositionToOffset(source, diagnostic!.range.start), lspPositionToOffset(source, diagnostic!.range.end))).toBe("bad");
  });

  it("completes inherited class and implicit Storeable members", () => {
    const source = `module app {
    class Base {
        I16 root;
        I16 Foo() {
            ret root;
        }
    }

    class Child : Base {
        I16 leaf;
    }

    I16 main() {
        Child c;
        ret c.GetSize();
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const memberItems = completions(index, uri, positionAt(source, "c.GetSize", "c.".length));
    const labels = memberItems.map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["root", "leaf", "Foo", "GetSize", "Pointer", "Reference"]));
    // `c.GetSize();` already has its parentheses: complete the name only, with no `(` commit character.
    const getSize = memberItems.find((item) => item.label === "GetSize");
    expect(getSize?.insertText).toBeUndefined();
    expect(getSize?.commitCharacters).toBeUndefined();

    const typeReceiverSource = source.replace("ret c.GetSize();", "Child.\n        ret c.GetSize();");
    const { index: typeIndex, uri: typeUri } = fixtureIndex(typeReceiverSource);
    const typeReceiverLabels = completions(typeIndex, typeUri, positionAt(typeReceiverSource, "Child.\n", "Child.".length)).map((item) => item.label);
    expect(typeReceiverLabels).not.toContain("GetSize");
    expect(typeReceiverLabels).not.toContain("leaf");
  });

  it("completes functions and methods as call snippets unless parentheses already follow", () => {
    const source = `module app {
    class Box {
        I16 value;
        I16 Add(I16 left, I16 right) { ret left + right; }
        U0 Reset() { value = 0; }
    }

    I16 Twice(I16 x) { ret x + x; }

    I16 main() {
        Box box = Init<Box>(value: 1);
        box.Ad
        box.Reset();
        Twi
        ret Twice(2);
    }
}`;
    // `box.Ad` and `Twi` are the half-typed names being completed, so the fixture is not error-free.
    const { index, uri } = fixtureIndex(source);
    const item = (needle: string, offset: number, label: string) => completions(index, uri, positionAt(source, needle, offset)).find((candidate) => candidate.label === label);

    for (const [completed, snippet] of [
      [item("box.Ad\n", "box.Ad".length, "Add"), "Add(${1:left}, ${2:right})"],
      [item("box.Ad\n", "box.Ad".length, "Reset"), "Reset()"],
      [item("Twi\n", "Twi".length, "Twice"), "Twice(${1:x})"],
    ] as const) {
      expect(completed?.insertText).toBe(snippet);
      expect(completed?.insertTextFormat).toBe(InsertTextFormat.Snippet);
      expect(completed?.commitCharacters).toBeUndefined();
    }

    for (const completed of [
      item("box.Reset();", "box.Re".length, "Reset"),
      item("box.Reset();", "box.".length, "Reset"),
      item("ret Twice(2);", "ret Tw".length, "Twice"),
    ]) {
      expect(completed).toBeDefined();
      expect(completed?.insertText).toBeUndefined();
      expect(completed?.commitCharacters).toBeUndefined();
    }
  });

  it("offers member completions for class-valued receiver expressions", () => {
    const source = `module app {
    class Box {
        I16 value;

        I16 Read() {
            ret value;
        }
    }

    Box make() {
        ret Init<Box>();
    }

    I16 main() {
        make().;
        make().Re;
        Init<Box>().;
        ret 0;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const callLabels = completions(index, uri, positionAt(source, "make().", "make().".length)).map((item) => item.label);
    expect(callLabels).toEqual(expect.arrayContaining(["value", "Read"]));

    const partialLabels = completions(index, uri, positionAt(source, "make().Re", "make().Re".length)).map((item) => item.label);
    expect(partialLabels).toEqual(expect.arrayContaining(["value", "Read"]));

    const initLabels = completions(index, uri, positionAt(source, "Init<Box>().", "Init<Box>().".length)).map((item) => item.label);
    expect(initLabels).toEqual(expect.arrayContaining(["value", "Read"]));
  });

  it("offers class-body completions for skeleton implementations and overrides", () => {
    const source = `module app {
    type Drawable {
        skeleton U0 Draw(I16 color);
    }

    class Base {
        I16 Foo(I16 x) {
            ret x;
        }
    }

    class Sprite : Drawable {
    }

    class Child : Base {
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri } = fixtureIndex(source);
    const skeletonItems = completions(index, uri, positionAt(source, "class Sprite : Drawable {\n", "class Sprite : Drawable {\n".length));
    const draw = skeletonItems.find((item) => item.label === "Draw");
    expect(draw?.detail).toContain("Implement skeleton");
    expect(draw?.insertText).toContain("U0 Draw(I16 color)");
    expect(draw?.insertText).toContain("ret;");

    const overrideItems = completions(index, uri, positionAt(source, "class Child : Base {\n", "class Child : Base {\n".length));
    const foo = overrideItems.find((item) => item.label === "Foo");
    expect(foo?.detail).toContain("Override I16 Foo(I16 x)");
    expect(foo?.insertText).toContain("I16 Foo(I16 x)");
    expect(foo?.insertText).toContain("ret 0;");
  });

  it("offers a refactor to generate missing parent override stubs", () => {
    const source = `module app {
    class Base {
        I16 Foo(I16 x) {
            ret x;
        }

        U0 Reset() {
            ret;
        }
    }

    class Child : Base {
        I16 Foo(I16 x) {
            ret x;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const action = codeActions(index, state, []).find((item) => item.title === "Generate overrides for class 'Child'");
    expect(action?.kind).toBe("refactor.rewrite");
    const edit = action?.edit?.changes?.[state.uri]?.[0];
    const updated = applyEdit(state.text, edit!);
    expect(updated).toContain("        U0 Reset() {\n            ret;\n        }\n    }\n");
    expect(updated.match(/I16 Foo\(I16 x\)/g)?.length).toBe(2);
  });

  it("offers refactors to generate get/set field tags", () => {
    const source = `module app {
    class Box {
        I16 value;
        [[visible]] I16 count;
        [[get, set]] I16 ready;
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const actions = codeActions(index, state, []);

    const valueAction = actions.find((item) => item.title === "Generate get/set tags for field 'value'");
    const valueEdit = valueAction?.edit?.changes?.[state.uri]?.[0];
    expect(valueAction?.kind).toBe("refactor.rewrite");
    expect(applyEdit(state.text, valueEdit!)).toContain("[[get, set]] I16 value;");

    const countAction = actions.find((item) => item.title === "Generate get/set tags for field 'count'");
    const countEdit = countAction?.edit?.changes?.[state.uri]?.[0];
    expect(applyEdit(state.text, countEdit!)).toContain("[[visible, get, set]] I16 count;");

    expect(actions.some((item) => item.title === "Generate get/set tags for field 'ready'")).toBe(false);
  });

  it("reports explicit and implicit type hierarchy relationships", () => {
    const source = `module app {
    type Drawable {
        skeleton U0 Draw();
    }

    class Plain {
        I16 Value() {
            ret 0;
        }
    }

    class Sprite : Drawable {
        U0 Draw() {
            ret;
        }
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, uri, state } = fixtureIndex(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    const [drawable] = prepareTypeHierarchy(index, uri, positionAt(source, "Drawable {"));
    expect(drawable).toBeDefined();
    expect(subtypes(index, drawable!).map((item) => item.name)).toContain("Sprite");
    const [plain] = prepareTypeHierarchy(index, uri, positionAt(source, "Plain"));
    expect(plain).toBeDefined();
    expect(supertypes(index, plain!).map((item) => item.name)).toContain("Storeable");
    const [storeable] = supertypes(index, plain!);
    expect(subtypes(index, storeable!).map((item) => item.name)).toContain("Plain");
  });

  it("offers a quick fix to implement missing skeleton methods", () => {
    const source = `module app {
    type Drawable {
        skeleton U0 Draw(I16 color);
    }

    class Sprite : Drawable {
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const [missing] = index.lspDiagnostics(state.uri).filter((diagnostic) => diagnostic.code === "vela.sem.missingSkeleton");
    expect(missing).toBeDefined();
    const action = codeActions(index, state, [missing!]).find((item) => item.title === "Implement skeleton method 'Draw'");
    const edit = action?.edit?.changes?.[state.uri]?.[0];
    expect(edit?.newText).toContain("U0 Draw(I16 color)");
    expect(edit?.newText).toContain("ret;");
  });

  it("offers quick fixes to create missing class or type declarations", () => {
    const source = `module app {
    I16 main() {
        Missing value = null;
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const unknownType = index.lspDiagnostics(state.uri).find((diagnostic) => diagnostic.code === "vela.sem.unknownType");
    expect(unknownType).toBeDefined();
    const actions = codeActions(index, state, [unknownType!]);

    const createAlias = actions.find((item) => item.title === "Create alias 'Missing'");
    const aliasEdit = createAlias?.edit?.changes?.[state.uri]?.[0];
    expect(createAlias?.diagnostics).toEqual([unknownType]);
    expect(applyEdit(state.text, aliasEdit!)).toContain("    alias Missing <- I16;\n\n    I16 main()");

    const createClass = actions.find((item) => item.title === "Create class 'Missing'");
    const classEdit = createClass?.edit?.changes?.[state.uri]?.[0];
    expect(createClass?.diagnostics).toEqual([unknownType]);
    expect(applyEdit(state.text, classEdit!)).toContain("    class Missing {\n    }\n\n    I16 main()");

    const createType = actions.find((item) => item.title === "Create type 'Missing'");
    const typeEdit = createType?.edit?.changes?.[state.uri]?.[0];
    expect(applyEdit(state.text, typeEdit!)).toContain("    type Missing {\n    }\n\n    I16 main()");
  });

  it("offers quick fixes to create missing parent declarations", () => {
    const source = `module first {
}

module second {
    class Child : MissingParent {
    }

    I16 main() {
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const unknownParent = index.lspDiagnostics(state.uri).find((diagnostic) => diagnostic.code === "vela.sem.unknownParent");
    expect(unknownParent).toBeDefined();
    const actions = codeActions(index, state, [unknownParent!]);

    const createClass = actions.find((item) => item.title === "Create class 'MissingParent'");
    expect(createClass?.diagnostics).toEqual([unknownParent]);
    const withClass = applyEdit(state.text, createClass?.edit?.changes?.[state.uri]?.[0]!);
    expect(withClass).toContain("module first {\n}\n\nmodule second {\n    class MissingParent {\n    }\n\n    class Child");

    const createType = actions.find((item) => item.title === "Create type 'MissingParent'");
    expect(createType?.diagnostics).toEqual([unknownParent]);
    const withType = applyEdit(state.text, createType?.edit?.changes?.[state.uri]?.[0]!);
    expect(withType).toContain("module first {\n}\n\nmodule second {\n    type MissingParent {\n    }\n\n    class Child");
  });

  it("creates missing function skeletons with inferred parameters", () => {
    const source = `module app {
    I16 main() {
        I16 value = 1;
        ret Combine(value, 2);
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.unknownIdentifier" && typeof item.message === "string" && item.message.includes("'Combine'"));
    expect(diagnostic).toBeDefined();
    const action = codeActions(index, state, [diagnostic!]).find((item) => item.title === "Create function 'Combine'");
    const updated = applyEdit(state.text, action?.edit?.changes?.[state.uri]?.[0]!);
    expect(updated).toContain("    I16 Combine(I16 arg1, I16 arg2) {\n        ret 0;\n    }");
  });

  it("places create-declaration quick fixes in the module containing the diagnostic", () => {
    const source = `module first {
}

module second {
    I16 main() {
        Missing value = null;
        ret Combine(1);
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);
    const unknownType = diagnostics.find((item) => item.code === "vela.sem.unknownType" && typeof item.message === "string" && item.message.includes("'Missing'"));
    expect(unknownType).toBeDefined();
    const classAction = codeActions(index, state, [unknownType!]).find((item) => item.title === "Create class 'Missing'");
    const withClass = applyEdit(state.text, classAction?.edit?.changes?.[state.uri]?.[0]!);
    expect(withClass).toContain("module first {\n}\n\nmodule second {\n    class Missing");

    const unknownFunction = diagnostics.find((item) => item.code === "vela.sem.unknownIdentifier" && typeof item.message === "string" && item.message.includes("'Combine'"));
    expect(unknownFunction).toBeDefined();
    const functionAction = codeActions(index, state, [unknownFunction!]).find((item) => item.title === "Create function 'Combine'");
    const withFunction = applyEdit(state.text, functionAction?.edit?.changes?.[state.uri]?.[0]!);
    expect(withFunction.indexOf("    I16 Combine(I16 arg1)")).toBeGreaterThan(withFunction.indexOf("module second"));
  });

  it("scopes missing-import quick fixes to the module containing the diagnostic", () => {
    // Bool is a prelude name (§3.5), so the missing element is a stdlib::math function.
    const source = `module first {
    import stdlib::math::{Abs};
}

module second {
    I16 main() {
        ret Abs(-1);
    }
}`;
    const { index, state } = workspaceFixtureIndex(source);
    const diagnostic = index.lspDiagnostics(state.uri).find((item) => item.code === "vela.sem.unknownIdentifier" && typeof item.message === "string" && item.message.includes("'Abs'"));
    expect(diagnostic).toBeDefined();
    const action = codeActions(index, state, [diagnostic!]).find((item) => item.title === "Import 'Abs' from stdlib::math");
    const updated = applyEdit(state.text, action?.edit?.changes?.[state.uri]?.[0]!);
    expect(updated).toContain("module second {\n    import stdlib::math::{Abs};\n    I16 main()");
  });

  // Print takes one value (PROMPT 3.4): an extra argument is an ordinary arity error. A misspelled
  // argument name is the compiler's "has no parameter named", fixed to the close parameter name.
  it("offers precise quick fixes for misspelled Init argument names and reports Print's arity", () => {
    const source = `module app {
    class Box {
        OnAlloc(I16 value) {
        }
    }

    I16 main() {
        Box b = Init<Box>(valeu: 1);
        Print(42, "hex");
        ret 0;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const errors = state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1);
    expect(errors.map((diagnostic) => [diagnostic.code, diagnostic.message, diagnostic.range.start.line, diagnostic.range.start.column])).toEqual([
      ["vela.sem.unknownParameter", "Init<Box> has no parameter named 'valeu'", 8, 27],
      ["vela.sem.arity", "Print expects 1 argument, got 2", 9, 9],
    ]);
    const diagnostics = index.lspDiagnostics(state.uri);
    const initDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.unknownParameter");
    const initAction = codeActions(index, state, [initDiagnostic!]).find((item) => item.title === "Rename argument to 'value'");
    expect(applyEdit(state.text, initAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("Init<Box>(value: 1);");
  });

  it("offers a quick fix to put Init's positional arguments before its named ones", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-init-reorder-"));
    try {
      // A hidden same-named class must not decide the order: Init<Box> binds the visible Box's OnAlloc.
      writeFileSync(join(tempRoot, "aaa-hidden.vl"), `module hidden {
    class Box {
        OnAlloc(I16 step, I16 initial, I16 extra) {
        }
    }
}
`);

      const source = `module app {
    class Box {
        OnAlloc(I16 initial, I16 step, I16 extra) {
        }
    }

    I16 main() {
        Box b = Init<Box>(extra: 3, 1, step: 2);
        ret 0;
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);
      const diagnostics = index.lspDiagnostics(state.uri).filter((diagnostic) => diagnostic.code === "vela.sem.positionalAfterNamed");
      expect(diagnostics).toHaveLength(1);
      const action = codeActions(index, state, [diagnostics[0]!]).find((item) => item.title === "Reorder arguments: positional ones first");
      expect(action?.diagnostics).toEqual([diagnostics[0]]);
      const fixed = applyEdit(state.text, action?.edit?.changes?.[state.uri]?.[0]!);
      expect(fixed).toContain("Init<Box>(1, step: 2, extra: 3)");
      expect(index.updateOpenDocument(uri, fixed).analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("offers cast quick fixes for explicit conversions and Ptr<U0> access", () => {
    const source = `module app {
    U0 Take(I16 value) {
        ret;
    }

    I16 main() {
        U16 wide = 65535;
        I16 narrow = wide;
        Ptr<U0> raw = null;
        I16 derefed = *raw;
        I16 indexed = raw[0];
        Take(wide);
        ret narrow + derefed + indexed;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const diagnostics = index.lspDiagnostics(state.uri);

    const initializer = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.incompatibleInitializer");
    expect(initializer).toBeDefined();
    const initializerAction = codeActions(index, state, [initializer!]).find((item) => item.title === "Cast expression to I16");
    expect(applyEdit(state.text, initializerAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("I16 narrow = Cast<I16>(wide);");

    const argument = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.argumentType");
    expect(argument).toBeDefined();
    const argumentAction = codeActions(index, state, [argument!]).find((item) => item.title === "Cast expression to I16");
    expect(applyEdit(state.text, argumentAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("Take(Cast<I16>(wide));");

    const deref = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.derefVoidPointer");
    expect(deref).toBeDefined();
    const derefAction = codeActions(index, state, [deref!]).find((item) => item.title === "Cast Ptr<U0> to Ptr<I16>");
    expect(applyEdit(state.text, derefAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("I16 derefed = *Cast<Ptr<I16>>(raw);");

    const indexDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.indexVoidPointer");
    expect(indexDiagnostic).toBeDefined();
    const indexAction = codeActions(index, state, [indexDiagnostic!]).find((item) => item.title === "Cast Ptr<U0> to Ptr<I16>");
    expect(applyEdit(state.text, indexAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("I16 indexed = Cast<Ptr<I16>>(raw)[0];");
  });

  it("offers integer condition comparison quick fixes only for integer conditions", () => {
    const source = `module app {
    I16 main() {
        I16 count = 1;
        Ptr<U0> raw = null;
        if (count) {
            count = count + 1;
        }
        while (raw) {
            ret count;
        }
        ret count;
    }
}`;
    const { index, state } = fixtureIndex(source);
    // A condition takes a B8 (PROMPT 3.6): the compiler's "condition must be B8, got T" for each.
    expect(state.analysis.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message, diagnostic.range.start.line])).toEqual([
      ["vela.sem.condition", "condition must be B8, got I16", 5],
      ["vela.sem.condition", "condition must be B8, got Ptr<U0>", 8],
    ]);
    const diagnostics = index.lspDiagnostics(state.uri).filter((diagnostic) => diagnostic.code === "vela.sem.condition");
    const integerCondition = diagnostics[0];
    const integerAction = codeActions(index, state, [integerCondition!]).find((item) => item.title === "Compare integer condition with zero");
    expect(integerAction?.diagnostics).toEqual([integerCondition]);
    expect(applyEdit(state.text, integerAction?.edit?.changes?.[state.uri]?.[0]!)).toContain("if (count != 0) {");

    const pointerCondition = diagnostics[1];
    expect(codeActions(index, state, [pointerCondition!]).some((item) => item.title === "Compare integer condition with zero")).toBe(false);
  });

  it("offers a boxed receiver quick fix for primitive method access", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-boxed-"));
    try {
      writeFileSync(join(tempRoot, "aaa-hidden-int.vl"), `module hidden {
    class Int {
        OnAlloc(I16 other) {
        }
    }
}
`);
      const source = `module app {
    I16 main() {
        I16 value = 5;
        ret value.Abs();
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "primitive-boxed.vl")).toString();
      const index = new WorkspaceIndex(resolve("."));
      index.configure([tempRoot], { projectRoot: tempRoot, requireMainDiagnostic: "off" });
      index.indexWorkspace();
      const state = index.updateOpenDocument(uri, source);

      const primitiveMethod = index.lspDiagnostics(state.uri).find((diagnostic) => diagnostic.code === "vela.sem.primitiveMethod");
      expect(primitiveMethod).toBeDefined();
      const action = codeActions(index, state, [primitiveMethod!]).find((item) => item.title === "Box primitive receiver as Int");
      expect(action?.diagnostics).toEqual([primitiveMethod]);
      const updated = applyEdits(state.text, action?.edit?.changes?.[state.uri] ?? []);
      // Int is a stdlib class, not a prelude name (PROMPT 3.1): boxing imports it; the fixed program compiles.
      expect(updated).toContain("    import stdlib::types::int::{Int};\n");
      expect(updated).toContain("ret Init<Int>(val: value).Abs();");
      expect(index.updateOpenDocument(uri, updated).analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("offers quick fixes for missing function returns", () => {
    const source = `module app {
    I16 main() {
        I16 x = 1;
    }
}`;
    const { index, state } = fixtureIndex(source);
    const missingReturn = index.lspDiagnostics(state.uri).find((diagnostic) => diagnostic.code === "vela.sem.missingReturn");
    expect(missingReturn).toBeDefined();
    const actions = codeActions(index, state, [missingReturn!]);

    const addReturn = actions.find((item) => item.title === "Add missing return statement");
    const addEdit = addReturn?.edit?.changes?.[state.uri]?.[0];
    expect(addEdit?.newText).toBe("        ret 0;\n");
    expect(applyEdit(state.text, addEdit!)).toContain("ret 0;\n    }");

    const changeReturn = actions.find((item) => item.title === "Change return type to U0");
    const changeEdit = changeReturn?.edit?.changes?.[state.uri]?.[0];
    expect(changeEdit?.newText).toBe("U0");
    expect(applyEdit(state.text, changeEdit!)).toContain("U0 main()");
  });

  it("scopes missing-main diagnostics to current files or workspace entry", () => {
    const root = resolve(".");
    const source = `module lib {
    I16 helper() {
        ret 1;
    }
}`;

    const currentIndex = new WorkspaceIndex(root);
    currentIndex.configure([root], { requireMainDiagnostic: "currentFile" });
    const currentUri = pathToFileURL(resolve("current.vl")).toString();
    currentIndex.updateOpenDocument(currentUri, source);
    expect(currentIndex.lspDiagnostics(currentUri).some((diagnostic) => diagnostic.code === "vela.sem.missingMain")).toBe(true);

    const entryIndex = new WorkspaceIndex(root);
    entryIndex.configure([root], { projectRoot: root, requireMainDiagnostic: "workspaceEntry", workspaceEntry: "entry.vl" });
    const entryUri = pathToFileURL(resolve("entry.vl")).toString();
    const libraryUri = pathToFileURL(resolve("library.vl")).toString();
    entryIndex.updateOpenDocument(entryUri, source);
    entryIndex.updateOpenDocument(libraryUri, source);
    expect(entryIndex.lspDiagnostics(entryUri).some((diagnostic) => diagnostic.code === "vela.sem.missingMain")).toBe(true);
    expect(entryIndex.lspDiagnostics(libraryUri).some((diagnostic) => diagnostic.code === "vela.sem.missingMain")).toBe(false);
  });

  it("checks for one concrete main across the whole Program", () => {
    const root = resolve(".");
    const diagnosticsFor = (name: string, source: string) => {
      const index = new WorkspaceIndex(root);
      index.configure([root], { requireMainDiagnostic: "currentFile" });
      const uri = pathToFileURL(resolve(name)).toString();
      index.updateOpenDocument(uri, source);
      return index.lspDiagnostics(uri).filter((diagnostic) => diagnostic.code === "vela.sem.missingMain");
    };

    const withMain = diagnosticsFor("multi-module-main.vl", `module library {
    I16 helper() { ret 1; }
}
module application {
    I16 main() { ret 0; }
}`);
    expect(withMain).toEqual([]);

    const missing = diagnosticsFor("multi-module-missing-main.vl", `module first {
    I16 helper() { ret 1; }
}
module second {
    I16 other() { ret 2; }
}`);
    expect(missing).toHaveLength(1);

    // Only an intrinsic has no body (PROMPT 3.4): a bodiless main is the compiler's "has no body" at its start.
    const skeletonIndex = new WorkspaceIndex(root);
    skeletonIndex.configure([root], { requireMainDiagnostic: "currentFile" });
    const skeletonUri = pathToFileURL(resolve("skeleton-main.vl")).toString();
    const skeleton = skeletonIndex.updateOpenDocument(skeletonUri, "module application { I16 main(); }");
    expect(skeleton.analysis.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message, diagnostic.range.start.line, diagnostic.range.start.column]))
      .toEqual([["vela.sem.missingBody", "function 'main' has no body", 1, 22]]);
  });

  it("analyzes bundled examples and stdlib without false-positive errors", () => {
    const root = resolve("..", "..");
    const index = new WorkspaceIndex(resolve("."));
    index.configure([root], { requireMainDiagnostic: "off" });
    index.indexWorkspace();
    const bundledErrors = index.allFiles()
      .filter((state) => /[\\/](examples|stdlib)[\\/].*\.vl$/.test(state.path))
      .flatMap((state) => state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1));
    expect(bundledErrors).toEqual([]);
  });

  it("matches compiler acceptance for bundled examples", async () => {
    const root = resolve("..", "..");
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-compiler-parity-"));
    const index = new WorkspaceIndex(resolve("."));
    index.configure([root], { requireMainDiagnostic: "off" });
    index.indexWorkspace();

    try {
      const bundledExamples = [
        "boxed_values.vl",
        "factorial.vl",
        "hello.vl",
        "linked_list.vl",
        "polymorphism.vl",
      ];
      const examples = bundledExamples.map((name) => {
        const path = join(root, "examples", name);
        const state = index.get(pathToFileURL(path).href);
        expect(state, `missing bundled example ${name}`).toBeDefined();
        return state!;
      });

      for (const state of examples) {
        const output = join(tempRoot, `${state.path.replace(/[^A-Za-z0-9_.-]/g, "_")}.de1`);
        const compiled = await runCompiler(state.path, output, root, root);
        expect(compiled.ok, compiled.stderr).toBe(true);
        expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("matches compiler rejection for representative errors", async () => {
    const FIRST_COMPILER_ERROR = /error: (.*)\r?\n\s*--> .*:(\d+):\d+/u;
    const root = resolve("..", "..");
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-negative-parity-"));
    const cases = [
      {
        name: "unknown identifier",
        code: "vela.sem.unknownIdentifier",
        source: "module app { I16 main() { ret missing; } }",
      },
      {
        name: "duplicate field",
        code: "vela.sem.duplicateField",
        source: "module app { class Box { I16 value; I16 value; } I16 main() { ret 0; } }",
      },
      {
        name: "incompatible initializer",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { I16 main() { Ptr<U0> ptr = 1; ret 0; } }",
      },
      {
        name: "invalid Print arity",
        code: "vela.sem.arity",
        source: "module app { I16 main() { Print(42, \"hex\"); ret 0; } }",
      },
      {
        name: "invalid Init argument",
        code: "vela.sem.unknownParameter",
        source: "module app { class Box { OnAlloc(I16 value) { } } I16 main() { Box box = Init<Box>(valeu: 1); ret 0; } }",
      },
      {
        name: "address of local",
        code: "vela.sem.addressOfLocal",
        source: "module app { I16 main() { I16 value = 1; Ptr<I16> ptr = &value; ret value; } }",
      },
      {
        name: "unknown parent",
        code: "vela.sem.unknownParent",
        source: "module app { class Child : Missing { } I16 main() { ret 0; } }",
      },
      {
        name: "this receiver unsupported by compiler",
        code: "vela.sem.unsupportedReceiverName",
        source: "module app { class Box { I16 value; I16 Read() { ret this.value; } } I16 main() { ret 0; } }",
      },
      {
        name: "this module name reserved",
        code: "vela.sem.unsupportedReceiverName",
        source: "module this { I16 main() { ret 0; } }",
      },
      {
        name: "this import package reserved",
        code: "vela.sem.unsupportedReceiverName",
        source: "module app { import this::{foo}; I16 main() { ret 0; } }",
      },
      {
        name: "this import module reserved",
        code: "vela.sem.unsupportedReceiverName",
        source: "module app { import pkg::{this}; I16 main() { ret 0; } }",
      },
      {
        name: "this field name reserved",
        code: "vela.sem.unsupportedReceiverName",
        source: "module app { class Box { I16 this; I16 value; I16 Read() { ret value; } } I16 main() { ret 0; } }",
      },
      {
        name: "this parameter name reserved",
        code: "vela.sem.unsupportedReceiverName",
        source: "module app { class Box { I16 value; I16 Read(I16 this) { ret value; } } I16 main() { ret 0; } }",
      },
      {
        name: "this local name reserved",
        code: "vela.sem.unsupportedReceiverName",
        source: "module app { class Box { I16 value; I16 Read() { I16 this = 1; ret value; } } I16 main() { ret 0; } }",
      },
      {
        name: "self field name reserved",
        code: "vela.sem.reservedReceiverName",
        source: "module app { class Box { I16 self; I16 value; I16 Read() { ret self.value; } } I16 main() { ret 0; } }",
      },
      {
        name: "self parameter name reserved",
        code: "vela.sem.reservedReceiverName",
        source: "module app { class Box { I16 value; I16 Read(I16 self) { ret self.value; } } I16 main() { ret 0; } }",
      },
      {
        name: "self local name reserved",
        code: "vela.sem.reservedReceiverName",
        source: "module app { class Box { I16 value; I16 Read() { I16 self = 1; ret self.value; } } I16 main() { ret 0; } }",
      },
      {
        name: "standalone nested block unsupported by compiler",
        code: "vela.parse.unexpectedBlockStatement",
        source: "module app { I16 main() { { I16 value = 1; } ret 0; } }",
      },
      {
        name: "function call trailing comma unsupported by compiler",
        code: "vela.parse.unexpectedTrailingComma",
        source: "module app { I16 f(I16 value) { ret value; } I16 main() { ret f(1,); } }",
      },
      {
        name: "function parameter trailing comma unsupported by compiler",
        code: "vela.parse.unexpectedTrailingComma",
        source: "module app { I16 f(I16 value,) { ret value; } I16 main() { ret 0; } }",
      },
      {
        name: "OnAlloc missing parameter list unsupported by compiler",
        code: "vela.parse.expectedOnAllocParameters",
        source: "module app { class Box { OnAlloc { ret; } } I16 main() { ret 0; } }",
      },
      {
        name: "OnFree parameters unsupported by compiler",
        code: "vela.parse.unexpectedOnFreeParameters",
        source: "module app { class Box { OnFree(I16 value) { ret; } } I16 main() { ret 0; } }",
      },
    ];

    try {
      for (const item of cases) {
        const path = join(tempRoot, `${item.name.replaceAll(" ", "-")}.vl`);
        const output = path.replace(/\.vl$/u, ".de1");
        const compiled = await runCompiler(path, output, root, root, item.source);
        expect(compiled.ok, `${item.name} unexpectedly compiled`).toBe(false);

        const index = new WorkspaceIndex(resolve("."));
        index.configure([root], { requireMainDiagnostic: "off" });
        const uri = pathToFileURL(path).toString();
        const state = index.updateOpenDocument(uri, item.source);
        // The LSP's first error is the compiler's: same text, same line (PROMPT 3.10).
        const first = state.analysis.diagnostics.find((diagnostic) => diagnostic.severity === 1);
        const reported = FIRST_COMPILER_ERROR.exec(compiled.stderr);
        expect(first?.code, `${item.name}: ${compiled.stderr}`).toBe(item.code);
        expect(first && [first.message, first.range.start.line], item.name).toEqual(reported && [reported[1], Number(reported[2])]);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it("matches representative Python semantic test corpus cases", async () => {
    const FIRST_COMPILER_ERROR = /error: (.*)\r?\n\s*--> .*:(\d+):\d+/u;
    const root = resolve("..", "..");
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-python-corpus-"));
    const accepted = [
      {
        name: "test_negative_i16_min_literal_stays_signed_in_expression",
        source: "module app { I16 main() { ret -32768 + 1; } }",
      },
      {
        name: "test_negative_literal_can_initialise_signed_byte",
        source: "module app { I16 main() { I8 x = -128; ret x; } }",
      },
      {
        name: "test_unsigned_byte_variable_can_widen_to_signed_word",
        source: "module app { I16 main() { U8 x = 255; I16 y = x; ret y; } }",
      },
      {
        name: "test_pointer_equality_with_null_allowed",
        source: "module app { I16 main() { Ptr<I16> p = null; if (p == null) { ret 1; } ret 0; } }",
      },
      {
        name: "test_alias_resolves_in_same_module",
        source: "module app { alias Word <- I16; Word answer = 42; I16 main() { ret answer; } }",
      },
      {
        name: "test_unsigned_byte_arithmetic_can_widen_to_signed_word",
        source: "module app { I16 main() { U8 u = 1; I16 s = 2; ret u + s; } }",
      },
      {
        name: "test_unsigned_word_comparison_with_fitting_literal_allowed",
        source: "module app { I16 main() { U16 u = 40000; if (u < 50000) { ret 1; } ret 0; } }",
      },
      {
        name: "test_null_pointer_global_initializer_allowed",
        source: "module app { Ptr<I16> p = null; I16 main() { if (p == null) { ret 1; } ret 0; } }",
      },
      {
        name: "test_function_can_reference_later_class_type_and_global_variable",
        source: "module app { Ptr<Foo> make() { ret null; } I16 read() { ret value; } I16 value = 7; class Foo { OnAlloc() {} } I16 main() { Ptr<Foo> p = make(); Free(p); ret read(); } }",
      },
      {
        name: "test_wrapper_autobox_initializer_allowed",
        source: "module app { class Box { I16 value; OnAlloc(I16 v) { value = v; } } I16 main() { Box box = 7; I16 result = box.GetSize(); ret result; } }",
      },
      {
        name: "test_multi_dispatch_checks_method_arguments_allowed",
        source: "module app { type HasM { skeleton U0 M(I16 x); } class A : HasM { OnAlloc() {} U0 M(I16 x) { ret; } } class B : HasM { OnAlloc() {} U0 M(I16 x) { ret; } } I16 main() { A a = Init<A>(); B b = Init<B>(); {a, b}.M(1); ret 0; } }",
      },
      {
        name: "test_user_class_named_storeable_shadows_the_prelude_name",
        source: "module app { class Storeable { OnAlloc() {} } I16 main() { ret 0; } }",
      },
      {
        // A whole program needs an entry function, so the global `main` lives in a nested module.
        name: "test_global_named_main_is_not_the_entry_function",
        source: "module app { module data { [[visible]] I16 main = 0; } I16 main() { ret data::main; } }",
      },
      {
        name: "test_function_named_space_is_accepted",
        source: "module app { I16 space() { ret 0; } I16 main() { ret 0; } }",
      },
      {
        name: "test_function_like_a_mangled_method_is_a_distinct_entity",
        source: "module app { I16 Box_Get() { ret 1; } class Box { OnAlloc() {} I16 Get() { ret 2; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_asm_binding_global_allowed",
        source: "module app { I16 global = 1; I16 main() { ASM([[in]] R0 = global;) { MOV R0, R0 } ret 0; } }",
      },
      {
        name: "test_asm_binding_field_and_self_allowed",
        source: "module app { class Box { I16 value; I16 Read() { ASM([[in]] R0 = value; [[in]] R1 = self;) { MOV R0, R0 } ret value; } } I16 main() { Box b; ret b.Read(); } }",
      },
      {
        name: "test_class_skeleton_signature_exact_match_allowed",
        source: "module app { type I { skeleton I16 M(I16 x); } class A : I { OnAlloc() {} I16 M(I16 x) { ret x; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_method_override_signature_exact_match_allowed",
        source: "module app { class Base { OnAlloc() {} I16 M(I16 x) { ret x; } } class Child : Base { OnAlloc() {} I16 M(I16 x) { ret x + 1; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_non_void_if_else_returns_on_all_paths",
        source: "module app { I16 f() { if (true) { ret 1; } else { ret 2; } } I16 main() { ret f(); } }",
      },
      {
        name: "test_non_void_literal_infinite_loop_with_return_is_definite",
        source: "module app { I16 f() { while (true) { ret 1; } } I16 main() { ret f(); } }",
      },
      {
        name: "test_free_accepts_raw_pointer",
        source: "module app { I16 main() { Ptr<I16> p = Malloc(2); Free(p); ret 0; } }",
      },
      {
        name: "test_free_accepts_null_pointer",
        source: "module app { I16 main() { Free(null); ret 0; } }",
      },
      {
        // Malloc is an ordinary prelude function of I16 (PROMPT 3.4): a negative size is a run-time value.
        name: "test_malloc_takes_any_i16_size_allowed",
        source: "module app { I16 main() { Ptr<U0> p = Malloc(-1); ret 0; } }",
      },
    ];
    const rejected = [
      {
        name: "test_unsigned_word_variable_cannot_implicitly_become_signed_word",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { I16 main() { U16 x = 40000; I16 y = x; ret y; } }",
      },
      {
        name: "test_alias_does_not_leak_between_modules_without_import",
        code: "vela.sem.unknownType",
        source: "module a { alias Word <- I16; } module app { I16 main() { Word x = 1; ret 0; } }",
      },
      {
        name: "test_class_type_does_not_leak_between_modules_without_import",
        code: "vela.sem.unknownType",
        source: "module a { class Foo { OnAlloc() {} } } module app { I16 main() { Ptr<Foo> x = null; ret 0; } }",
      },
      {
        name: "test_type_decl_does_not_leak_between_modules_without_import",
        code: "vela.sem.unknownType",
        source: "module a { type Shape { skeleton I16 area(); } } module app { I16 main() { Ptr<Shape> x = null; ret 0; } }",
      },
      {
        name: "test_duplicate_module_declarations_in_same_file_rejected",
        code: "vela.sem.duplicateModule",
        source: "module app { I16 helper() { ret 1; } } module app { I16 main() { ret helper(); } }",
      },
      {
        name: "test_duplicate_global_name_rejected",
        code: "vela.sem.duplicateTopLevel",
        source: "module app { I16 x = 1; I16 x = 2; I16 main() { ret x; } }",
      },
      {
        name: "test_duplicate_function_name_rejected",
        code: "vela.sem.duplicateTopLevel",
        source: "module app { I16 f() { ret 1; } I16 f() { ret 2; } I16 main() { ret f(); } }",
      },
      {
        name: "test_reserved_internal_top_level_prefix_rejected",
        code: "vela.sem.reservedName",
        source: "module app { I16 __malloc = 0; I16 main() { ret 0; } }",
      },
      {
        name: "test_duplicate_local_name_rejected",
        code: "vela.sem.duplicateLocal",
        source: "module app { I16 main() { I16 x = 1; I16 x = 2; ret x; } }",
      },
      {
        name: "test_duplicate_parameter_name_rejected",
        code: "vela.sem.duplicateParameter",
        source: "module app { I16 f(I16 x, I16 x) { ret x; } I16 main() { ret f(1, 2); } }",
      },
      {
        name: "test_duplicate_class_method_name_rejected",
        code: "vela.sem.duplicateMethod",
        source: "module app { class Dup { OnAlloc() {} I16 M() { ret 1; } I16 M() { ret 2; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_duplicate_field_name",
        code: "vela.sem.duplicateField",
        source: "module app { class Box { I16 x; I16 x; } I16 main() { ret 0; } }",
      },
      {
        name: "test_inherited_duplicate_field_name_rejected",
        code: "vela.sem.inheritedFieldDuplicate",
        source: "module app { class Base { I16 x; } class Child : Base { I16 x; } I16 main() { ret 0; } }",
      },
      {
        name: "test_duplicate_type_method_name_rejected",
        code: "vela.sem.duplicateTypeMethod",
        source: "module app { type I { skeleton I16 M(); skeleton I16 M(); } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_skeleton_wrong_arity_rejected",
        code: "vela.sem.invalidSkeletonSignature",
        source: "module app { type I { skeleton I16 M(I16 x); } class A : I { OnAlloc() {} I16 M() { ret 1; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_skeleton_wrong_parameter_type_rejected",
        code: "vela.sem.invalidSkeletonSignature",
        source: "module app { type I { skeleton I16 M(I16 x); } class A : I { OnAlloc() {} I16 M(U16 x) { ret 1; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_method_override_wrong_return_rejected",
        code: "vela.sem.invalidOverride",
        source: "module app { class Base { OnAlloc() {} I16 M(I16 x) { ret x; } } class Child : Base { OnAlloc() {} U0 M(I16 x) { ret; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_method_override_wrong_arity_rejected",
        code: "vela.sem.invalidOverride",
        source: "module app { class Base { OnAlloc() {} I16 M(I16 x) { ret x; } } class Child : Base { OnAlloc() {} I16 M() { ret 1; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_method_override_wrong_parameter_type_rejected",
        code: "vela.sem.invalidOverride",
        source: "module app { class Base { OnAlloc() {} I16 M(I16 x) { ret x; } } class Child : Base { OnAlloc() {} I16 M(U16 x) { ret 1; } } I16 main() { ret 0; } }",
      },
      {
        name: "test_explicit_storeable_inheritance",
        code: "vela.sem.explicitStoreable",
        source: "module app { import stdlib::core::storeable::{Storeable}; class Bad : Storeable { OnAlloc() {} } I16 main() { ret 0; } }",
      },
      {
        name: "test_class_inheritance_cycle_rejected",
        code: "vela.sem.inheritanceCycle",
        source: "module app { class A : B { OnAlloc() {} } class B : A { OnAlloc() {} } I16 main() { ret 0; } }",
      },
      {
        name: "test_void_global_variable_rejected",
        code: "vela.sem.voidStorage",
        source: "module app { U0 x; I16 main() { ret 0; } }",
      },
      {
        name: "test_void_local_variable_rejected",
        code: "vela.sem.voidStorage",
        source: "module app { U0 main() { U0 x; ret; } }",
      },
      {
        name: "test_void_parameter_rejected",
        code: "vela.sem.voidStorage",
        source: "module app { I16 f(U0 x) { ret 0; } I16 main() { ret f(); } }",
      },
      {
        name: "test_void_class_field_rejected",
        code: "vela.sem.voidStorage",
        source: "module app { class Bad { U0 x; } I16 main() { ret 0; } }",
      },
      {
        name: "test_dynamic_global_initializer_rejected",
        code: "vela.sem.dynamicGlobalInitializer",
        source: "module app { I16 x = 1 + 2; I16 main() { ret x; } }",
      },
      {
        name: "test_string_pointer_global_initializer_rejected",
        code: "vela.sem.dynamicGlobalInitializer",
        source: "module app { Ptr<U8> p = \"Hi\"; I16 main() { ret 0; } }",
      },
      {
        name: "test_negative_i16_literal_below_min_rejected_in_expression",
        code: "vela.sem.integerOutOfRange",
        source: "module app { I16 main() { ret -32769 + 1; } }",
      },
      {
        name: "test_negative_literal_must_fit_signed_byte",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { I16 main() { I8 x = -129; ret x; } }",
      },
      {
        name: "test_negative_literal_rejected_for_unsigned_byte",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { I16 main() { U8 x = -1; ret x; } }",
      },
      {
        name: "test_integer_literal_above_u16_rejected_even_in_expression",
        code: "vela.sem.integerOutOfRange",
        source: "module app { I16 main() { ret 70000 + 1; } }",
      },
      {
        name: "test_char_literal_must_fit_u8_even_when_widened",
        code: "vela.sem.charOutOfRange",
        source: "module app { I16 main() { I16 c = 'Ā'; ret c; } }",
      },
      {
        name: "test_signed_byte_variable_cannot_implicitly_become_unsigned_byte",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { I16 main() { I8 x = -1; U8 y = x; ret y; } }",
      },
      {
        name: "test_int_literal_cannot_initialise_float",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { F16 main() { F16 x = 1; ret x; } }",
      },
      {
        name: "test_int_literal_cannot_pass_as_float_argument",
        code: "vela.sem.argumentType",
        source: "module app { F16 id(F16 x) { ret x; } F16 main() { ret id(1); } }",
      },
      {
        name: "test_int_to_float_cast_rejected",
        code: "vela.sem.invalidCast",
        source: "module app { F16 main() { ret Cast<F16>(1); } }",
      },
      {
        name: "test_float_to_int_cast_rejected",
        code: "vela.sem.invalidCast",
        source: "module app { I16 main() { F16 x = 1.0; ret Cast<I16>(x); } }",
      },
      {
        name: "test_mixed_same_width_signed_unsigned_arithmetic_rejected",
        code: "vela.sem.incompatibleNumericOperands",
        source: "module app { I16 main() { I16 s = -1; U16 u = 1; ret s + u; } }",
      },
      {
        name: "test_mixed_int_float_comparison_rejected",
        code: "vela.sem.incompatibleNumericOperands",
        source: "module app { I16 main() { if (1.0 < 2) { ret 1; } ret 0; } }",
      },
      {
        name: "test_bare_function_name_is_not_a_value",
        code: "vela.sem.notAValue",
        source: "module app { I16 f() { ret 7; } I16 main() { ret f; } }",
      },
      {
        name: "test_bare_class_name_is_not_a_value",
        code: "vela.sem.notAValue",
        source: "module app { class Box { I16 value; } I16 main() { ret Box; } }",
      },
      {
        name: "test_incompatible_assignment_rejected",
        code: "vela.sem.incompatibleAssignment",
        source: "module app { I16 main() { I16 value = 0; value = null; ret value; } }",
      },
      {
        name: "test_different_ptr_incompatible",
        code: "vela.sem.incompatibleInitializer",
        source: "module app { I16 main() { Ptr<U8> bytes = null; Ptr<I16> words = bytes; ret 0; } }",
      },
      {
        name: "test_malloc_size_must_be_integer",
        code: "vela.sem.argumentType",
        source: "module app { I16 main() { Ptr<I16> p = Malloc(null); ret 0; } }",
      },
      {
        name: "test_free_rejects_non_pointer",
        code: "vela.sem.freeNonPointer",
        source: "module app { I16 main() { Free(123); ret 0; } }",
      },
      {
        name: "test_indexing_requires_pointer",
        code: "vela.sem.indexNonPointer",
        source: "module app { I16 main() { I16 x = 3; ret x[0]; } }",
      },
      {
        name: "test_pointer_index_must_be_integer",
        code: "vela.sem.pointerIndexType",
        source: "module app { I16 main() { Ptr<I16> p = Malloc(2); I16 x = p[null]; Free(p); ret x; } }",
      },
      {
        name: "test_deref_requires_pointer",
        code: "vela.sem.derefNonPointer",
        source: "module app { I16 main() { I16 x = 3; ret *x; } }",
      },
      {
        name: "test_cannot_deref_void_pointer",
        code: "vela.sem.derefVoidPointer",
        source: "module app { I16 main() { Ptr<U0> p = Malloc(2); I16 x = *p; Free(p); ret x; } }",
      },
      {
        name: "test_field_access_requires_class_pointer",
        code: "vela.sem.fieldNonClass",
        source: "module app { I16 main() { ret null.value; } }",
      },
      {
        name: "test_method_call_requires_class_pointer",
        code: "vela.sem.methodNonClass",
        source: "module app { I16 main() { ret null.Value(); } }",
      },
      {
        name: "test_arithmetic_rejects_bool_operand",
        code: "vela.sem.arithmeticOperand",
        source: "module app { I16 main() { ret true + 1; } }",
      },
      {
        name: "test_modulo_rejects_float_operands",
        code: "vela.sem.moduloFloat",
        source: "module app { F16 f() { ret 3.5 % 2.0; } F16 main() { ret f(); } }",
      },
      {
        name: "test_ordered_comparison_rejects_pointers",
        code: "vela.sem.comparisonOperands",
        source: "module app { I16 main() { Ptr<I16> p = Malloc(2); if (p < null) { ret 1; } Free(p); ret 0; } }",
      },
      {
        name: "test_multi_dispatch_target_must_be_class",
        code: "vela.sem.multiDispatchTarget",
        source: "module app { I16 main() { I16 x = 1; {x}.M(); ret 0; } }",
      },
      {
        name: "test_unary_minus_requires_numeric_operand",
        code: "vela.sem.unaryMinus",
        source: "module app { I16 main() { ret -null; } }",
      },
      {
        name: "test_post_increment_requires_assignable_target",
        code: "vela.sem.incrementTarget",
        source: "module app { I16 main() { 5++; ret 0; } }",
      },
      {
        name: "test_assignment_to_literal_rejected",
        code: "vela.sem.assignmentTarget",
        source: "module app { I16 main() { 1 = 2; ret 0; } }",
      },
      {
        name: "test_asm_binding_unknown_variable_rejected",
        code: "vela.sem.unknownIdentifier",
        source: "module app { I16 main() { ASM([[in]] R0 = missing;) { MOV R0, R0 } ret 0; } }",
      },
      {
        name: "test_asm_binding_invalid_register_rejected",
        code: "vela.sem.invalidAsmRegister",
        source: "module app { I16 main() { I16 x = 1; ASM([[in]] SP = x;) { } ret x; } }",
      },
      {
        name: "test_post_increment_requires_integer_target",
        code: "vela.sem.incrementInteger",
        source: "module app { I16 main() { F16 x = 1.0; x++; ret 0; } }",
      },
      {
        name: "test_function_must_return_on_all_paths",
        code: "vela.sem.missingReturn",
        source: "module app { I16 f() { I16 x = 1; } I16 main() { ret 0; } }",
      },
      {
        name: "test_void_function_must_not_return_value",
        code: "vela.sem.returnValueInVoid",
        source: "module app { U0 f() { ret 1; } I16 main() { ret 0; } }",
      },
      {
        name: "test_non_void_return_requires_value",
        code: "vela.sem.returnMissingValue",
        source: "module app { I16 f() { ret; } I16 main() { ret 0; } }",
      },
      {
        name: "test_sizeof_unknown_type_rejected",
        code: "vela.sem.unknownType",
        source: "module app { I16 main() { ret SizeOf<Missing>(); } }",
      },
      {
        name: "test_logical_and_requires_bool_operands",
        code: "vela.sem.condition",
        source: "module app { I16 main() { if (1 && true) { ret 1; } ret 0; } }",
      },
      {
        name: "test_not_requires_bool_operand",
        code: "vela.sem.condition",
        source: "module app { I16 main() { if (!1) { ret 1; } ret 0; } }",
      },
      {
        name: "test_bool_equality_rejects_integer",
        code: "vela.sem.comparisonOperands",
        source: "module app { I16 main() { if (true == 1) { ret 1; } ret 0; } }",
      },
      {
        name: "test_init_arity_rejected",
        code: "vela.sem.arity",
        source: "module app { class Box { OnAlloc(I16 value) {} } I16 main() { Box box = Init<Box>(); Free(box); ret 0; } }",
      },
      {
        name: "test_init_argument_type_rejected",
        code: "vela.sem.argumentType",
        source: "module app { class Box { OnAlloc(I16 value) {} } I16 main() { Box box = Init<Box>(value: null); Free(box); ret 0; } }",
      },
      {
        name: "test_init_unknown_class_rejected",
        code: "vela.sem.unknownType",
        source: "module app { I16 main() { Init<Missing>(); ret 0; } }",
      },
    ];

    try {
      for (const item of accepted) {
        const path = join(tempRoot, `${item.name}.vl`);
        const compiled = await runCompiler(path, path.replace(/\.vl$/u, ".de1"), root, root, item.source);
        expect(compiled.ok, `${item.name}: ${compiled.stderr}`).toBe(true);

        const index = new WorkspaceIndex(resolve("."));
        index.configure([root], { requireMainDiagnostic: "off" });
        const state = index.updateOpenDocument(pathToFileURL(path).toString(), item.source);
        expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1), item.name).toEqual([]);
      }

      for (const item of rejected) {
        const path = join(tempRoot, `${item.name}.vl`);
        const compiled = await runCompiler(path, path.replace(/\.vl$/u, ".de1"), root, root, item.source);
        expect(compiled.ok, `${item.name} unexpectedly compiled`).toBe(false);

        const index = new WorkspaceIndex(resolve("."));
        index.configure([root], { requireMainDiagnostic: "off" });
        const state = index.updateOpenDocument(pathToFileURL(path).toString(), item.source);
        // The LSP's first error is the compiler's: same text, same line (PROMPT 3.10).
        const first = state.analysis.diagnostics.find((diagnostic) => diagnostic.severity === 1);
        const reported = FIRST_COMPILER_ERROR.exec(compiled.stderr);
        expect(first?.code, `${item.name}: ${compiled.stderr}`).toBe(item.code);
        expect(first && [first.message, first.range.start.line], item.name).toEqual(reported && [reported[1], Number(reported[2])]);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    // One Python compiler process per case, run in sequence: about 30 s on a typical machine.
  }, 120_000);
});
