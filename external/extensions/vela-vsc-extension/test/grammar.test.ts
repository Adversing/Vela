import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { INITIAL, parseRawGrammar, Registry, type IGrammar } from "vscode-textmate";
import { loadWASM, OnigScanner, OnigString } from "vscode-oniguruma";

const root = resolve(process.cwd());

let grammar: IGrammar;
let asmGrammar: IGrammar;

beforeAll(async () => {
  const wasmPath = join(root, "node_modules", "vscode-oniguruma", "release", "onig.wasm");
  const wasm = readFileSync(wasmPath);
  await loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));

  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new OnigScanner(patterns),
      createOnigString: (text) => new OnigString(text),
    }),
    loadGrammar: (scopeName) => {
      const file = scopeName === "source.vela.asm"
        ? join(root, "syntaxes", "vela-asm.tmLanguage.json")
        : join(root, "syntaxes", "vela.tmLanguage.json");
      return Promise.resolve(parseRawGrammar(readFileSync(file, "utf8"), file));
    },
  });

  const loaded = await registry.loadGrammar("source.vela");
  if (!loaded) {
    throw new Error("source.vela grammar failed to load");
  }
  grammar = loaded;
  const loadedAsm = await registry.loadGrammar("source.vela.asm");
  if (!loadedAsm) {
    throw new Error("source.vela.asm grammar failed to load");
  }
  asmGrammar = loadedAsm;
});

