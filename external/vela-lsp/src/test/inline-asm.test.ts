import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

// PROMPT 3.6: the compiler's inline ASM and Bool-condition rules, with their messages, reported on the culprit.
function errors(body: string, imports = "") {
  const source = `module app {\n${imports}    I16 main() {\n${body}\n        ret 0;\n    }\n}\n`;
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const state = index.updateOpenDocument(pathToFileURL(resolve("inline-asm-fixture.vl")).toString(), source);
  return state.analysis.diagnostics
    .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
    .map((diagnostic) => ({ message: diagnostic.message, text: source.slice(diagnostic.range.start.offset, diagnostic.range.end.offset), line: diagnostic.range.start.line }));
}

const asm = (...lines: string[]) => `        ASM() {\n${lines.map((line) => `            ${line}`).join("\n")}\n        }`;

describe("inline ASM rules of the code generator", () => {
  it.each([
    ["LSL R0, R1, #-1", "#-1", "ASM shift amount -1 is outside 0..31"],
    ["LSL R0, R1, #32", "#32", "ASM shift amount 32 is outside 0..31"],
    ["LSL R0, R1, #+99", "#+99", "ASM shift amount 99 is outside 0..31"],
    ["LSL R0, R1, #VB100000", "#VB100000", "ASM shift amount 32 is outside 0..31"],
    ["ASR R0, R1, #-1", "#-1", "ASM shift amount -1 is outside 0..31"],
    ["LSR R0, #33", "#33", "ASM shift amount 33 is outside 0..31"],
    ["LSLEQ R0, R1, #40", "#40", "ASM shift amount 40 is outside 0..31"],
    ["ADD R0, R1, R2, LSL #40", "#40", "ASM shift amount 40 is outside 0..31"],
    ["LSL R0, R1, VB12", "VB12", "invalid ASM shift amount 'VB12'"],
  ])("rejects the shift amount of %s", (line, text, message) => {
    expect(errors(asm("MOV R0, R1", line))).toEqual([{ message, text, line: 5 }]);
  });

  it("accepts shift amounts in 0..31 in every source spelling", () => {
    expect(errors(asm("LSL R0, R1, #31", "LSR R0, R1, #+3", "ASR R0, R1, #0", "LSLS R0, R1, #VB11111", "ADD R0, R1, R2, ROR #7", "LSLX R0, R1, V99"))).toEqual([]);
  });

  it("rejects a label defined twice in one block, on the second definition", () => {
    expect(errors(asm("again:", "MOV R0, R1", "again:", "B again"))).toEqual([
      { message: "duplicate inline ASM label 'again' in one block", text: "again", line: 6 },
    ]);
  });

  it("rejects a nonlocal label that several blocks define, on the reference", () => {
    const ambiguous = [asm("B target"), asm("target:"), asm("target:")].join("\n");
    expect(errors(ambiguous)).toEqual([{ message: "ambiguous nonlocal inline ASM label 'target'", text: "target", line: 4 }]);
    expect(errors([asm("BL target"), asm("target:")].join("\n"))).toEqual([]);
    // A label of the same block wins over other blocks' definitions.
    expect(errors([asm("target:", "B target"), asm("target:"), asm("target:")].join("\n"))).toEqual([]);
  });
});

describe("conditions take a B8", () => {
  const bool = "    import stdlib::types::bool::{Bool};\n";
  // PROMPT 3.6: `false` is a B8 value, not a pointer, so `*false` is rejected on its operand, whatever the condition.
  const notPointer = "dereference requires a pointer, got B8";
  it.each([
    "        if (*false) { ret 1; }",
    "        while (*false) { ret 1; }",
    "        for (I16 i = 0; *false; i++) { ret 1; }",
    "        if (true && *false) { ret 1; }",
    "        if (*false || true) { ret 1; }",
    "        if (!*false) { ret 1; }",
  ])("rejects %s", (body) => {
    expect(errors(body, bool)).toEqual([{ message: notPointer, text: "false", line: 4 }]);
  });

  it.each([
    ["        Bool flag = true; if (flag) { ret 1; }", "condition must be B8, got Bool", "flag"],
    ["        I16 n = 1; if (n) { ret 1; }", "condition must be B8, got I16", "n"],
    ["        Bool flag = true; Ptr<Bool> p = flag.Pointer(); if (*p) { ret 1; }", "cannot dereference a pointer to an object with *; use p.x or p[0]", "*p"],
  ])("rejects a condition that is not a B8: %s", (body, message, text) => {
    expect(errors(body, bool)).toEqual([{ message, text, line: 4 }]);
  });

  it("accepts B8 conditions, from literals, comparisons and methods of a Bool", () => {
    expect(errors("        Bool flag = true;\n        if (flag.IsTrue() && !false || flag.Not()) { ret 1; }\n        while (true) { ret 2; }", bool)).toEqual([]);
  });
});
