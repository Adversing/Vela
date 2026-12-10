import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { completions, hover, signatureHelp } from "../lsp/features.js";
import type { FileState, WorkspaceIndexResult } from "../workspace/workspaceIndex.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

type DocumentedDeclaration = {
  moduleName: string;
  className?: string;
  name: string;
  kind: "module" | "primitive" | "alias" | "global" | "function" | "class" | "type" | "field" | "method";
  documentation: string | undefined;
};

function stdlibIndex(): { index: WorkspaceIndex; tempRoot: string; result: WorkspaceIndexResult } {
  const tempRoot = mkdtempSync(join(tmpdir(), "vela-stdlib-docs-"));
  const index = new WorkspaceIndex(resolve("."));
  index.configure(
    [tempRoot],
    { projectRoot: tempRoot, stdlibPath: resolve("..", "..", "stdlib"), requireMainDiagnostic: "off" },
    { useRepoRootFallback: false },
  );
  const result = index.indexWorkspace();
  return { index, tempRoot, result };
}

/** The declarations of `state`, whose top-level module has the full path `modulePath` (`stdlib::types::bool`). */
function declaredDocumentation(state: FileState, modulePath: string): DocumentedDeclaration[] {
  const result: DocumentedDeclaration[] = [];
  for (const module of state.parse.program.modules) {
    result.push({ moduleName: modulePath, name: module.name, kind: "module", documentation: module.documentation });
    for (const declaration of module.body) {
      switch (declaration.kind) {
        case "PrimitiveDecl":
          result.push({ moduleName: modulePath, name: declaration.name, kind: "primitive", documentation: declaration.documentation });
          break;
        case "AliasDecl":
          result.push({ moduleName: modulePath, name: declaration.name, kind: "alias", documentation: declaration.documentation });
          break;
        case "VarDecl":
          result.push({ moduleName: modulePath, name: declaration.name, kind: "global", documentation: declaration.documentation });
          break;
        case "FunctionDecl":
          result.push({ moduleName: modulePath, name: declaration.name, kind: "function", documentation: declaration.documentation });
          break;
        case "ClassDecl":
          result.push({ moduleName: modulePath, name: declaration.name, kind: "class", documentation: declaration.documentation });
          for (const field of declaration.fields) {
            result.push({
              moduleName: modulePath,
              className: declaration.name,
              name: field.name,
              kind: "field",
              documentation: field.documentation,
            });
          }
          for (const method of [declaration.onAlloc, declaration.onFree, ...declaration.methods]) {
            if (method && !method.generated) {
              result.push({
                moduleName: modulePath,
                className: declaration.name,
                name: method.name,
                kind: "method",
                documentation: method.documentation,
              });
            }
          }
          break;
        case "TypeDecl":
          result.push({ moduleName: modulePath, name: declaration.name, kind: "type", documentation: declaration.documentation });
          for (const method of declaration.methods) {
            result.push({
              moduleName: modulePath,
              className: declaration.name,
              name: method.name,
              kind: "method",
              documentation: method.documentation,
            });
          }
          break;
        case "ModuleDecl":
          break;
      }
    }
  }
  return result;
}

function positionAt(source: string, needle: string, offset = 0) {
  const absolute = source.indexOf(needle) + offset;
  if (absolute < offset) {
    throw new Error(`needle not found: ${needle}`);
  }
  const lines = source.slice(0, absolute).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function markdownText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object" && "value" in value) {
    const markdown = (value as { value?: unknown }).value;
    return typeof markdown === "string" ? markdown : "";
  }
  return "";
}

