import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { completions, definition, hover, signatureHelp, typeDefinition } from "../lsp/features.js";
import { Lexer } from "../vela/lexer.js";
import { TokenKind, typeToString } from "../vela/model.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

function position(source: string, needle: string, offset = 0) {
  const start = source.indexOf(needle);
  if (start < 0) throw new Error(`Missing marker: ${needle}`);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function fixture(source: string, missingStdlib = false) {
  const root = mkdtempSync(join(tmpdir(), "vela-static-bool-"));
  const index = new WorkspaceIndex(resolve("."));
  index.configure([root], {
    projectRoot: root, stdlibPath: missingStdlib ? join(root, "missing-stdlib") : resolve("..", "..", "stdlib"),
    requireMainDiagnostic: "off",
  }, { useRepoRootFallback: false });
  const uri = pathToFileURL(join(root, "app.vl")).href;
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, state, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function markdown(value: unknown): string {
  return typeof value === "string" ? value : value && typeof value === "object" && "value" in value ? String(value.value) : "";
}

describe("static Bool objects", () => {
  it("lexes truth names as ordinary source identifiers", () => {
    expect(new Lexer("true false", "file:///truth.vl").tokenize().tokens.map((token) => token.kind))
      .toEqual([TokenKind.Identifier, TokenKind.Identifier, TokenKind.Eof]);
  });

  it("supports real object values across arguments, returns, assignments, fields and methods", () => {
    const source = `module app {
      class Holder { Bool flag; OnAlloc(Bool seed) { flag = seed; } }
      Bool Echo(Bool flag) { ret flag; }
      U0 main() {
        Bool flag = true;
        Holder holder = Init<Holder>(seed: false);
        flag = Echo(1 == 1); holder.flag = !false;
        Echo(true); Echo(false || true && flag); Echo(holder.flag);
        I16 payload = true.ToInt();
        Free(true); Free(false); Free(flag); Free(holder);
      }
    }`;
    const result = fixture(source);
    try {
      expect(result.state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
      const truth = result.state.analysis.visibleSymbols.find((symbol) => symbol.name === "true")!;
      expect(truth).toMatchObject({ kind: "global", staticObject: true, moduleName: "bool" });
      expect(typeToString(truth.type)).toBe("Ptr<Bool>");
      expect(truth.uri.replaceAll("\\", "/")).toMatch(/stdlib\/types\/bool\.vl$/u);
      const boolExpressions = result.state.analysis.expressionTypes.filter(({ range }) => ["1 == 1", "!false", "false || true && flag"].includes(source.slice(range.start.offset, range.end.offset)));
      expect(boolExpressions).toHaveLength(3);
      expect(boolExpressions.map(({ type }) => typeToString(type))).toEqual(Array(3).fill("Ptr<Bool>"));
    } finally { result.cleanup(); }
  });

  it("provides source navigation, source hover, completion and method signatures", () => {
    const source = "module app { U0 main() { Bool flag = true; I16 value = true.ToInt(); Free(flag); } }";
    const result = fixture(source);
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const truthPosition = position(source, "true;");
      const truth = result.state.analysis.visibleSymbols.find((symbol) => symbol.name === "true")!;
      expect(definition(result.index, result.uri, truthPosition)).toEqual([expect.objectContaining({ uri: "vela-stdlib:/types/bool.vl" })]);
      expect(typeDefinition(result.index, result.uri, truthPosition)).toEqual([expect.objectContaining({ uri: "vela-stdlib:/types/bool.vl" })]);
      expect(markdown(hover(result.index, result.uri, truthPosition)?.contents)).toContain("[[static]] Bool true");
      expect(completions(result.index, result.uri, truthPosition).find((item) => item.label === "true")?.detail).toBe("[[static]] Bool true");
      expect(signatureHelp(result.index, result.uri, position(source, "ToInt()", "ToInt(".length))?.signatures[0]?.label).toBe("I16 Bool.ToInt()");
    } finally { result.cleanup(); }
  });

  it.each(["true = false;", "true.value = 0;", "Ptr<Ptr<Bool>> slot = &true;"])("rejects direct static writes or binding addresses: %s", (statement) => {
    const result = fixture(`module app { U0 main() { ${statement} } }`);
    try {
      expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain(statement.includes("&") ? "vela.sem.staticObjectAddress" : "vela.sem.staticObjectWrite");
    } finally { result.cleanup(); }
  });

  it("retains mutable heap Bool references and accepts guarded aliases and static Free", () => {
    const result = fixture(`module app { Bool global = true; U0 main() {
      Bool heap = Init<Bool>(val: 7); heap.value = 3; Free(heap);
      Bool borrowed = true; borrowed = false; Free(borrowed); Free(true);
      borrowed.value = 2; global = false;
    } }`);
    // The explicit heap Init<Bool> stays valid; like the compiler, the LSP only warns about it.
    try {
      expect(result.state.analysis.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.severity])).toEqual([["vela.sem.explicitBoolInit", DiagnosticSeverity.Warning]]);
    } finally { result.cleanup(); }
  });

  it("accepts generic module static objects and rejects unsupported initializers", () => {
    const source = `module app {
      class Box { I16 value; OnAlloc(I16 seed) { value = seed; } }
      [[static]] Box original = Init<Box>(seed: 7);
      [[static]] I16 scalar = 1;
      [[static]] Box missing;
      [[static]] Box dynamic = Init<Box>(seed: Read());
      I16 Read() { ret 4; }
      U0 main() { I16 value = original.value; Free(original); }
    }`;
    const result = fixture(source);
    try {
      expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
        "vela.sem.staticObjectInitializer", "vela.sem.staticObjectInitializer", "vela.sem.staticObjectArgument",
      ]);
    } finally { result.cleanup(); }
  });

  it("never treats an unrelated class named Bool as the canonical Bool", () => {
    const result = fixture("module app { class Bool {} U0 main() { Bool flag = Init<Bool>(); if (flag) {} } }");
    try { expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.ifCondition"]); } finally { result.cleanup(); }
  });

  it("respects ordinary local truth-name shadowing without loading a canonical dependency", () => {
    const result = fixture("module app { I16 main() { I16 true = 7; I16 false = 0; ret true + false; } }", true);
    try { expect(result.state.analysis.diagnostics).toEqual([]); } finally { result.cleanup(); }
  });

  it("reports a missing required canonical source dependency", () => {
    const result = fixture("module app { U0 main() { true; 1 == 1; } }", true);
    try { expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.sem.canonicalBoolDefinition"); } finally { result.cleanup(); }
  });

  it("invalidates source-dependent analysis when static declarations change", () => {
    const source = "module app { U0 main() { Bool flag = true; } }";
    const result = fixture(source);
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const boolUri = result.state.analysis.visibleSymbols.find((symbol) => symbol.name === "true")!.uri;
      const boolSource = result.index.get(boolUri)!.text;
      const originalAnalysis = result.index.get(result.uri)!.analysis;
      result.index.updateOpenDocument(boolUri, boolSource.replace("Init<Bool>(val: 1)", "Init<Bool>(val: 7)"), 1);
      expect(result.index.get(result.uri)!.analysis).not.toBe(originalAnalysis);
      expect(result.index.get(result.uri)!.analysis.diagnostics).toEqual([]);
      result.index.updateOpenDocument(boolUri, boolSource.replace("[[static]] Bool true", "Bool true"), 2);
      expect(result.index.get(result.uri)!.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.sem.canonicalBoolDefinition");
    } finally { result.cleanup(); }
  });

  it("proves canonical loop truth from its actual source initializer and constructor", () => {
    const result = fixture("module app { I16 f() { while (true) { ret 1; } } }");
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const boolUri = result.state.analysis.visibleSymbols.find((symbol) => symbol.name === "true")!.uri;
      const source = result.index.get(boolUri)!.text;
      result.index.updateOpenDocument(boolUri, source.replace("Init<Bool>(val: 1)", "Init<Bool>(val: 0)"), 1);
      expect(result.index.get(result.uri)!.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.sem.missingReturn");
      result.index.updateOpenDocument(boolUri, source.replace("value = val;", "value = 0;"), 2);
      expect(result.index.get(result.uri)!.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.sem.missingReturn");
    } finally { result.cleanup(); }
  });

  it("does not infer loop truth from a same-named local binding", () => {
    const result = fixture("module app { I16 f() { Bool true = false; while (true) { ret 1; } } }");
    try { expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.missingReturn"]); } finally { result.cleanup(); }
  });

  it.each([
    ["missing false declaration", (source: string) => source.replace(/\[\[static\]\] Bool false = Init<Bool>\(val: 0\);/u, "")],
    ["wrong truth declaration type", (source: string) => source.replace("[[static]] Bool true", "[[static]] I16 true")],
    ["nonliteral constructor argument", (source: string) => source.replace("Init<Bool>(val: 1)", "Init<Bool>(val: Missing())")],
    ["wrong Bool payload layout", (source: string) => source.replace("I8 value;", "I16 value;")],
    ["out-of-range payload", (source: string) => source.replace("Init<Bool>(val: 1)", "Init<Bool>(val: 200)")],
  ])("diagnoses malformed canonical source: %s", (_label, modify) => {
    const result = fixture("module app { U0 main() { Bool flag = true; if (flag) {} } }");
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const boolUri = result.state.analysis.visibleSymbols.find((symbol) => symbol.name === "true")!.uri;
      const source = result.index.get(boolUri)!.text;
      const modified = modify(source);
      expect(modified).not.toBe(source);
      result.index.updateOpenDocument(boolUri, modified, 1);
      expect(result.index.get(result.uri)!.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.sem.canonicalBoolDefinition");
    } finally { result.cleanup(); }
  });

  it("preserves real pointer depth and rejects dereferenced class layouts at value boundaries", () => {
    const result = fixture(`module app {
      U0 Take(Bool value) {}
      U0 main() { Bool value = true; Bool invalid = *value; Take(*value); Take(1); }
    }`);
    try {
      // PROMPT 3.6: `*value` is the Bool class layout, not a Bool reference, so the initializer gets the
      // compiler's Bool-specific message ("cannot initialise Bool from Bool; use true, false, or a comparison").
      expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
        "vela.sem.boolInitializer", "vela.sem.argumentType", "vela.sem.argumentType",
      ]);
    } finally { result.cleanup(); }
  });

  it("keeps caller scopes private when only imported signatures mention Bool", () => {
    const result = fixture("module app { import stdlib::{math}; U0 main() { Free(IsEven(2)); Bool unknown; } }");
    try {
      expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.unknownType"]);
      expect(result.state.analysis.visibleSymbols.some((symbol) => symbol.name === "true")).toBe(false);
    } finally { result.cleanup(); }
  });

  it("keeps bare Bool subject to normal import rules", () => {
    const result = fixture("module app { U0 main() { Bool unknown; } }");
    try { expect(result.state.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.unknownType"]); } finally { result.cleanup(); }
  });

  it("respects truth-name values supplied by ordinary imports", () => {
    const result = fixture("module app {}", true);
    try {
      const dependency = new URL("./lib/truth.vl", result.uri).href;
      result.index.updateOpenDocument(dependency, "module truth { I16 true = 7; }", 1);
      const state = result.index.updateOpenDocument(result.uri, "module app { import lib::{truth}; I16 main() { ret true; } }", 1);
      expect(state.analysis.diagnostics).toEqual([]);
      expect(state.analysis.visibleSymbols.find((symbol) => symbol.name === "true")?.uri).toBe(dependency);
    } finally { result.cleanup(); }
  });

  it("propagates static-source changes through private transitive signature dependencies", () => {
    const result = fixture("module app { import stdlib::{math}; U0 main() { if (IsEven(2)) {} } }");
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const boolUri = result.state.analysis.symbols.find((symbol) => symbol.name === "true")!.uri;
      const source = result.index.get(boolUri)!.text;
      const previous = result.index.get(result.uri)!.analysis;
      result.index.updateOpenDocument(boolUri, source.replace("Init<Bool>(val: 1)", "Init<Bool>(val: 7)"), 1);
      expect(result.index.get(result.uri)!.analysis).not.toBe(previous);
      expect(result.index.get(result.uri)!.analysis.diagnostics).toEqual([]);
      result.index.updateOpenDocument(boolUri, source.replace("[[static]] Bool true", "Bool true"), 2);
      expect(result.index.get(result.uri)!.analysis.diagnostics.map((diagnostic) => diagnostic.code)).toContain("vela.sem.canonicalBoolDefinition");
      expect(result.index.get(result.uri)!.analysis.visibleSymbols.some((symbol) => symbol.name === "Bool")).toBe(false);
    } finally { result.cleanup(); }
  });

  it("does not expose a destructor call edge for direct static Free", () => {
    const result = fixture(`module app {
      class Box { OnFree {} }
      [[static]] Box shared = Init<Box>();
      U0 main() { Free(shared); Box owned = Init<Box>(); Free(owned); }
    }`);
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const destructorEdges = result.state.analysis.callEdges.filter((edge) => edge.to.name === "OnFree");
      expect(destructorEdges).toHaveLength(1);
      expect(result.state.text.slice(destructorEdges[0]!.range.start.offset, destructorEdges[0]!.range.end.offset)).toBe("Free(owned);");
    } finally { result.cleanup(); }
  });
});
