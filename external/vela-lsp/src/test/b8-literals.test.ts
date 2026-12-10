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

// PROMPT 3.0 and 3.6 replace the static Bool objects: `true`, `false` and `null` are literals,
// conditions take the primitive B8, Bool is an ordinary box class of stdlib::types::bool, and
// `[[static]]` marks class members only. Each case below is the new-model counterpart of a case of
// the former static-Bool suite; every verdict and text is the compiler's.

function position(source: string, needle: string, offset = 0) {
  const start = source.indexOf(needle);
  if (start < 0) throw new Error(`Missing marker: ${needle}`);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function fixture(source: string, missingStdlib = false) {
  const root = mkdtempSync(join(tmpdir(), "vela-b8-literals-"));
  const index = new WorkspaceIndex(resolve("."));
  index.configure([root], {
    projectRoot: root, stdlibPath: missingStdlib ? join(root, "missing-stdlib") : resolve("..", "..", "stdlib"),
    requireMainDiagnostic: "off",
  }, { useRepoRootFallback: false });
  const uri = pathToFileURL(join(root, "app.vl")).href;
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, root, state, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The errors of `uri`, its imports' included, as [message, line], lines counted from 1 as the compiler does. */
function errors(index: WorkspaceIndex, uri: string): [string, number][] {
  return index.diagnostics(uri)
    .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
    .map((diagnostic) => [diagnostic.message, diagnostic.range.start.line]);
}

function markdown(value: unknown): string {
  return typeof value === "string" ? value : value && typeof value === "object" && "value" in value ? String(value.value) : "";
}

describe("B8 literals and the ordinary Bool class", () => {
  it("lexes true, false and null as literals", () => {
    expect(new Lexer("true false null", "file:///truth.vl").tokenize().tokens.map((token) => token.kind))
      .toEqual([TokenKind.TrueLiteral, TokenKind.FalseLiteral, TokenKind.NullLiteral, TokenKind.Eof]);
  });

  it("supports B8 values, and Bool boxes of them, across arguments, returns, assignments, fields and methods", () => {
    const source = `module app {
      import stdlib::types::bool::{Bool};
      class Holder { B8 flag; Bool boxed; OnAlloc(B8 seed) { flag = seed; boxed = seed; } B8 Get() { ret flag; } }
      B8 Echo(B8 flag) { ret flag; }
      U0 main() {
        B8 flag = true;
        Holder holder = Init<Holder>(seed: false);
        flag = Echo(1 == 1); holder.flag = !false;
        Echo(true); Echo(false || true && flag); Echo(holder.Get());
        B8 unboxed = holder.boxed.GetValue();
      }
    }`;
    const result = fixture(source);
    try {
      expect(errors(result.index, result.uri)).toEqual([]);
      const conditions = result.state.analysis.expressionTypes.filter(({ range }) => ["1 == 1", "!false", "false || true && flag"].includes(source.slice(range.start.offset, range.end.offset)));
      expect(conditions.map(({ type }) => typeToString(type))).toEqual(["B8", "B8", "B8"]);
    } finally { result.cleanup(); }
  });

  it("gives literals no declaration, hovers them as B8 and completes them as keywords", () => {
    const source = "module app { import stdlib::types::bool::{Bool}; U0 main() { B8 flag = true; Bool boxed = flag; B8 value = boxed.GetValue(); } }";
    const result = fixture(source);
    try {
      expect(errors(result.index, result.uri)).toEqual([]);
      const truthPosition = position(source, "true;");
      expect(definition(result.index, result.uri, truthPosition)).toEqual([]);
      expect(typeDefinition(result.index, result.uri, truthPosition)).toEqual([]);
      expect(markdown(hover(result.index, result.uri, truthPosition)?.contents)).toBe("`B8`");
      expect(completions(result.index, result.uri, truthPosition).find((item) => item.label === "true")).toMatchObject({ kind: 14 });
      expect(signatureHelp(result.index, result.uri, position(source, "GetValue()", "GetValue(".length))?.signatures[0]?.label).toBe("B8 Bool.GetValue()");
    } finally { result.cleanup(); }
  });

  it.each([
    ["true = false;", "assignment '=' requires an assignable target"],
    ["true.value = 0;", "primitive type 'B8' has no fields; use stdlib::types::bool::Bool"],
    ["Ptr<B8> slot = &true;", "address-of requires an addressable expression"],
  ])("rejects writing or addressing a literal: %s", (statement, message) => {
    const result = fixture(`module app { U0 main() { ${statement} } }`);
    try { expect(errors(result.index, result.uri)).toEqual([[message, 1]]); } finally { result.cleanup(); }
  });

  it("keeps heap Bool objects, assignable Bool variables and globals, without warnings", () => {
    const result = fixture(`module app { import stdlib::types::bool::{Bool}; Bool global = true; U0 main() {
      Ptr<Bool> heap = Init<Ptr<Bool>>(val: true); Free(heap);
      Bool borrowed = true; borrowed = false;
      global = false;
    } }`);
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      // An object in a variable is destroyed at the end of its scope: Free takes the heap pointer only.
      const freed = fixture("module app { import stdlib::types::bool::{Bool}; U0 main() { Bool flag = true; Free(flag); } }");
      try {
        expect(errors(freed.index, freed.uri)).toEqual([["Free releases heap memory through a pointer; 'flag' is destroyed at the end of its scope", 1]]);
      } finally { freed.cleanup(); }
    } finally { result.cleanup(); }
  });

  it("allows [[static]] on class members only, and keeps static-literal global initializers", () => {
    const box = "class Box { I16 value; OnAlloc(I16 seed) { value = seed; } }";
    const tagged = fixture(`module app { ${box} [[static]] Box original = Init<Box>(seed: 7); I16 main() { ret 0; } }`);
    const dynamic = fixture(`module app { ${box} Box original = Init<Box>(seed: Read()); I16 Read() { ret 4; } I16 main() { ret original.value; } }`);
    const member = fixture(`module app { class Counter { [[static]] I16 count = 0; [[static]] U0 Bump() { count++; } } I16 main() { Counter::Bump(); ret Counter::count; } }`);
    try {
      expect(errors(tagged.index, tagged.uri)).toEqual([["tag 'static' is not allowed on global 'original'", 1]]);
      expect(errors(dynamic.index, dynamic.uri)).toEqual([["global initializer for 'original' must be Init<Box>(...) with static literal arguments, or a static literal", 1]]);
      expect(errors(member.index, member.uri)).toEqual([]);
    } finally { tagged.cleanup(); dynamic.cleanup(); member.cleanup(); }
  });

  it("treats a user class named Bool as an ordinary class, never as a condition", () => {
    const result = fixture("module app { class Bool {} U0 main() { Bool flag = Init<Bool>(); if (flag) {} } }");
    try { expect(errors(result.index, result.uri)).toEqual([["condition must be B8, got Bool", 1]]); } finally { result.cleanup(); }
  });

  it("rejects true and false as names", () => {
    const local = fixture("module app { I16 main() { I16 true = 7; ret 0; } }");
    const global = fixture("module truth { [[visible]] I16 true = 7; }");
    try {
      expect(errors(local.index, local.uri)).toEqual([["expected ';', got TRUE_LITERAL ('true')", 1]]);
      expect(errors(global.index, global.uri)).toEqual([["expected identifier, got TRUE_LITERAL ('true')", 1]]);
    } finally { local.cleanup(); global.cleanup(); }
  });

  it("reports a missing prelude once, without cascading errors", () => {
    const result = fixture("module app { U0 main() { 1 == 1; } }", true);
    try {
      expect(result.state.analysis.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message])).toEqual([
        ["vela.sem.prelude", "the prelude stdlib/core/prelude.vl cannot be loaded"],
      ]);
    } finally { result.cleanup(); }
  });

  it("re-analyzes a file when the prelude changes", () => {
    const source = "module app { U0 main() { B8 flag = true; } }";
    const result = fixture(source);
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const preludeUri = pathToFileURL(resolve("..", "..", "stdlib", "core", "prelude.vl")).href;
      const prelude = result.index.get(preludeUri)!.text;
      const originalAnalysis = result.index.get(result.uri)!.analysis;
      result.index.updateOpenDocument(preludeUri, prelude.replace("[[visible]] primitive B8;", "primitive B8;"), 1);
      expect(result.index.get(result.uri)!.analysis).not.toBe(originalAnalysis);
      expect(errors(result.index, result.uri)).toEqual([["unknown type 'B8'", 1]]);
      result.index.updateOpenDocument(preludeUri, prelude, 2);
      expect(errors(result.index, result.uri)).toEqual([]);
    } finally { result.cleanup(); }
  });

  it("proves a loop endless only from the literal true", () => {
    const literal = fixture("module app { I16 f() { while (true) { ret 1; } } }");
    const variable = fixture("module app { I16 f() { B8 flag = true; while (flag) { ret 1; } } }");
    const comparison = fixture("module app { I16 f() { while (1 < 2) { ret 1; } } }");
    try {
      expect(errors(literal.index, literal.uri)).toEqual([]);
      expect(errors(variable.index, variable.uri)).toEqual([["function 'f' must return I16 on all paths", 1]]);
      expect(errors(comparison.index, comparison.uri)).toEqual([["function 'f' must return I16 on all paths", 1]]);
    } finally { literal.cleanup(); variable.cleanup(); comparison.cleanup(); }
  });

  it.each([
    ["a missing B8", "[[visible]] primitive B8;", "", "stdlib::core::prelude must declare the primitive 'B8'"],
    ["a missing Print", "[[intrinsic, visible]] U0 Print<T>(T value);", "", "stdlib::core::prelude must declare the intrinsic 'Print'"],
    ["an unknown intrinsic", "[[intrinsic, visible]] U0 Print<T>(T value);", "[[intrinsic, visible]] U0 Print<T>(T value);\n    [[intrinsic, visible]] U0 Trace(I16 value);", "unknown intrinsic 'Trace'"],
    ["an intrinsic with a body", "[[intrinsic, visible]] U0 Print<T>(T value);", "[[intrinsic, visible]] U0 Print<T>(T value) { ret; }", "intrinsic function 'Print' must not have a body"],
  ])("diagnoses a malformed prelude: %s", (_label, from, to, message) => {
    const result = fixture("module app { U0 main() { B8 flag = true; if (flag) {} } }");
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      const preludeUri = pathToFileURL(resolve("..", "..", "stdlib", "core", "prelude.vl")).href;
      const prelude = result.index.get(preludeUri)!.text;
      expect(prelude).toContain(from);
      result.index.updateOpenDocument(preludeUri, prelude.replace(from, to), 1);
      // The user's file fails with the compiler's error, which belongs to the prelude.
      expect(result.index.diagnostics(result.uri).filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
        .some((diagnostic) => diagnostic.message === message || diagnostic.related?.some((related) => related.message === message))).toBe(true);
    } finally { result.cleanup(); }
  });

  it("rejects dereferencing a value that is no pointer, B8 or Bool, and converting an integer to Bool", () => {
    const b8 = fixture("module app { U0 main() { B8 value = true; B8 invalid = *value; } }");
    const boxed = fixture(`module app { import stdlib::types::bool::{Bool}; U0 Take(Bool value) {} U0 main() { Bool value = true; Bool invalid = *value; } }`);
    const integer = fixture(`module app { import stdlib::types::bool::{Bool}; U0 Take(Bool value) {} U0 main() { Take(1); } }`);
    try {
      expect(errors(b8.index, b8.uri)).toEqual([["dereference requires a pointer, got B8", 1]]);
      expect(errors(boxed.index, boxed.uri)).toEqual([["dereference requires a pointer, got Bool", 1]]);
      expect(errors(integer.index, integer.uri)).toEqual([["argument 1 of Take expects Bool, got I16", 1]]);
    } finally { b8.cleanup(); boxed.cleanup(); integer.cleanup(); }
  });

  it("keeps the imports of an imported module private to it, and propagates its dependencies' changes", () => {
    const result = fixture("module app {}");
    try {
      const flagsUri = new URL("./lib/flags.vl", result.uri).href;
      result.index.updateOpenDocument(flagsUri, "module flags { import stdlib::types::bool::{Bool}; [[visible]] B8 Check() { Bool boxed = true; ret boxed.GetValue(); } }", 1);
      const app = "module app { import lib::flags::{Check}; I16 main() { if (Check()) { ret 1; } ret 0; } }";
      result.index.updateOpenDocument(result.uri, app, 1);
      expect(errors(result.index, result.uri)).toEqual([]);
      // flags imports Bool for itself: app does not see it.
      result.index.updateOpenDocument(result.uri, app.replace("ret 0;", "Bool leaked = true; ret 0;"), 2);
      expect(errors(result.index, result.uri)).toEqual([["unknown type 'Bool'", 1]]);
      result.index.updateOpenDocument(result.uri, app, 3);

      // An edit of bool.vl reaches app through flags' private import.
      const boolUri = pathToFileURL(resolve("..", "..", "stdlib", "types", "bool.vl")).href;
      const bool = result.index.get(boolUri)!.text;
      const previous = result.index.get(result.uri)!.analysis;
      result.index.updateOpenDocument(boolUri, bool.replace("[[get, visible]] B8 value;", "[[visible]] B8 value;"), 1);
      expect(result.index.get(result.uri)!.analysis).not.toBe(previous);
      expect(errors(result.index, result.uri)).toEqual([["imported module 'flags' has errors: type 'Bool' has no method 'GetValue'", 1]]);
      result.index.updateOpenDocument(boolUri, bool, 2);
      expect(errors(result.index, result.uri)).toEqual([]);
    } finally { result.cleanup(); }
  });

  it("records a destructor call edge for Free of a heap object only", () => {
    const result = fixture(`module app {
      class Box { OnFree {} }
      U0 main() { Box local = Init<Box>(); Free(Init<Ptr<Box>>()); }
    }`);
    try {
      expect(result.state.analysis.diagnostics).toEqual([]);
      // A local is destroyed at the end of its scope without a call in the source: no edge for it.
      const destructorEdges = result.state.analysis.callEdges.filter((edge) => edge.to.name === "OnFree");
      expect(destructorEdges.map((edge) => result.state.text.slice(edge.range.start.offset, edge.range.end.offset))).toEqual(["Free"]);
    } finally { result.cleanup(); }
  });
});
