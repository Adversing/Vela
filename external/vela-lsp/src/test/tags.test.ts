import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { completions, semanticTokens, semanticTokenTypes } from "../lsp/features.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

// language.md §14: each declaration position has a tag table and the compiler rejects every other tag; `visible` stays valid.
function analyze(source: string) {
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const uri = pathToFileURL(resolve("tags-fixture.vl")).toString();
  const state = index.updateOpenDocument(uri, source);
  const tagDiagnostics = state.analysis.diagnostics
    .filter((diagnostic) => ["vela.sem.unknownTag", "vela.sem.tagNotAllowed", "vela.sem.invalidAsmTag"].includes(diagnostic.code))
    .map((diagnostic) => ({ severity: diagnostic.severity, message: diagnostic.message, text: source.slice(diagnostic.range.start.offset, diagnostic.range.end.offset) }));
  return { index, uri, state, tagDiagnostics };
}

describe("unknown tags", () => {
  it("rejects an unknown field tag, as in the compiler", () => {
    expect(analyze("module app {\n    class Box {\n        [[gett]] I16 value;\n    }\n    I16 main() { ret 0; }\n}\n").tagDiagnostics).toEqual([
      { severity: DiagnosticSeverity.Error, message: "unknown tag 'gett' on field 'value'", text: "gett" },
    ]);
  });

  it("rejects global tags other than static and visible, as in the compiler", () => {
    const source = "module app {\n    [[gett]] I16 g = 0;\n    [[get, visible]] I16 h = 0;\n    I16 main() { ret g + h; }\n}\n";
    expect(analyze(source).tagDiagnostics).toEqual([
      { severity: DiagnosticSeverity.Error, message: "unknown tag 'gett' on global 'g'", text: "gett" },
      { severity: DiagnosticSeverity.Error, message: "tag 'get' is not allowed on global 'h'", text: "get" },
    ]);
  });

  it("keeps an unknown ASM binding tag an error, as in the compiler", () => {
    const source = "module app {\n    I16 main() {\n        I16 x = 1;\n        ASM([[bogus]] R0 = x;) { MOV R0, R0 }\n        ret x;\n    }\n}\n";
    expect(analyze(source).tagDiagnostics).toEqual([
      { severity: DiagnosticSeverity.Error, message: "ASM binding tag must be 'in' or 'out', got 'bogus'", text: "bogus" },
    ]);
  });

  it("accepts, completes and colours visible", () => {
    const source = "module app {\n    class Box {\n        [[visible]] I16 value;\n        [[get, ]] I16 other;\n    }\n    [[visible]] I16 shared = 1;\n    class Counter { [[static]] I16 created = 0; }\n    I16 main() { ret shared + Counter::created; }\n}\n";
    const { index, uri, state, tagDiagnostics } = analyze(source);
    // `static` marks class members; on a module global it is an error, as in the compiler.
    expect(tagDiagnostics).toEqual([]);

    const completion = completions(index, uri, { line: 3, character: "        [[get, ".length });
    expect(completion.map((item) => item.label)).toContain("visible");

    const data = semanticTokens(state).data;

    let line = 0;
    let character = 0;
    const tokens: { line: number; character: number; type: string }[] = [];
    for (let i = 0; i < data.length; i += 5) {
      line += data[i]!;
      character = data[i] === 0 ? character + data[i + 1]! : data[i + 1]!;
      tokens.push({ line, character, type: semanticTokenTypes[data[i + 3]!]! });
    }
    expect(tokens).toContainEqual({ line: 2, character: "        [[".length, type: "enumMember" });
    expect(tokens).toContainEqual({ line: 5, character: "    [[".length, type: "enumMember" });
  });
});
