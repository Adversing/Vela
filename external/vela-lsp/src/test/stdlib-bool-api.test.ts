import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { completions, hover, signatureHelp } from "../lsp/features.js";
import { typeToString, type VelaSymbol } from "../vela/model.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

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

// PROMPT 3.6: the stdlib's predicates return the primitive B8, and Bool is the ordinary box class of
// stdlib::types::bool, reached by import like any class.
describe("standard-library B8 predicates and the Bool class", () => {
  it("resolves math's B8 predicates without import-order coupling or element leakage", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-stdlib-bool-api-"));
    const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
    const index = new WorkspaceIndex(resolve("."));
    index.configure(
      [tempRoot],
      { projectRoot: tempRoot, stdlibPath: resolve("..", "..", "stdlib"), requireMainDiagnostic: "off" },
      { useRepoRootFallback: false },
    );

    const sources = [
      `module app {
    import stdlib::{math};

    I16 main() {
        B8 result = math::IsEven(4);
        I16 value = Cast<I16>(result);
        ret value + math::Abs(-9);
    }
}`,
      `module app {
    import stdlib::math::{IsEven};
    import stdlib::types::bool::{Bool};

    I16 main() {
        Bool result = IsEven(4);
        I16 value = result.ToInt();
        ret value;
    }
}`,
      `module app {
    import stdlib::types::{bool};
    import stdlib::math::{IsEven};

    I16 main() {
        bool::Bool result = IsEven(4);
        I16 value = result.ToInt();
        ret value;
    }
}`,
    ];

    try {
      expect(index.indexWorkspace().errors).toEqual([]);
      expect(index.importableElements("Bool", uri)).toContainEqual(["stdlib", "types", "bool"]);
      expect(index.importableElements("IsEven", uri)).toContainEqual(["stdlib", "math"]);
      for (const [offset, source] of sources.entries()) {
        const state = index.updateOpenDocument(uri, source, offset + 1);
        expect(state.analysis.diagnostics, source).toEqual([]);

        const callStart = positionAt(source, "IsEven(4)");
        const argumentStart = positionAt(source, "IsEven(4)", "IsEven(".length);
        const expectedSignature = "B8 IsEven(I16 x)";
        expect(signatureHelp(index, uri, argumentStart)?.signatures[0]?.label).toBe(expectedSignature);
        expect(markdownText(hover(index, uri, callStart)?.contents)).toContain(expectedSignature);
        expect(completions(index, uri, callStart).find((item) => item.label === "IsEven")?.detail).toBe(expectedSignature);
      }

      // Importing the module binds only its name: its elements stay behind `math::`.
      const leakedSource = sources[0]!.replace("math::IsEven(4)", "IsEven(4)");
      const leakedState = index.updateOpenDocument(uri, leakedSource, sources.length + 1);
      expect(leakedState.analysis.diagnostics).toEqual([
        expect.objectContaining({ code: "vela.sem.unknownIdentifier", message: "undefined function 'IsEven'" }),
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("exposes the complete B8 predicate API, the Bool box and their source documentation", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-stdlib-bool-surface-"));
    const uri = pathToFileURL(join(tempRoot, "app.vl")).toString();
    const index = new WorkspaceIndex(resolve("."));
    index.configure(
      [tempRoot],
      { projectRoot: tempRoot, stdlibPath: resolve("..", "..", "stdlib"), requireMainDiagnostic: "off" },
      { useRepoRootFallback: false },
    );
    const source = `module app {
    import stdlib::types::{int};

    I16 main() {
        int::Int number = 0;
        B8 zero = number.IsZero();
        I16 value = Cast<I16>(!zero);
        ret value;
    }
}`;
    const methodGroups = [
      ["bool", "Bool", ["Not", "IsTrue", "IsFalse", "And", "Or", "Xor", "Nand", "Nor", "Implies", "Equals"]],
      ["int", "Int", ["IsPositive", "IsNegative", "IsZero", "IsEven", "IsOdd", "Equals", "LessThan", "GreaterThan", "Between"]],
      ["float", "Float", ["IsPositive", "IsNegative", "IsZero", "Equals", "GreaterThan", "LessThan", "GreaterOrEqual", "LessOrEqual"]],
      ["char", "Char", ["IsAlpha", "IsDigit", "IsAlnum", "IsHexDigit", "IsUpper", "IsLower", "IsSpace", "IsWhitespace", "IsAscii", "IsControl", "IsPrintable", "Equals"]],
      ["array", "Array", ["TryPush", "TryPop", "IsEmpty", "IsFull", "Contains", "Insert", "RemoveAt"]],
      ["matrix", "Matrix", ["IsSquare"]],
      ["string", "String", ["IsEmpty", "Equals", "StartsWith", "EndsWith", "Contains"]],
    ] as const;
    const functionNames = ["IsEven", "IsOdd", "InRange"] as const;

    try {
      expect(index.indexWorkspace().errors).toEqual([]);
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics).toEqual([]);
      const symbols = index.allSymbols().filter((symbol) => symbol.defaultLibrary);
      const findMethod = (moduleName: string, className: string, name: string): VelaSymbol | undefined =>
        symbols.find((symbol) => symbol.moduleName === `stdlib::types::${moduleName}`
          && symbol.className === className
          && symbol.kind === "method"
          && symbol.name === name);
      const predicates = [
        ...functionNames.map((name) => symbols.find((symbol) => symbol.moduleName === "stdlib::math"
          && symbol.kind === "function"
          && symbol.name === name)),
        ...methodGroups.flatMap(([moduleName, className, names]) =>
          names.map((name) => findMethod(moduleName, className, name))),
      ];

      // The former Bool.Normalize is gone with the static Bool objects (PROMPT 3.0).
      expect(predicates).toHaveLength(55);
      expect(findMethod("bool", "Bool", "Normalize")).toBeUndefined();
      for (const symbol of predicates) {
        expect(symbol).toBeDefined();
        expect(typeToString(symbol!.returnType ?? symbol!.type), symbol!.id).toBe("B8");
        expect(symbol!.documentation, symbol!.id).toContain("`true`");
        expect(symbol!.documentation, symbol!.id).toContain("`false`");
        expect(symbol!.documentation?.toLowerCase(), symbol!.id).not.toContain("shared static");
      }

      const boolOnAlloc = findMethod("bool", "Bool", "OnAlloc")!;
      const boolGetter = findMethod("bool", "Bool", "GetValue")!;
      const boolToInt = findMethod("bool", "Bool", "ToInt")!;
      expect(boolOnAlloc.params?.map((param) => typeToString(param.type))).toEqual(["B8"]);
      expect(typeToString(boolGetter.returnType ?? boolGetter.type)).toBe("B8");
      expect(typeToString(boolToInt.returnType ?? boolToInt.type)).toBe("I16");
      for (const name of ["And", "Or", "Xor", "Nand", "Nor", "Implies", "Equals"] as const) {
        expect(findMethod("bool", "Bool", name)?.params?.map((param) => typeToString(param.type))).toEqual(["Bool"]);
      }

      const isZero = findMethod("int", "Int", "IsZero")!;
      const firstDocLine = isZero.documentation!.split("\n")[0]!;
      const callPosition = positionAt(source, "IsZero()", "IsZero(".length);
      expect(signatureHelp(index, uri, callPosition)?.signatures[0]?.label).toBe("B8 Int.IsZero()");
      expect(markdownText(signatureHelp(index, uri, callPosition)?.signatures[0]?.documentation)).toContain(firstDocLine);
      expect(markdownText(hover(index, uri, positionAt(source, "IsZero"))?.contents)).toContain(firstDocLine);
      const completion = completions(index, uri, positionAt(source, "number.IsZero", "number.".length))
        .find((item) => item.label === "IsZero");
      expect(completion?.detail).toBe("B8 IsZero()");
      expect(markdownText(completion?.documentation)).toContain(firstDocLine);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