describe("standard-library source documentation", () => {
  it("attaches professional source docblocks to the complete declaration inventory", () => {
    const { index, tempRoot, result } = stdlibIndex();
    try {
      expect(result.errors).toEqual([]);
      // The nine library modules and the prelude.
      expect(index.allFiles()).toHaveLength(10);
      for (const state of index.allFiles()) {
        expect(state.parse.diagnostics, state.path).toEqual([]);
        expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1), state.path).toEqual([]);
      }

      const declarations = index.allFiles().flatMap((state) => declaredDocumentation(state, index.importPathForUri(state.uri)!.join("::")));
      expect(declarations).toHaveLength(187);
      expect(declarations.filter((declaration) => !declaration.documentation?.trim())).toEqual([]);

      // Folders (`stdlib::types`) are symbols for import paths, not declarations.
      const symbols = index.allSymbols().filter((symbol) => symbol.defaultLibrary && symbol.kind !== "folder");
      // The declarations, the 9 generated getters and the 9 type parameters of the generic declarations.
      expect(symbols).toHaveLength(declarations.length + 9 + 9);
      expect(symbols.filter((symbol) => symbol.kind === "typeParam")).toHaveLength(9);
      for (const declaration of declarations) {
        const symbol = symbols.find((candidate) =>
          candidate.kind === declaration.kind
          && candidate.name === declaration.name
          && candidate.moduleName === declaration.moduleName
          && candidate.className === declaration.className
          && !candidate.generated);
        expect(symbol, `${declaration.moduleName}.${declaration.className ? `${declaration.className}.` : ""}${declaration.name}`).toBeDefined();
        expect(symbol?.documentation).toBe(declaration.documentation);
      }

      const generatedGetters = symbols.filter((symbol) => symbol.generated && symbol.kind === "method");
      expect(generatedGetters.map((symbol) => `${symbol.className}.${symbol.name}`).sort()).toEqual([
        "Array.GetLength",
        "Bool.GetValue",
        "Char.GetValue",
        "Float.GetValue",
        "Int.GetValue",
        "Matrix.GetCols",
        "Matrix.GetRows",
        "String.GetLen",
        "String.GetPtr",
      ]);
      for (const getter of generatedGetters) {
        const sourceField = declarations.find((declaration) =>
          declaration.kind === "field"
          && declaration.moduleName === getter.moduleName
          && declaration.className === getter.className
          && getter.name === `Get${declaration.name[0]!.toUpperCase()}${declaration.name.slice(1)}`);
        expect(sourceField, `${getter.className}.${getter.name} source field`).toBeDefined();
        expect(getter.documentation).toBe(sourceField?.documentation);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("delivers source docs through hover, completion, and signature help", () => {
    const { index, tempRoot, result } = stdlibIndex();
    try {
      expect(result.errors).toEqual([]);
      const source = `module app {
    import stdlib::math::{Clamp};
    import stdlib::types::array::{Array};

    I16 main() {
        Array<I16> values = Init<Array<I16>>(cap: 4);
        values.Push(1);
        I16 clamped = Clamp(values.GetLength(), 0, 2);
        ret clamped;
    }
}`;
      const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

      const symbols = index.allSymbols();
      const classDocs = symbols.find((symbol) => symbol.defaultLibrary && symbol.kind === "class" && symbol.name === "Array")!.documentation!;
      const allocDocs = symbols.find((symbol) => symbol.defaultLibrary && symbol.kind === "method" && symbol.className === "Array" && symbol.name === "OnAlloc")!.documentation!;
      const getterDocs = symbols.find((symbol) => symbol.defaultLibrary && symbol.kind === "method" && symbol.className === "Array" && symbol.name === "GetLength")!.documentation!;
      const clampDocs = symbols.find((symbol) => symbol.defaultLibrary && symbol.kind === "function" && symbol.name === "Clamp")!.documentation!;

      expect(markdownText(hover(index, uri, positionAt(source, "Array<I16> values"))?.contents)).toContain(classDocs.split("\n")[0]);
      expect(markdownText(hover(index, uri, positionAt(source, "GetLength"))?.contents)).toContain(getterDocs.split("\n")[0]);

      const memberItems = completions(index, uri, positionAt(source, "values.Push", "values.".length));
      expect(markdownText(memberItems.find((item) => item.label === "GetLength")?.documentation)).toContain(getterDocs.split("\n")[0]);

      expect(markdownText(signatureHelp(index, uri, positionAt(source, "cap: 4", "cap: ".length))?.signatures[0]?.documentation))
        .toContain(allocDocs.split("\n")[0]);
      expect(markdownText(signatureHelp(index, uri, positionAt(source, "Clamp(values", "Clamp(".length))?.signatures[0]?.documentation))
        .toContain(clampDocs.split("\n")[0]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