describe("Vela TextMate grammar", () => {
  it("tokenizes representative Vela constructs", () => {
    const tokens = tokenize([
      "module sample {",
      "    import stdlib::types::{int, bool};",
      "    class Box {",
      "        [[get, set]] I16 value;",
      "        OnAlloc(I16 initial) { value = initial; }",
      "        I16 Read() { ret self.value; }",
      "    }",
      "    I16 main() {",
      "        I16 hex = 0xFF;",
      "        I16 hexPrefix = 0x_CA;",
      "        I16 binPrefix = 0b_1010;",
      "        I16 badDecimal = 1__2;",
      "        I16 badHex = 0x__CA;",
      "        I16 badBinary = 0b__1010;",
      "        I16 this;",
      "        F16 flt = 3.14e-2;",
      "        F16 whole = 1.;",
      "        F16 scaled = 1.e2;",
      "        F16 big = 1_000.;",
      "        F16 expUnderscore = 1e2_3;",
      "        F16 fullUnderscore = 1_2e3_4;",
      "        F16 invalid = 1._2;",
      "        U8 ch = '\\n';",
      "        Ptr<U8> text = \"hello\\n\";",
      "        Ptr<U8> broken = \"unterminated",
      "        I16 afterBroken = 1;",
      "        ASM(",
      "            [[in]] R0 = hex;",
      "            [[in]] SP = hex;",
      "            [[out]] R10 = hex;",
      "            [[out]] R0 = hex;",
      "        ) {",
      "            LOAD R0, 1.",
      "            MOV R10, V2",
      "            MOV PC, R14",
      "            MOV R0, \"unterminated",
      "            ADD R0, R1",
      "            ABS R0, R0",
      "        }",
      "        Print(hex);",
      "        ret this.value;",
      "        ret hex;",
      "    }",
      "}",
      "# invalid hash comment",
      "// slash comment",
    ]);

    expectToken(tokens, "module", "keyword.control.module.vela");
    expectToken(tokens, "sample", "entity.name.namespace.vela");
    expectToken(tokens, "class", "storage.type.class.vela");
    expectToken(tokens, "Box", "entity.name.type.class.vela");
    expectToken(tokens, "get", "entity.other.attribute-name.vela");
    expectToken(tokens, "set", "entity.other.attribute-name.vela");
    expectToken(tokens, "self", "variable.language.self.vela");
    expectToken(tokens, "I16", "entity.name.type.primitive.vela");
    expectToken(tokens, "0xFF", "constant.numeric.integer.hexadecimal.vela");
    expectToken(tokens, "0x_CA", "constant.numeric.integer.hexadecimal.vela");
    expectToken(tokens, "0b_1010", "constant.numeric.integer.binary.vela");
    expectNoToken(tokens, "1__2", "constant.numeric.integer.decimal.vela", "badDecimal");
    expectNoToken(tokens, "0x__CA", "constant.numeric.integer.hexadecimal.vela", "badHex");
    expectNoToken(tokens, "0b__1010", "constant.numeric.integer.binary.vela", "badBinary");
    expectToken(tokens, "this", "invalid.illegal.reserved-name.vela");
    expectNoToken(tokens, "this", "variable.other.member.vela", "I16 this;");
    expectToken(tokens, "3.14e-2", "constant.numeric.float.vela");
    expectToken(tokens, "1.", "constant.numeric.float.vela");
    expectToken(tokens, "1.e2", "constant.numeric.float.vela");
    expectToken(tokens, "1_000.", "constant.numeric.float.vela");
    expectToken(tokens, "1e2_3", "constant.numeric.float.vela");
    expectToken(tokens, "1_2e3_4", "constant.numeric.float.vela");
    expectNoToken(tokens, "1.", "constant.numeric.float.vela", "1._2");
    expectToken(tokens, "'\\n'", "string.quoted.single.vela");
    expectScopeForTextContaining(tokens, "hello", "string.quoted.double.vela");
    expectToken(tokens, "afterBroken", "variable.other.readwrite.vela");
    expectToken(tokens, "R0", "variable.language.register.vela.asm");
    expectToken(tokens, "SP", "invalid.illegal.asm-binding-register.vela");
    expectToken(tokens, "R10", "invalid.illegal.asm-binding-register.vela");
    expectToken(tokens, "R10", "variable.language.register.vela.asm");
    expectToken(tokens, "PC", "variable.language.register.vela.asm");
    expectToken(tokens, "R14", "variable.language.register.vela.asm");
    expectToken(tokens, "V2", "constant.numeric.immediate.vela.asm");
    expectNoToken(tokens, "1.", "constant.numeric.float.vela.asm", "LOAD R0, 1.");
    expectNoToken(tokens, "LOAD", "keyword.mnemonic.vela.asm", "LOAD R0, 1.");
    expectToken(tokens, "ADD", "keyword.mnemonic.vela.asm");
    expectToken(tokens, "R1", "variable.language.register.vela.asm");
    expectToken(tokens, "ABS", "keyword.mnemonic.vela.asm");
    expectToken(tokens, "Print", "support.function.prelude.vela");
    expectScopeForTextContaining(tokens, "invalid hash comment", "invalid.illegal.hash-comment.vela");
    expectNoCommentScopeForLine(tokens, "invalid hash comment");
    expectScopeForTextContaining(tokens, "slash comment", "comment.line.double-slash.vela");
  });

  it("scopes line, block, and documentation comments without leaking into literals", () => {
    const tokens = tokenize([
      "// Vela line comment",
      "/* inline block */ I16 x = 1;",
      "/* multiline block",
      "   continues here */ I16 y = 2;",
      "/* outer /* nested marker */ I16 afterFirstClose = 3;",
      "import stdlib/* import gap */::types::{int};",
      "[[get, /* tag gap */ set]] I16 tagged;",
      "/*@docs",
      "# Markdown heading",
      "Uses **bold**, *italic*, and inline $x^2$.",
      "*/",
      "I16 documented() { ret 1; }",
      "/* @docs is ordinary */ I16 ordinary() { ret 1; }",
      "/*@docsfoo is ordinary */ I16 prefixedOrdinary() { ret 1; }",
      'Ptr<U8> markers = "// /*@docs */ #";',
      "U8 hash = '#';",
      "I16 invalidHashImmediate = #5;",
      "# legacy Vela hash comment",
    ]);

    expectScopeForTextContaining(tokens, "Vela line comment", "comment.line.double-slash.vela");
    expectScopeForTextContaining(tokens, "inline block", "comment.block.vela");
    expectScopeForTextContaining(tokens, "multiline block", "comment.block.vela");
    expectScopeForTextContaining(tokens, "continues here", "comment.block.vela");
    expectScopeForTextContaining(tokens, "nested marker", "comment.block.vela");
    expectToken(tokens, "afterFirstClose", "variable.other.readwrite.vela");
    expectScopeForTextContaining(tokens, "import gap", "comment.block.vela");
    expectScopeForTextContaining(tokens, "tag gap", "comment.block.vela");
    expectScopeForTextContaining(tokens, "Markdown heading", "comment.block.documentation.vela");
    expectScopeForTextContaining(tokens, "inline $x^2$", "comment.block.documentation.vela");
    expectNoScopeForLine(tokens, "Markdown heading", "invalid.illegal.hash-comment.vela");
    expectScopeForTextContaining(tokens, "@docs is ordinary", "comment.block.vela");
    expectNoScopeForLine(tokens, "@docs is ordinary", "comment.block.documentation.vela");
    expectScopeForTextContaining(tokens, "@docsfoo is ordinary", "comment.block.vela");
    expectNoScopeForLine(tokens, "@docsfoo is ordinary", "comment.block.documentation.vela");
    expectScopeForTextContaining(tokens, "// /*@docs */ #", "string.quoted.double.vela");
    expectScopeForTextContaining(tokens, "'#'", "string.quoted.single.vela");
    expectNoScopeForLine(tokens, "markers =", "comment");
    expectNoScopeForLine(tokens, "markers =", "invalid.illegal.hash-comment.vela");
    expectNoScopeForLine(tokens, "hash =", "invalid.illegal.hash-comment.vela");
    expectScopeForTextContaining(tokens, "#5", "invalid.illegal.hash-comment.vela");
    expectNoScopeForLine(tokens, "invalidHashImmediate", "constant.numeric.immediate.vela.asm");
    expectScopeForTextContaining(tokens, "legacy Vela hash comment", "invalid.illegal.hash-comment.vela");
    expectNoCommentScopeForLine(tokens, "legacy Vela hash comment");
  });

  it("accepts hash-prefixed shift amounts but rejects other hashes inside inline ASM", () => {
    const tokens = tokenize([
      "module inlineAsm {",
      "    U0 main() {",
      "        ASM() {",
      "            MOV R0, R1 # invalid inline hash comment",
      "            MOV R0, #5",
      "            LSL R0, R1, #5",
      "            ADD R2, R3, R4, LSR # V1_0",
      "            ADD R0, R1, R2, LSL /* gap */ #5",
      "            SUB R3, R4, R5, ASR /* first */ /* second */ #VB +101",
      "            /* prefix */ ROR R5, R6, #7",
      "            /* multiline prefix",
      "               closes here */ SUB R7, R8, R9, ASR # V2",
      "            LSR R0, R1, #V +5",
      "            LSL R0, R1, #V B101",
      "            /* prefix */ MOV R0, #5",
      "            /* prefix */ MOV R0, R1 # trailing hash text",
      "            MOV R0, #5 // LSL #2",
      "            /* LSL #2 */ MOV R0, #5",
      '            MOV R0, "LSL #2" #5',
      "            MOV R0, R1 // valid inline Vela comment",
      "            // line comment containing #5",
      "            /* inline ASM block",
      "               contains #5 and continues */ ADD R0, R1",
      '            TEXT "#5 string data"',
      '            TEXT "unterminated #5',
      "            # invalid after unterminated string",
      "        }",
      "        ret;",
      "    }",
      "}",
    ]);

    expectScopeForTextContaining(tokens, "invalid inline hash comment", "invalid.illegal.hash-comment.vela");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", "MOV R0, #5");
    expectTokenOnLine(tokens, "#5", "constant.numeric.immediate.vela.asm", "LSL R0, R1, #5");
    expectTokenOnLine(tokens, "# V1_0", "constant.numeric.immediate.vela.asm", "LSR # V1_0");
    expectTokenOnLine(tokens, "#5", "constant.numeric.immediate.vela.asm", "LSL /* gap */ #5");
    expectTokenOnLine(tokens, "#VB +101", "constant.numeric.immediate.vela.asm", "ASR /* first */ /* second */ #VB +101");
    expectTokenOnLine(tokens, "#7", "constant.numeric.immediate.vela.asm", "prefix */ ROR R5, R6, #7");
    expectTokenOnLine(tokens, "# V2", "constant.numeric.immediate.vela.asm", "closes here */ SUB R7, R8, R9, ASR # V2");
    expectTokenOnLine(tokens, "#V +5", "constant.numeric.immediate.vela.asm", "LSR R0, R1, #V +5");
    expectScopeForTextOnLine(tokens, "#V B101", "invalid.illegal.hash-comment.vela.asm", "LSL R0, R1, #V B101");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", "prefix */ MOV R0, #5");
    expectScopeForTextOnLine(tokens, "trailing hash text", "invalid.illegal.hash-comment.vela.asm", "prefix */ MOV R0, R1 # trailing hash text");
    expectTokenOnLine(tokens, "#5 // LSL #2", "invalid.illegal.hash-comment.vela.asm", "MOV R0, #5 // LSL #2");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", "LSL #2 */ MOV R0, #5");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", 'MOV R0, "LSL #2" #5');
    expectScopeForTextContaining(tokens, "invalid after unterminated string", "invalid.illegal.hash-comment.vela.asm");
    expectNoScopeForLine(tokens, "invalid inline hash comment", "comment.line.number-sign.vela.asm");
    expectScopeForTextContaining(tokens, "valid inline Vela comment", "comment.line.double-slash.vela");
    expectScopeForTextContaining(tokens, "line comment containing #5", "comment.line.double-slash.vela");
    expectScopeForTextContaining(tokens, "inline ASM block", "comment.block.vela");
    expectScopeForTextContaining(tokens, "contains #5 and continues", "comment.block.vela");
    expectScopeForTextContaining(tokens, "#5 string data", "string.quoted.double.vela.asm");
    expectNoScopeForLine(tokens, "line comment containing #5", "constant.numeric.immediate.vela.asm");
    expectNoScopeForLine(tokens, "contains #5 and continues", "constant.numeric.immediate.vela.asm");
    expectNoScopeForLine(tokens, "#5 string data", "constant.numeric.immediate.vela.asm");
    expectNoScopeForLine(tokens, "#5 string data", "invalid.illegal.hash-comment.vela");
  });

  it("scopes the segments of `a::b::C` paths in types and expressions as namespaces", () => {
    const tokens = tokenize([
      "module app {",
      "    alias Coord <- geo::Point;",
      "    I16 Sum(Ptr<geo::Point> p) { ret 0; }",
      "    I16 main() {",
      "        pkg::geo::Point p = Init<pkg::geo::Point>(x: 1);",
      "        I16 a = stdlib::math::Abs(-5) + geo::Origin + SizeOf<geo::Point>();",
      "        ret Cast<geo::Point>(p).x;",
      "    }",
      "}",
    ]);

    for (const [segment, line] of [
      ["geo", "alias Coord <- geo::Point;"],
      ["geo", "Ptr<geo::Point> p"],
      ["pkg", "pkg::geo::Point p ="],
      ["geo", "pkg::geo::Point p ="],
      ["stdlib", "stdlib::math::Abs(-5)"],
      ["math", "stdlib::math::Abs(-5)"],
      ["geo", "ret Cast<geo::Point>(p).x;"],
    ] as const) {
      expectTokenOnLine(tokens, segment, "entity.name.namespace.vela", line);
      expectNoToken(tokens, segment, "entity.name.type.vela", line);
    }
    expectTokenOnLine(tokens, "::", "keyword.operator.path.vela", "stdlib::math::Abs(-5)");
    expectTokenOnLine(tokens, "Point", "entity.name.type.vela", "pkg::geo::Point p =");
    expectTokenOnLine(tokens, "p", "variable.other.readwrite.vela", "pkg::geo::Point p =");
    expectTokenOnLine(tokens, "Point", "entity.name.type.vela", "Ptr<geo::Point> p");
    expectTokenOnLine(tokens, "Point", "entity.name.type.vela", "SizeOf<geo::Point>()");
  });

  it("scopes import trees with nested braces, `*` and a trailing comma", () => {
    const tokens = tokenize([
      "module app {",
      "    import pkg::{",
      "        geo::{Point, Area},",
      "        shapes::*,",
      "        *,",
      "    };",
      "    import stdlib::math::{Abs};",
      "    I16 main() { ret 0; }",
      "}",
    ]);

    for (const [name, line] of [["pkg", "import pkg::{"], ["geo", "geo::{Point, Area},"], ["Point", "geo::{Point, Area},"], ["shapes", "shapes::*,"], ["math", "import stdlib::math::{Abs};"], ["Abs", "import stdlib::math::{Abs};"]] as const) {
      expectTokenOnLine(tokens, name, "entity.name.namespace.import.vela", line);
      expectTokenOnLine(tokens, name, "meta.import.vela", line);
    }
    expectTokenOnLine(tokens, "{", "punctuation.definition.import-list.vela", "geo::{Point, Area},");
    expectTokenOnLine(tokens, "*", "keyword.operator.wildcard.vela", "shapes::*,");
    expectTokenOnLine(tokens, "*", "keyword.operator.wildcard.vela", "        *,");
    expectTokenOnLine(tokens, ",", "punctuation.definition.import-list.vela", "        *,");
    expectTokenOnLine(tokens, "}", "punctuation.definition.import-list.vela", "    };");
    expectTokenOnLine(tokens, ";", "punctuation.terminator.statement.vela", "    };");
    // The tree ends at `;`: the next declaration is not part of the import.
    expectNoToken(tokens, "main", "meta.import.vela", "I16 main()");
    expectTokenOnLine(tokens, "main", "entity.name.function.vela", "I16 main()");
  });

  it("scopes tags before functions, methods, classes, types, aliases and modules", () => {
    const lines = [
      "[[visible]] module app {",
      "    [[visible]] module inner { }",
      "    [[visible]] alias Word <- I16;",
      "    [[visible]] type Shape { [[visible]] skeleton I16 Area(); }",
      "    [[visible]] class Box { [[visible]] I16 Read() { ret 0; } [[get, visible]] I16 value; }",
      "    [[visible]] I16 Twice(I16 v) { ret v + v; }",
      "}",
    ];
    const tokens = tokenize(lines);

    for (const line of lines.slice(0, -1)) {
      expectTokenOnLine(tokens, "visible", "entity.other.attribute-name.vela", line.trim());
      expectTokenOnLine(tokens, "[[", "punctuation.definition.attribute.begin.vela", line.trim());
    }
    expectTokenOnLine(tokens, "app", "entity.name.namespace.vela", "[[visible]] module app");
    expectTokenOnLine(tokens, "Word", "entity.name.type.alias.vela", "alias Word");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.interface.vela", "type Shape");
    expectTokenOnLine(tokens, "Box", "entity.name.type.class.vela", "class Box");
    expectTokenOnLine(tokens, "Read", "entity.name.function.vela", "I16 Read()");
    expectTokenOnLine(tokens, "get", "entity.other.attribute-name.vela", "[[get, visible]] I16 value;");
    expectTokenOnLine(tokens, "Twice", "entity.name.function.vela", "I16 Twice(");
  });

  it("scopes nested modules like top-level modules", () => {
    const tokens = tokenize([
      "module app {",
      "    module inner {",
      "        [[visible]] module deep {",
      "            I16 Leaf() { ret 1; }",
      "        }",
      "    }",
      "    I16 main() { ret inner::deep::Leaf(); }",
      "}",
    ]);

    expectTokenOnLine(tokens, "module", "keyword.control.module.vela", "    module inner {");
    expectTokenOnLine(tokens, "inner", "entity.name.namespace.vela", "    module inner {");
    expectTokenOnLine(tokens, "deep", "entity.name.namespace.vela", "[[visible]] module deep {");
    expectTokenOnLine(tokens, "Leaf", "entity.name.function.vela", "I16 Leaf()");
    expectTokenOnLine(tokens, "inner", "entity.name.namespace.vela", "ret inner::deep::Leaf();");
    expectTokenOnLine(tokens, "deep", "entity.name.namespace.vela", "ret inner::deep::Leaf();");
  });

  it("scopes the parent of a class, a type and an OnAlloc initializer, qualified or not", () => {
    const tokens = tokenize([
      "module app {",
      "    type Named : base::Thing { }",
      "    class Label : pkg::geo::Point {",
      "        I16 size;",
      "        OnAlloc(I16 l) : pkg::geo::Point(x: l, y: Twice(l)) { size = l; }",
      "    }",
      "    class Plain : Label {",
      "        OnAlloc() : Label(l: 1) { }",
      "    }",
      "}",
    ]);

    expectTokenOnLine(tokens, "Thing", "entity.other.inherited-class.vela", "type Named : base::Thing");
    expectTokenOnLine(tokens, "base", "entity.name.namespace.vela", "type Named : base::Thing");
    expectTokenOnLine(tokens, "Point", "entity.other.inherited-class.vela", "class Label : pkg::geo::Point");
    expectTokenOnLine(tokens, "pkg", "entity.name.namespace.vela", "class Label : pkg::geo::Point");
    expectTokenOnLine(tokens, "geo", "entity.name.namespace.vela", "class Label : pkg::geo::Point");
    expectTokenOnLine(tokens, "OnAlloc", "keyword.declaration.vela", "OnAlloc(I16 l) :");
    expectTokenOnLine(tokens, ":", "punctuation.separator.colon.vela", "OnAlloc(I16 l) :");
    expectTokenOnLine(tokens, "Point", "entity.other.inherited-class.vela", "OnAlloc(I16 l) : pkg::geo::Point(");
    expectTokenOnLine(tokens, "geo", "entity.name.namespace.vela", "OnAlloc(I16 l) : pkg::geo::Point(");
    expectTokenOnLine(tokens, "Label", "entity.other.inherited-class.vela", "OnAlloc() : Label(l: 1)");
    // A call inside the initializer's arguments is not a parent.
    expectNoToken(tokens, "Twice", "entity.other.inherited-class.vela", "y: Twice(l)");
  });

  it("tokenizes language reference constructs used by real Vela projects", () => {
    const tokens = tokenize([
      "module advanced {",
      "    import stdlib::{math};",
      "    import stdlib::types::{*};",
      "    alias Word <- Ptr<I16>;",
      "    I16 global = 7;",
      "    type Shape {",
      "        skeleton I16 Area();",
      "    }",
      "    class Square : Shape {",
      "        [[visible]] I16 side;",
      "        OnFree() { }",
      "        I16 Area() {",
      "            ret side * side;",
      "        }",
      "    }",
      "    I16 main() {",
      "        Ptr<I16> p = &global;",
      "        I16 y = *p;",
      "        p[0] += 1;",
      "        {p, p}.Touch();",
      "        I16 bits = Cast<I16>(SizeOf<Ptr<I16>>());",
      "        ret y;",
      "    }",
      "}",
    ]);

    expectToken(tokens, "*", "keyword.operator.wildcard.vela");
    expectToken(tokens, "<-", "keyword.operator.vela");
    expectToken(tokens, "visible", "entity.other.attribute-name.vela");
    expectToken(tokens, "skeleton", "keyword.declaration.vela");
    expectToken(tokens, "Area", "entity.name.function.vela");
    expectToken(tokens, "OnFree", "keyword.declaration.vela");
    expectToken(tokens, "&", "keyword.operator.vela");
    expectToken(tokens, "+=", "keyword.operator.vela");
    expectToken(tokens, "Cast", "support.function.prelude.vela");
    expectToken(tokens, "SizeOf", "support.function.prelude.vela");
    expectToken(tokens, "global", "variable.other.readwrite.vela");
    expectToken(tokens, "y", "variable.other.readwrite.vela");
    expectNoToken(tokens, "global", "variable.other.member.vela", "I16 global = 7;");
    expectNoToken(tokens, "y", "variable.other.member.vela", "I16 y = *p;");
  });

  it("marks the unsupported receiver name this as illegal", () => {
    const tokens = tokenize([
      "module this {",
      "    import this::{foo};",
      "    import pkg::{this};",
      "    alias this <- I16;",
      "    type this { skeleton U0 this(); }",
      "    class this {",
      "        I16 this;",
      "        U0 this() { ret; }",
      "        U0 Read(I16 value) { ret this.value; }",
      "    }",
      "}",
    ]);

    const illegalThisTokens = tokens.filter((token) =>
      token.text === "this" && token.scopes.some((scope) => scope.includes("invalid.illegal.reserved-name.vela"))
    );
    expect(illegalThisTokens.length).toBeGreaterThanOrEqual(9);
    expectNoToken(tokens, "this", "entity.name.namespace.vela", "module this");
    expectNoToken(tokens, "this", "entity.name.namespace.import.vela", "import this");
    expectNoToken(tokens, "this", "entity.name.namespace.import.vela", "import pkg::{this}");
    expectNoToken(tokens, "this", "entity.name.type.class.vela", "class this");
    expectNoToken(tokens, "this", "entity.name.type.alias.vela", "alias this");
    expectNoToken(tokens, "this", "entity.name.function.vela", "U0 this()");
    expectNoToken(tokens, "this", "variable.other.member.vela", "I16 this;");
  });

  it("tokenizes assembly comments and contextual hash-prefixed shift amounts", () => {
    const tokens = tokenizeWithGrammar(asmGrammar, [
      "SpAcE:",
      "message = 'hello'",
      "buffer: 16",
      "MaIn:",
      "start:",
      "    mov le, V+12 // supported line comment",
      "    /* supported block comment",
      "       across lines */",
      "    aDdNe HEX, lr, VB-101",
      "    fadd r0, r1, F-.5e+1",
      "    MOV R15, R14",
      "    LOAD R0, 0x10 # invalid hash comment",
      "    MOV R0, #5",
      "    LSL R0, R1, #5",
      "    ROR R2, # V1_0",
      "    ADD R3, R4, R5, ASR #VB0_101",
      "    ADD R0, R1, R2, LSL /* gap */ #5",
      "    SUB R3, R4, R5, ASR /* first */ /* second */ #VB +101",
      "    LSR R6, R7, #+5",
      "    /* prefix */ LSL R8, R9, #10",
      "    /* multiline prefix",
      "       closes here */ MOV R10, R11, ROR # V1_1",
      "    ROR R12, R13, #VB +101",
      "    ASR R12, R13, #V B101",
      "    /* prefix */ MOV R0, #5",
      "    /* prefix */ MOV R0, R1 # trailing hash text",
      "    MOV R0, #5 // LSL #2",
      "    /* LSL #2 */ MOV R0, #5",
      '    MOV R0, "LSL #2" #5',
      "    # comment-like hash remains invalid",
      "    THING R16, V2 ; not a CPU comment",
      "    // #5 is line-comment data",
      "    /* #V5 is block-comment data */",
      "    TEXT \"// /* #5 string data\"",
      "    TEXT '# char data'",
      "    TEXT \"unterminated #5",
      "    # invalid after unterminated string",
    ]);

    expectToken(tokens, "SpAcE", "entity.name.section.vela.asm");
    expectToken(tokens, "MaIn", "entity.name.section.vela.asm");
    expectToken(tokens, "start", "entity.name.label.vela.asm");
    expectToken(tokens, "message", "variable.other.definition.vela.asm");
    expectToken(tokens, "mov", "keyword.mnemonic.vela.asm");
    expectToken(tokens, "aDdNe", "keyword.mnemonic.vela.asm");
    expectToken(tokens, "fadd", "keyword.mnemonic.vela.asm");
    for (const register of ["le", "HEX", "lr", "r0", "r1", "R15", "R14"]) {
      expectToken(tokens, register, "variable.language.register.vela.asm");
    }
    expectToken(tokens, "V+12", "constant.numeric.immediate.vela.asm");
    expectToken(tokens, "VB-101", "constant.numeric.immediate.vela.asm");
    expectToken(tokens, "F-.5e+1", "constant.numeric.float.vela.asm");
    expectToken(tokens, "16", "constant.numeric.integer.decimal.vela.asm");
    expectScopeForTextContaining(tokens, "supported line comment", "comment.line.double-slash.vela.asm");
    expectScopeForTextContaining(tokens, "supported block comment", "comment.block.vela.asm");
    expectScopeForTextContaining(tokens, "across lines", "comment.block.vela.asm");
    expectScopeForTextContaining(tokens, "invalid hash comment", "invalid.illegal.hash-comment.vela.asm");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", "MOV R0, #5");
    expectTokenOnLine(tokens, "#5", "constant.numeric.immediate.vela.asm", "LSL R0, R1, #5");
    expectTokenOnLine(tokens, "# V1_0", "constant.numeric.immediate.vela.asm", "ROR R2, # V1_0");
    expectTokenOnLine(tokens, "#VB0_101", "constant.numeric.immediate.vela.asm", "ASR #VB0_101");
    expectTokenOnLine(tokens, "#5", "constant.numeric.immediate.vela.asm", "LSL /* gap */ #5");
    expectTokenOnLine(tokens, "#VB +101", "constant.numeric.immediate.vela.asm", "ASR /* first */ /* second */ #VB +101");
    expectTokenOnLine(tokens, "#+5", "constant.numeric.immediate.vela.asm", "LSR R6, R7, #+5");
    expectTokenOnLine(tokens, "#10", "constant.numeric.immediate.vela.asm", "prefix */ LSL R8, R9, #10");
    expectTokenOnLine(tokens, "# V1_1", "constant.numeric.immediate.vela.asm", "closes here */ MOV R10, R11, ROR # V1_1");
    expectTokenOnLine(tokens, "#VB +101", "constant.numeric.immediate.vela.asm", "ROR R12, R13, #VB +101");
    expectScopeForTextOnLine(tokens, "#V B101", "invalid.illegal.hash-comment.vela.asm", "ASR R12, R13, #V B101");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", "prefix */ MOV R0, #5");
    expectScopeForTextOnLine(tokens, "trailing hash text", "invalid.illegal.hash-comment.vela.asm", "prefix */ MOV R0, R1 # trailing hash text");
    expectTokenOnLine(tokens, "#5 // LSL #2", "invalid.illegal.hash-comment.vela.asm", "MOV R0, #5 // LSL #2");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", "LSL #2 */ MOV R0, #5");
    expectTokenOnLine(tokens, "#5", "invalid.illegal.hash-comment.vela.asm", 'MOV R0, "LSL #2" #5');
    expectScopeForTextContaining(tokens, "comment-like hash remains invalid", "invalid.illegal.hash-comment.vela.asm");
    expectScopeForTextContaining(tokens, "invalid after unterminated string", "invalid.illegal.hash-comment.vela.asm");
    expectNoCommentScopeForLine(tokens, "invalid hash comment");
    expectScopeForTextContaining(tokens, "#5 is line-comment data", "comment.line.double-slash.vela.asm");
    expectScopeForTextContaining(tokens, "#V5 is block-comment data", "comment.block.vela.asm");
    expectScopeForTextContaining(tokens, "// /* #5 string data", "string.quoted.double.vela.asm");
    expectScopeForTextContaining(tokens, "# char data", "string.quoted.single.vela.asm");
    expectNoScopeForLine(tokens, "#5 is line-comment data", "constant.numeric.immediate.vela.asm");
    expectNoScopeForLine(tokens, "#V5 is block-comment data", "constant.numeric.immediate.vela.asm");
    expectNoScopeForLine(tokens, "string data", "invalid.illegal.hash-comment.vela.asm");
    expectNoScopeForLine(tokens, "char data", "invalid.illegal.hash-comment.vela.asm");
    expectNoToken(tokens, "LOAD", "keyword.mnemonic.vela.asm", "LOAD R0");
    expectNoToken(tokens, "THING", "keyword.mnemonic.vela.asm", "THING R16");
    expectNoToken(tokens, "R16", "variable.language.register.vela.asm", "THING R16");
    expectNoScopeForLine(tokens, "LOAD R0", "comment.line");
    expectNoScopeForLine(tokens, "THING R16", "comment.line");
  });

  // PROMPT 3.2C: scopes the semantic tokens no longer override must come from the grammar itself.
  it("scopes static tags, generic arguments, base classes, declaration types, member calls and ASM bindings only in ASM(...)", () => {
    const tokens = tokenize([
      "module demo {",
      "    import stdlib::types::{int, bool};",
      "    class Shape {",
      "        [[get, set]] I16 width;",
      "        [[static]] I16 count = 0;",
      "        OnAlloc(I16 w) { width = w; }",
      "    }",
      "    class Square : Shape {",
      "        I16 Area() { ret width * width; }",
      "    }",
      "    Bool ready = Init<Bool>(val: true);",
      "    Word Twice(Handle h, Ptr<Shape> p) { ret h.Area(); }",
      "    I16 main() {",
      "        Shape s = Init<Shape>(w: 3);",
      "        Shape view = Cast<Shape>(s);",
      "        Ptr<U8> bytes = Cast<Ptr<U8>>(Malloc(SizeOf<Shape>()));",
      "        U16 size = SizeOf<I16>();",
      "        I16 total = s.Area();",
      "        ASM([[in]] R1 = total;) {",
      "            [[in]] R0 = total;",
      "            LSL R1, R0, #2",
      "        }",
      "        ret total;",
      "    }",
      "}",
    ]);

    // C.1
    expectTokenOnLine(tokens, "static", "entity.other.attribute-name.vela", "[[static]] I16 count");
    // C.2
    expectTokenOnLine(tokens, "Bool", "entity.name.type.vela", "Init<Bool>(val");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "Init<Shape>(w: 3)");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "Cast<Shape>(s)");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "SizeOf<Shape>()");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "Ptr<Shape> p");
    expectTokenOnLine(tokens, "U8", "entity.name.type.primitive.vela", "Cast<Ptr<U8>>");
    expectTokenOnLine(tokens, "I16", "entity.name.type.primitive.vela", "SizeOf<I16>()");
    expectTokenOnLine(tokens, "Init", "support.function.prelude.vela", "Init<Shape>(w: 3)");
    expectTokenOnLine(tokens, "SizeOf", "support.function.prelude.vela", "SizeOf<I16>()");
    // C.3
    expectTokenOnLine(tokens, "Shape", "entity.other.inherited-class.vela", "class Square : Shape");
    expectTokenOnLine(tokens, "Square", "entity.name.type.class.vela", "class Square : Shape");
    // C.4
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "Shape s = Init");
    expectTokenOnLine(tokens, "Word", "entity.name.type.vela", "Word Twice");
    expectTokenOnLine(tokens, "Handle", "entity.name.type.vela", "Handle h");
    expectTokenOnLine(tokens, "h", "variable.parameter.vela", "Handle h");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "Ptr<Shape> p)");
    expectTokenOnLine(tokens, "Bool", "entity.name.type.vela", "Bool ready = Init");
    expectTokenOnLine(tokens, "I16", "entity.name.type.primitive.vela", "I16 total = s.Area()");
    expectTokenOnLine(tokens, "Ptr", "entity.name.type.primitive.vela", "Ptr<U8> bytes");
    expectNoToken(tokens, "Shape", "storage.type.vela", "Shape s = Init");
    expectTokenOnLine(tokens, "Twice", "entity.name.function.vela", "Word Twice");
    expectTokenOnLine(tokens, "s", "variable.other.readwrite.vela", "Shape s = Init");
    // C.5
    expectTokenOnLine(tokens, "Area", "entity.name.function.member.vela", "I16 total = s.Area()");
    expectTokenOnLine(tokens, "Area", "entity.name.function.member.vela", "ret h.Area()");
    // C.6: the binding list of ASM(...) keeps its attribute, register and variable scopes.
    expectTokenOnLine(tokens, "in", "entity.other.attribute-name.vela", "ASM([[in]] R1 = total;)");
    expectTokenOnLine(tokens, "[[", "punctuation.definition.attribute.begin.vela", "ASM([[in]] R1 = total;)");
    expectTokenOnLine(tokens, "]]", "punctuation.definition.attribute.end.vela", "ASM([[in]] R1 = total;)");
    expectTokenOnLine(tokens, "R1", "variable.language.register.vela.asm", "ASM([[in]] R1 = total;)");
    expectTokenOnLine(tokens, "total", "variable.other.readwrite.vela", "ASM([[in]] R1 = total;)");
    // PROMPT 3.1: the body is raw DE1 assembly, so `[[in]]` written there is not a binding.
    expectNoToken(tokens, "in", "entity.other.attribute-name.vela", "    [[in]] R0 = total;");
    expectNoScopeForLine(tokens, "    [[in]] R0 = total;", "meta.attribute.vela");
    expectNoScopeForLine(tokens, "    [[in]] R0 = total;", "punctuation.definition.attribute");
    expectTokenOnLine(tokens, "LSL", "keyword.mnemonic.vela.asm", "LSL R1, R0, #2");
  });

  // PROMPT 3.2A: the server no longer emits semantic tokens for lexical categories, so the grammar must colour each one.
  it("gives every lexical category the server leaves to TextMate a scope", () => {
    const keywords = ["alias", "class", "else", "for", "if", "import", "module", "OnAlloc", "OnFree", "primitive", "ret", "skeleton", "type", "while", "ASM"];
    const tokens = tokenize([
      "module app {",
      "    import stdlib::types::{int};",
      "    // line comment",
      "    /* block comment */",
      "    /*@docs documentation comment */",
      "    alias Word <- I16;",
      "    primitive Word8;",
      "    type Shape { skeleton I16 Area(); }",
      "    class Box {",
      "        Ptr<Box> next;",
      "        OnAlloc() { next = null; }",
      "        OnFree() { }",
      "        I16 Read() { ret self.Read(); }",
      "    }",
      "    I16 main() {",
      "        I16 n = 0x1F + 42 - 0b101;",
      "        F16 f = 1.5;",
      "        U8 c = 'x';",
      "        Ptr<U8> text = \"hello\";",
      "        if (n == 1 && n != 2 || !(n < 3) && n >= 0 && n <= 9 && n > 1) { n += 1; } else { n -= 1; }",
      "        for (I16 i = 0; i < 1; i++) { n *= 2; n /= 2; n = n % 3; }",
      "        while (n > 0) { n--; }",
      "        Ptr<I16> address = &n;",
      "        ASM() {",
      "            LSL R1, R0, #2",
      "        }",
      "        ret n;",
      "    }",
      "}",
    ]);

    expectScopeForTextContaining(tokens, "line comment", "comment.line.double-slash.vela");
    expectScopeForTextContaining(tokens, "block comment", "comment.block.vela");
    expectScopeForTextContaining(tokens, "documentation comment", "comment.block.documentation.vela");
    expectScopeForTextContaining(tokens, "hello", "string.quoted.double.vela");
    expectToken(tokens, "'x'", "string.quoted.single.vela");
    expectToken(tokens, "0x1F", "constant.numeric.integer.hexadecimal.vela");
    expectToken(tokens, "42", "constant.numeric.integer.decimal.vela");
    expectToken(tokens, "0b101", "constant.numeric.integer.binary.vela");
    expectToken(tokens, "1.5", "constant.numeric.float.vela");
    expectScopeForTextContaining(tokens, "#2", "constant.numeric");
    expectToken(tokens, "null", "constant.language.null.vela");
    expectToken(tokens, "self", "variable.language.self.vela");
    for (const keyword of keywords) {
      const token = tokens.find((candidate) => candidate.text === keyword);
      expect(token, keyword).toBeDefined();
      expect(token!.scopes.some((scope) => /^(?:keyword|storage\.type)\./u.test(scope)), `${keyword}: ${token!.scopes.join(" ")}`).toBe(true);
    }
    for (const operator of ["<-", "+", "-", "==", "!=", "&&", "||", "!", "<", ">=", "<=", ">", "+=", "-=", "*=", "/=", "%", "=", "++", "--", "&"]) {
      // Generic angle brackets on Ptr<...> lines are type-parameter punctuation, not operators.
      const token = tokens.find((candidate) => candidate.text === operator && !(["<", ">"].includes(operator) && candidate.lineText.includes("Ptr<")));
      expect(token, operator).toBeDefined();
      expect(token!.scopes, operator).toContain("keyword.operator.vela");
    }
    // Plain identifiers are coloured by semantic tokens; everything lexical needs a grammar scope.
    for (const token of tokens.filter((candidate) => !/^\s*[A-Za-z_][A-Za-z0-9_]*\s*$/u.test(candidate.text))) {
      expect(token.scopes.length, `${JSON.stringify(token.text)} on ${token.lineText}`).toBeGreaterThan(1);
    }
  });

  it("never reads a keyword as the type of a declaration", () => {
    const tokens = tokenize([
      "module app {",
      "    I16 Twice(I16 x) { ret x + x; }",
      "    I16 main() {",
      "        I16 result = 1;",
      "        if (result > 0) { ret Twice(result); } else if (result < 0) { ret 1; } else result = 2;",
      "        ret result;",
      "    }",
      "}",
    ]);
    for (const lineText of ["ret Twice(result);", "else if (result < 0)", "else result = 2;", "        ret result;"]) {
      const keyword = lineText.trim().split(/\s/u)[0]!;
      expectTokenOnLine(tokens, keyword, "keyword.control.vela", lineText);
      expectNoToken(tokens, keyword, "entity.name.type", lineText);
    }
    expectNoToken(tokens, "Twice", "entity.name.function.vela", "ret Twice(result);");
    expectNoToken(tokens, "if", "entity.name.function.vela", "else if (result < 0)");
    // Declarations themselves keep their scopes.
    expectTokenOnLine(tokens, "I16", "entity.name.type.primitive.vela", "I16 result = 1;");
    expectTokenOnLine(tokens, "result", "variable.other.readwrite.vela", "I16 result = 1;");
    expectTokenOnLine(tokens, "Twice", "entity.name.function.vela", "I16 Twice(I16 x)");
  });

  it("scopes primitive types like the language server's `type` semantic tokens", () => {
    // Hovers are coloured only by this grammar; `entity.name.type` is the TextMate fallback
    // of the `type` semantic token, so hover and editor agree in every theme.
    const tokens = tokenize(["module app { U0 f(Ptr<U8> p, F16 x) { } I8 a = 1; U16 b = 2; }"]);
    for (const primitive of ["U0", "Ptr", "U8", "F16", "I8", "U16"]) {
      expectToken(tokens, primitive, "entity.name.type.primitive.vela");
      expectNoToken(tokens, primitive, "storage.type", "module app");
    }
  });

  // PROMPT 3.11: the forms of the new model.
  it("scopes type parameters and their bounds in class, function and primitive declarations", () => {
    const tokens = tokenize([
      "module app {",
      "    [[visible]] primitive Ref<T : Storeable>;",
      "    class Pair<A, B> : Base<A> {",
      "        A first;",
      "        OnAlloc(A a) : Base<A>(a) { first = a; }",
      "    }",
      "    [[intrinsic, visible]] T Make<T : geo::Shape, U>(...);",
      "    T Second<T>(T a, T b) { ret b; }",
      "}",
    ]);
    expectTokenOnLine(tokens, "Ref", "entity.name.type.primitive.vela", "primitive Ref<T : Storeable>;");
    expectTokenOnLine(tokens, "T", "entity.name.type.parameter.vela", "primitive Ref<T : Storeable>;");
    expectTokenOnLine(tokens, "Storeable", "entity.name.type.vela", "primitive Ref<T : Storeable>;");
    expectTokenOnLine(tokens, "Pair", "entity.name.type.class.vela", "class Pair<A, B>");
    for (const parameter of ["A", "B"]) {
      expectTokenOnLine(tokens, parameter, "entity.name.type.parameter.vela", "class Pair<A, B>");
    }
    expectTokenOnLine(tokens, "Base", "entity.other.inherited-class.vela", "class Pair<A, B> : Base<A>");
    expectTokenOnLine(tokens, "Base", "entity.other.inherited-class.vela", "OnAlloc(A a) : Base<A>(a)");
    expectTokenOnLine(tokens, "Make", "entity.name.function.vela", "T Make<T : geo::Shape, U>");
    expectTokenOnLine(tokens, "geo", "entity.name.namespace.vela", "T Make<T : geo::Shape, U>");
    expectTokenOnLine(tokens, "Shape", "entity.name.type.vela", "T Make<T : geo::Shape, U>");
    expectTokenOnLine(tokens, "U", "entity.name.type.parameter.vela", "T Make<T : geo::Shape, U>");
    expectTokenOnLine(tokens, "intrinsic", "entity.other.attribute-name.vela", "[[intrinsic, visible]]");
    expectTokenOnLine(tokens, "Second", "entity.name.function.vela", "T Second<T>(T a, T b)");
    expectTokenOnLine(tokens, "T", "entity.name.type.parameter.vela", "T Second<T>(T a, T b)");
    expectTokenOnLine(tokens, "b", "variable.parameter.vela", "T Second<T>(T a, T b)");
  });

  it("scopes type arguments in declarations and casts, nested and qualified", () => {
    const tokens = tokenize([
      "module app {",
      "    alias Cells <- Array<Ptr<I16>>;",
      "    U0 Fill(Pair<U8, geo::Point> p, Ref<Array<I16>> cells) { }",
      "    I16 main() {",
      "        Pair<I16, Array<B8>> pair;",
      "        Ptr<Pair<I16, U8>> q = Cast<Ptr<Pair<I16, U8>>>(Malloc(SizeOf<Pair<I16, U8>>()));",
      "        ret 0;",
      "    }",
      "}",
    ]);
    expectTokenOnLine(tokens, "Array", "entity.name.type.vela", "alias Cells <- Array<Ptr<I16>>;");
    expectTokenOnLine(tokens, "Ptr", "entity.name.type.primitive.vela", "alias Cells <- Array<Ptr<I16>>;");
    expectTokenOnLine(tokens, "I16", "entity.name.type.primitive.vela", "alias Cells <- Array<Ptr<I16>>;");
    expectTokenOnLine(tokens, "Pair", "entity.name.type.vela", "U0 Fill(Pair<U8, geo::Point> p");
    expectTokenOnLine(tokens, "geo", "entity.name.namespace.vela", "U0 Fill(Pair<U8, geo::Point> p");
    expectTokenOnLine(tokens, "Point", "entity.name.type.vela", "U0 Fill(Pair<U8, geo::Point> p");
    expectTokenOnLine(tokens, "p", "variable.parameter.vela", "U0 Fill(Pair<U8, geo::Point> p");
    expectTokenOnLine(tokens, "cells", "variable.parameter.vela", "Ref<Array<I16>> cells");
    expectTokenOnLine(tokens, "B8", "entity.name.type.primitive.vela", "Pair<I16, Array<B8>> pair;");
    expectTokenOnLine(tokens, "pair", "variable.other.readwrite.vela", "Pair<I16, Array<B8>> pair;");
    expectTokenOnLine(tokens, "q", "variable.other.readwrite.vela", "Ptr<Pair<I16, U8>> q");
    expectTokenOnLine(tokens, "Pair", "entity.name.type.vela", "Cast<Ptr<Pair<I16, U8>>>(");
    expectTokenOnLine(tokens, "Pair", "entity.name.type.vela", "SizeOf<Pair<I16, U8>>()");
    // Every angle bracket of a type argument list is its punctuation, never a comparison.
    for (const lineText of ["Array<Ptr<I16>>;", "Pair<I16, Array<B8>> pair;", "Cast<Ptr<Pair<I16, U8>>>("]) {
      const angles = tokens.filter((token) => token.lineText.includes(lineText) && /^[<>]+$/u.test(token.text));
      expect(angles.length, lineText).toBeGreaterThan(0);
      for (const angle of angles) {
        expect(angle.scopes.some((scope) => scope.startsWith("punctuation.definition.typeparameters")), `${lineText}: ${angle.scopes.join(" ")}`).toBe(true);
        expect(angle.scopes, lineText).not.toContain("keyword.operator.vela");
      }
    }
  });

  it("scopes type arguments of calls as the compiler reads `<`", () => {
    const tokens = tokenize([
      "module app {",
      "    I16 main() {",
      "        Pair<I16, U8> pair = Init<Pair<I16, U8>>(4, 5);",
      "        I16 x = Second<Pair<I16, U8>>(pair, pair).first + geo::Make<I16>(1);",
      "        ret a < b > (c);",
      "        ret a < b && c > (d);",
      "    }",
      "}",
    ]);
    expectTokenOnLine(tokens, "Init", "support.function.prelude.vela", "Init<Pair<I16, U8>>(4, 5)");
    expectTokenOnLine(tokens, "Pair", "entity.name.type.vela", "Init<Pair<I16, U8>>(4, 5)");
    expectTokenOnLine(tokens, "U8", "entity.name.type.primitive.vela", "Init<Pair<I16, U8>>(4, 5)");
    expectTokenOnLine(tokens, "Pair", "entity.name.type.vela", "Second<Pair<I16, U8>>(pair, pair)");
    expectTokenOnLine(tokens, "<", "punctuation.definition.typeparameters.begin.vela", "Second<Pair<I16, U8>>(pair, pair)");
    expectNoToken(tokens, "Second", "entity.name.type", "Second<Pair<I16, U8>>(pair, pair)");
    expectTokenOnLine(tokens, "geo", "entity.name.namespace.vela", "geo::Make<I16>(1)");
    expectTokenOnLine(tokens, "I16", "entity.name.type.primitive.vela", "geo::Make<I16>(1)");
    // `<` opens type arguments only before a closed list followed by `(`.
    expectTokenOnLine(tokens, "b", "entity.name.type.vela", "ret a < b > (c);");
    expectTokenOnLine(tokens, "<", "keyword.operator.vela", "ret a < b && c > (d);");
    expectTokenOnLine(tokens, ">", "keyword.operator.vela", "ret a < b && c > (d);");
    expectNoToken(tokens, "b", "entity.name.type", "ret a < b && c > (d);");
  });

  it("scopes primitive, true, false and Self", () => {
    const tokens = tokenize([
      "module app {",
      "    [[visible]] primitive B8;",
      "    class Node {",
      "        Ptr<Self> Me() { ret self.Pointer(); }",
      "        Self Copy() { ret self; }",
      "    }",
      "    B8 main() { ret true && !false; }",
      "}",
    ]);
    expectTokenOnLine(tokens, "primitive", "keyword.declaration.vela", "primitive B8;");
    expectTokenOnLine(tokens, "B8", "entity.name.type.primitive.vela", "primitive B8;");
    expectTokenOnLine(tokens, "Self", "entity.name.type.self.vela", "Ptr<Self> Me()");
    expectTokenOnLine(tokens, "Me", "entity.name.function.vela", "Ptr<Self> Me()");
    expectTokenOnLine(tokens, "Self", "entity.name.type.self.vela", "Self Copy()");
    expectTokenOnLine(tokens, "Copy", "entity.name.function.vela", "Self Copy()");
    expectTokenOnLine(tokens, "true", "constant.language.boolean.vela", "ret true && !false;");
    expectTokenOnLine(tokens, "false", "constant.language.boolean.vela", "ret true && !false;");
  });

  it("scopes the names of named arguments", () => {
    const tokens = tokenize([
      "module app {",
      "    I16 main() {",
      "        P one = Init<P>(seed: 1);",
      "        Pair<U8, I16> p = Init<Pair<U8, I16>>(3, y0 : 4);",
      "        Print(value: geo::Origin);",
      "        ret Clamp(x, low: 0, high: 9);",
      "    }",
      "}",
    ]);
    for (const [name, lineText] of [["seed", "(seed: 1)"], ["y0", "(3, y0 : 4)"], ["value", "Print(value:"], ["low", "low: 0"], ["high", "high: 9"]] as const) {
      expectTokenOnLine(tokens, name, "variable.parameter.argument.vela", lineText);
      expectNoToken(tokens, name, "entity.name.type", lineText);
    }
    expectTokenOnLine(tokens, ":", "punctuation.separator.colon.vela", "(seed: 1)");
    expectTokenOnLine(tokens, "geo", "entity.name.namespace.vela", "Print(value: geo::Origin)");
    expectNoToken(tokens, "geo", "variable.parameter.argument.vela", "Print(value: geo::Origin)");
  });

  it("colours the prelude's names as library types and functions, never as keywords", () => {
    const types = ["U0", "U8", "I8", "U16", "I16", "F16", "B8", "Ptr", "Ref"];
    const functions = ["Init", "Cast", "SizeOf", "Free", "Print", "Malloc"];
    const tokens = tokenize([
      "module app {",
      `    U0 Use(${types.map((name, index) => `${name === "Ptr" || name === "Ref" ? `${name}<I16>` : name} v${index}`).join(", ")}) { }`,
      `    U0 Call() { ${functions.map((name) => `${name}(x);`).join(" ")} }`,
      "}",
    ]);
    for (const name of types) {
      expectToken(tokens, name, "entity.name.type.primitive.vela");
    }
    for (const name of functions) {
      expectToken(tokens, name, "support.function.prelude.vela");
    }
    for (const token of tokens.filter((candidate) => [...types, ...functions].includes(candidate.text))) {
      expect(token.scopes.some((scope) => scope.startsWith("keyword.")), `${token.text}: ${token.scopes.join(" ")}`).toBe(false);
    }
  });
});

