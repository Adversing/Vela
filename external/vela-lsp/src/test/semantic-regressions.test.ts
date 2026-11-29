import { DiagnosticSeverity } from "vscode-languageserver/node";
import { describe, expect, it } from "vitest";
import { Lexer } from "../vela/lexer.js";
import type { AnalysisResult, VelaReference } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { analyzeVela } from "../vela/semantic.js";
import { withBundledBooleanSource } from "./bundledBooleanSource.js";

function analyze(source: string): AnalysisResult {
  const uri = "file:///semantic-regression.vl";
  const lexed = new Lexer(source, uri).tokenize();
  const parsed = parseVela(source, uri, lexed.tokens, lexed.diagnostics);
  return analyzeVela(parsed, withBundledBooleanSource({
    resolveImport: () => [],
    moduleUri: () => uri,
    isDefaultLibraryUri: () => false,
    requireMainDiagnostic: "off",
  }));
}

function referenceKey(reference: VelaReference): string {
  return [
    reference.symbolId,
    reference.uri,
    reference.range.start.offset,
    reference.range.end.offset,
    reference.name,
    reference.write === true ? "write" : "read",
  ].join(":");
}

describe("semantic regressions", () => {
  it("S1 cyclic method lookup", () => {
    const analysis = analyze(`module app {
      class A : B {
        I16 FromA() { ret 1; }
      }
      class B : A {
        I16 FromB() { ret 2; }
      }
      I16 main() {
        A item = Init<A>();
        ret item.Missing();
      }
    }`);
    const fallbackAnalysis = analyze(`module fallback {
      class A : B {}
      class A : B {}
      class B : A {
        I16 FromB() { ret 2; }
      }
      I16 main() {
        A item = Init<A>();
        ret item.Missing();
      }
    }`);

    expect(analysis.diagnostics.some((diagnostic) => diagnostic.code === "vela.sem.inheritanceCycle")).toBe(true);
    expect(analysis.diagnostics.filter((diagnostic) =>
      diagnostic.code === "vela.sem.unknownIdentifier" && diagnostic.message.includes("method 'Missing'"))).toHaveLength(1);
    expect(fallbackAnalysis.diagnostics.filter((diagnostic) =>
      diagnostic.code === "vela.sem.unknownIdentifier" && diagnostic.message.includes("method 'Missing'"))).toHaveLength(1);
  }, 2_000);

  it("S2 cyclic symbol lookup", () => {
    const analysis = analyze(`module app {
      class A : B {
        I16 fromA;
        I16 FromA() { ret fromA; }
      }
      class B : A {
        I16 fromB;
        I16 FromB() { ret fromB; }
      }
      I16 main() {
        A item = Init<A>();
        I16 result = item.fromB;
        result = item.FromB();
        Free(item);
        ret result;
      }
    }`);
    const fallbackAnalysis = analyze(`module fallback {
      class A : B {}
      class A : B {}
      class B : A {
        I16 fromB;
      }
      I16 main() {
        A item = Init<A>();
        I16 result = item.fromB;
        Free(item);
        ret result;
      }
    }`);

    const fromBField = analysis.symbols.find((symbol) => symbol.kind === "field" && symbol.className === "B" && symbol.name === "fromB");
    const fromBMethod = analysis.symbols.find((symbol) => symbol.kind === "method" && symbol.className === "B" && symbol.name === "FromB");
    const fallbackField = fallbackAnalysis.symbols.find((symbol) => symbol.kind === "field" && symbol.className === "B" && symbol.name === "fromB");
    expect(fromBField).toBeDefined();
    expect(fromBMethod).toBeDefined();
    expect(analysis.references.filter((reference) => reference.symbolId === fromBField!.id && reference.name === "fromB")).toHaveLength(2);
    expect(analysis.references.filter((reference) => reference.symbolId === fromBMethod!.id && reference.name === "FromB")).toHaveLength(1);
    expect(new Set(analysis.references.map(referenceKey)).size).toBe(analysis.references.length);
    expect(fallbackField).toBeDefined();
    expect(fallbackAnalysis.references.filter((reference) => reference.symbolId === fallbackField!.id && reference.name === "fromB")).toHaveLength(1);
    expect(new Set(fallbackAnalysis.references.map(referenceKey)).size).toBe(fallbackAnalysis.references.length);
  }, 2_000);

  it("S3 suppress UNKNOWN cascades", () => {
    const analysis = analyze(`module app {
      class Box {
        OnAlloc(I16 value) {}
      }
      U0 Take(I16 value) { ret; }
      I16 returnsUnknown() { ret missingReturn; }
      U0 main() {
        I16 initialized = missingInitializer;
        initialized = missingAssignment;
        Take(missingArgument);
        Box box = Init<Box>(value: missingInitArgument);
        missing.field;
        missing.Method();
        missing();
        missing[missingIndex];
        *missing;
        missing + 1;
        missing < 1;
        missing == true;
        missing && true;
        !missing;
        -missing;
        missing++;
        if (missing) {}
        Free(missing);
        Malloc(missing);
        Cast<F16>(missing);
        {missing}.Method();
        UnknownType typed = true;
        Ptr<UnknownElement> pointer;
        pointer.field;
        pointer.Method();
        {pointer}.Method();
        Free(box);
        ret;
      }
    }`);
    const declarationAnalysis = analyze(`module declarations {
      UnknownType globalValue = 1;
      UnknownType noValue() { ret; }
    }`);

    const structuralCodes = new Set([
      "vela.sem.arithmeticOperand",
      "vela.sem.boolAssignment",
      "vela.sem.comparisonOperands",
      "vela.sem.derefNonPointer",
      "vela.sem.dynamicGlobalInitializer",
      "vela.sem.equalityOperands",
      "vela.sem.fieldNonClass",
      "vela.sem.floatCast",
      "vela.sem.freeNonPointer",
      "vela.sem.ifCondition",
      "vela.sem.incompatibleAssignment",
      "vela.sem.incompatibleInitializer",
      "vela.sem.incompatibleReturn",
      "vela.sem.initArgType",
      "vela.sem.incrementInteger",
      "vela.sem.indexNonPointer",
      "vela.sem.logicalOperand",
      "vela.sem.mallocSize",
      "vela.sem.methodNonClass",
      "vela.sem.multiDispatchTarget",
      "vela.sem.notOperand",
      "vela.sem.pointerIndexType",
      "vela.sem.returnMissingValue",
      "vela.sem.argumentType",
      "vela.sem.unaryMinus",
    ]);
    const cascades = [...analysis.diagnostics, ...declarationAnalysis.diagnostics]
      .filter((diagnostic) => structuralCodes.has(diagnostic.code));

    expect(cascades).toEqual([]);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.unknownIdentifier").length).toBeGreaterThan(10);
    expect(analysis.diagnostics
      .filter((diagnostic) => diagnostic.code === "vela.sem.unknownType")
      .map((diagnostic) => diagnostic.message)).toEqual([
      "unknown type 'UnknownType'",
      "unknown type 'UnknownElement'",
    ]);
  });

  it("S3 suppress UNKNOWN cascades while preserving known binary operand errors", () => {
    const source = `module app {
      U0 main() {
        missingPlusNumber + 1;
        1 + missingPlusNumberRight;
        missingPlusBool + true;
        true + missingPlusBoolRight;
        missingCompareNumber < 1;
        1 < missingCompareNumberRight;
        missingCompareBool < true;
        true < missingCompareBoolRight;
        missingModuloLeft % 1.0;
        1.0 % missingModuloRight;
        ret;
      }
    }`;
    const analysis = analyze(source);
    const arithmetic = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.arithmeticOperand");
    const comparisons = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.comparisonOperands");
    const modulo = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.moduloFloat");

    for (const name of [
      "missingPlusNumber",
      "missingPlusNumberRight",
      "missingPlusBool",
      "missingPlusBoolRight",
      "missingCompareNumber",
      "missingCompareNumberRight",
      "missingCompareBool",
      "missingCompareBoolRight",
      "missingModuloLeft",
      "missingModuloRight",
    ]) {
      expect(analysis.diagnostics.filter((diagnostic) =>
        diagnostic.code === "vela.sem.unknownIdentifier"
        && diagnostic.message === `undefined identifier '${name}'`), name).toHaveLength(1);
    }
    expect(arithmetic.map((diagnostic) => diagnostic.message)).toEqual([
      "right operand of '+' must be numeric, got Ptr<Bool>",
      "left operand of '+' must be numeric, got Ptr<Bool>",
    ]);
    expect(arithmetic.map((diagnostic) => source.slice(diagnostic.range.start.offset, diagnostic.range.end.offset))).toEqual(["true", "true"]);
    expect(comparisons.map((diagnostic) => diagnostic.message)).toEqual([
      "right operand of '<' must be numeric, got Ptr<Bool>",
      "left operand of '<' must be numeric, got Ptr<Bool>",
    ]);
    expect(comparisons.map((diagnostic) => source.slice(diagnostic.range.start.offset, diagnostic.range.end.offset))).toEqual(["true", "true"]);
    expect(modulo).toHaveLength(2);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.incompatibleNumericOperands")).toEqual([]);
    expect(comparisons.some((diagnostic) => diagnostic.message.includes("compatible numeric operands"))).toBe(false);
  });

  it("S3 suppress UNKNOWN cascades while visiting invalid Init kwargs once", () => {
    const analysis = analyze(`module app {
      class Valid {
        OnAlloc(I16 value) {}
      }
      U0 NotAClass() { ret; }
      U0 main() {
        Init<Missing>(value: missingTargetArg + true, other: missingTargetOther + 1);
        Init<NotAClass>(value: nonClassArg + true, other: nonClassOther + 1);
        Valid valid = Init<Valid>(wrong: true);
        Free(valid);
        ret;
      }
    }`);

    for (const name of ["missingTargetArg", "missingTargetOther", "nonClassArg", "nonClassOther"]) {
      expect(analysis.diagnostics.filter((diagnostic) =>
        diagnostic.code === "vela.sem.unknownIdentifier"
        && diagnostic.message === `undefined identifier '${name}'`), name).toHaveLength(1);
    }
    expect(analysis.diagnostics.filter((diagnostic) =>
      diagnostic.code === "vela.sem.unknownIdentifier"
      && diagnostic.message === "undefined class 'Missing'")).toHaveLength(1);
    expect(analysis.diagnostics.filter((diagnostic) =>
      diagnostic.code === "vela.sem.unknownIdentifier"
      && diagnostic.message === "undefined class 'NotAClass'")).toHaveLength(1);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.arithmeticOperand")).toHaveLength(2);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.incompatibleNumericOperands")).toEqual([]);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.initArgName")).toHaveLength(1);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.initArgType")).toHaveLength(1);
  });

  it("S4 compiler tag alignment", () => {
    const analysis = analyze(`module app {
      class Box {
        [[mystery]] I16 value;
      }
    }`);
    const tagDiagnostics = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.unknownTag");

    expect(tagDiagnostics).toHaveLength(1);
    // PROMPT 3.9: a Warning, not a Hint, so a mistyped tag is visible; still not an Error.
    expect(tagDiagnostics[0]?.severity).toBe(DiagnosticSeverity.Warning);
    expect(tagDiagnostics.some((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toBe(false);
  });

  it("S5 compiler edge alignment", () => {
    const analysis = analyze(`module app {
      class Box {
        I16 value;
      }
      I16 main() {
        Box box = Init<Box>();
        I16 pointerAccess = box.value;
        I16 classValueAccess = (*box).value;
        ASM([[]] R0 = pointerAccess;) { MOV R0, R0 }
        Free(box);
        ret pointerAccess + classValueAccess;
      }
    }`);
    const fieldDiagnostics = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.fieldNonClass");
    const asmDiagnostics = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.invalidAsmTag");

    expect(fieldDiagnostics).toHaveLength(1);
    expect(fieldDiagnostics[0]?.message).toContain("got Box");
    expect(asmDiagnostics).toHaveLength(1);
    expect(asmDiagnostics[0]?.message).toContain("must have an 'in' or 'out'");
  });

  it("S6 deduplicate references", () => {
    const source = `module app {
      class Box {
        I16 value;
      }
      Box Echo(Box box) {
        ret box;
      }
      I16 main() {
        Box box = Init<Box>();
        I16 value = box.value;
        value = 2;
        Print(value);
        ASM([[in, out]] R0 = value;) { MOV R0, R0 }
        Free(box);
        ret value;
      }
    }`;
    const analysis = analyze(source);
    const referenceKeys = analysis.references.map(referenceKey);
    const boxClass = analysis.symbols.find((symbol) => symbol.kind === "class" && symbol.name === "Box");
    const valueLocal = analysis.symbols.find((symbol) => symbol.kind === "local" && symbol.name === "value");
    const boxDeclarations = analysis.symbols.filter((symbol) =>
      symbol.name === "box" && (symbol.kind === "local" || symbol.kind === "param"));

    expect(new Set(referenceKeys).size).toBe(referenceKeys.length);
    expect(boxClass).toBeDefined();
    expect(analysis.references.filter((reference) => reference.symbolId === boxClass!.id)).toHaveLength(4);
    expect(valueLocal).toBeDefined();
    const valueReferences = analysis.references.filter((reference) => reference.symbolId === valueLocal!.id);
    const bidirectionalOffset = source.indexOf("value;) { MOV");
    const bidirectionalReferences = valueReferences.filter((reference) => reference.range.start.offset === bidirectionalOffset);
    expect([...new Set(valueReferences.map((reference) => reference.write === true))].sort()).toEqual([false, true]);
    expect(bidirectionalReferences).toHaveLength(2);
    expect(bidirectionalReferences.map((reference) => reference.write === true).sort()).toEqual([false, true]);
    expect(boxDeclarations).toHaveLength(2);
    expect(new Set(boxDeclarations.map((symbol) => symbol.id)).size).toBe(2);
    expect(new Set(boxDeclarations.map((symbol) => symbol.selectionRange.start.offset)).size).toBe(2);
  });
});
