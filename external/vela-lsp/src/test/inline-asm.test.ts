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

describe("conditions on a dereferenced Bool", () => {
  const bool = "    import stdlib::types::{bool};\n";
  it.each([
    ["        if (*false) { ret 1; }", "if condition must be Bool, got Bool; use a comparison (e.g. x != 0)"],
    ["        while (*false) { ret 1; }", "while condition must be Bool, got Bool; use a comparison (e.g. x != 0)"],
    ["        for (I16 i = 0; *false; i++) { ret 1; }", "for condition must be Bool, got Bool; use a comparison (e.g. i < n)"],
    ["        if (true && *false) { ret 1; }", "right operand of '&&' must be Bool, got Bool"],
    ["        if (*false || true) { ret 1; }", "left operand of '||' must be Bool, got Bool"],
    ["        if (!*false) { ret 1; }", "operand of '!' must be Bool, got Bool"],
  ])("rejects %s", (body, message) => {
    expect(errors(body, bool)).toEqual([{ message, text: "*false", line: 4 }]);
  });

  it("keeps accepting Bool references", () => {
    expect(errors("        Bool flag = true;\n        if (flag && !false || flag.Not()) { ret 1; }\n        while (true) { ret 2; }", bool)).toEqual([]);
  });
});