interface TokenSummary {
  text: string;
  lineText: string;
  scopes: string[];
}

function tokenize(lines: string[]): TokenSummary[] {
  return tokenizeWithGrammar(grammar, lines);
}

function tokenizeWithGrammar(selectedGrammar: IGrammar, lines: string[]): TokenSummary[] {
  let ruleStack = INITIAL;
  const result: TokenSummary[] = [];
  for (const line of lines) {
    const tokenized = selectedGrammar.tokenizeLine(line, ruleStack);
    for (const token of tokenized.tokens) {
      const text = line.slice(token.startIndex, token.endIndex);
      if (text.trim().length > 0) {
        result.push({ text, lineText: line, scopes: token.scopes });
      }
    }
    ruleStack = tokenized.ruleStack;
  }
  return result;
}

function expectNoScopeForLine(tokens: TokenSummary[], lineText: string, scope: string): void {
  const token = tokens.find((candidate) =>
    candidate.lineText.includes(lineText) && candidate.scopes.some((item) => item.includes(scope))
  );
  expect(token, `Expected no ${scope} scope on ${lineText}`).toBeFalsy();
}

function expectNoCommentScopeForLine(tokens: TokenSummary[], lineText: string): void {
  const token = tokens.find((candidate) =>
    candidate.lineText.includes(lineText)
    && candidate.scopes.some((scope) => scope.split(".").includes("comment"))
  );
  expect(token, `Expected no comment scope on ${lineText}`).toBeFalsy();
}

function expectToken(tokens: TokenSummary[], text: string, scope: string): void {
  const token = tokens.find((candidate) => candidate.text === text && candidate.scopes.some((item) => item.includes(scope)));
  expect(token, `Expected token ${JSON.stringify(text)} with scope ${scope}`).toBeTruthy();
}

function expectTokenOnLine(tokens: TokenSummary[], text: string, scope: string, lineText: string): void {
  const token = tokens.find((candidate) =>
    candidate.text === text
    && candidate.lineText.includes(lineText)
    && candidate.scopes.some((item) => item.includes(scope))
  );
  expect(token, `Expected token ${JSON.stringify(text)} with scope ${scope} from ${lineText}`).toBeTruthy();
}

function expectNoToken(tokens: TokenSummary[], text: string, scope: string, lineText: string): void {
  const token = tokens.find((candidate) =>
    candidate.text === text
    && candidate.lineText.includes(lineText)
    && candidate.scopes.some((item) => item.includes(scope))
  );
  expect(token, `Expected no token ${JSON.stringify(text)} with scope ${scope} from ${lineText}`).toBeFalsy();
}

function expectScopeForTextContaining(tokens: TokenSummary[], text: string, scope: string): void {
  const token = tokens.find((candidate) => candidate.text.includes(text) && candidate.scopes.some((item) => item.includes(scope)));
  expect(token, `Expected text containing ${JSON.stringify(text)} with scope ${scope}`).toBeTruthy();
}

function expectScopeForTextOnLine(tokens: TokenSummary[], text: string, scope: string, lineText: string): void {
  const token = tokens.find((candidate) =>
    candidate.text.includes(text)
    && candidate.lineText.includes(lineText)
    && candidate.scopes.some((item) => item.includes(scope))
  );
  expect(token, `Expected text containing ${JSON.stringify(text)} with scope ${scope} from ${lineText}`).toBeTruthy();
}
