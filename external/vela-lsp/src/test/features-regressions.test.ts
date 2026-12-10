import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CompletionItemKind, DocumentHighlightKind, InlayHintKind, type Range } from "vscode-languageserver/node";
import { describe, expect, it } from "vitest";
import {
  completions,
  definition,
  formatting,
  highlights,
  hover,
  inlayHints,
  prepareCallHierarchy,
  prepareRename,
  prepareTypeHierarchy,
  references,
  rename,
  semanticTokenModifiers,
  semanticTokens,
  semanticTokenTypes,
  signatureHelp,
} from "../lsp/features.js";
import { TokenKind, lspPositionToOffset, type Token, type VelaRange } from "../vela/model.js";
import { type VelaSettings, WorkspaceIndex } from "../workspace/workspaceIndex.js";

let fixtureSequence = 0;

function fixture(source: string, settings: Partial<VelaSettings> = {}) {
  fixtureSequence += 1;
  const uri = pathToFileURL(resolve(`features-regression-${fixtureSequence}.vl`)).toString();
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off", ...settings });
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, state };
}

function positionAt(source: string, needle: string, offset = 0) {
  const start = source.indexOf(needle);
  if (start < 0) {
    throw new Error(`needle not found: ${needle}`);
  }
  const absolute = start + offset;
  const lines = source.slice(0, absolute).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function textAtRange(source: string, range: Range): string {
  return source.slice(lspPositionToOffset(source, range.start), lspPositionToOffset(source, range.end));
}

function applyEdit(source: string, edit: { range: Range; newText: string }): string {
  const start = lspPositionToOffset(source, edit.range.start);
  const end = lspPositionToOffset(source, edit.range.end);
  return `${source.slice(0, start)}${edit.newText}${source.slice(end)}`;
}

interface DecodedSemanticToken {
  line: number;
  character: number;
  length: number;
  text: string;
  tokenType: string;
  tokenModifiers: string[];
}

function decodeSemanticTokens(source: string, data: number[]): DecodedSemanticToken[] {
  const lines = source.split(/\r\n|\r|\n/u);
  const result: DecodedSemanticToken[] = [];
  let line = 0;
  let character = 0;
  for (let index = 0; index < data.length; index += 5) {
    line += data[index]!;
    character = data[index] === 0 ? character + data[index + 1]! : data[index + 1]!;
    const length = data[index + 2]!;
    const modifierMask = data[index + 4]!;
    result.push({
      line,
      character,
      length,
      text: lines[line]!.slice(character, character + length),
      tokenType: semanticTokenTypes[data[index + 3]!]!,
      tokenModifiers: semanticTokenModifiers.filter((_, modifierIndex) => (modifierMask & (1 << modifierIndex)) !== 0),
    });
  }
  return result;
}

function hintAt(source: string, hints: ReturnType<typeof inlayHints>, label: string, needle: string, needleOffset: number) {
  const position = positionAt(source, needle, needleOffset);
  return hints.find((hint) =>
    hint.label === label && hint.position.line === position.line && hint.position.character === position.character);
}

describe("LSP feature regressions", () => {
  it("F1 right-edge symbol resolution", () => {
    const source = `module app {
    class Base {
    }

    class Child:Base {
    }

    class Box {
        I16 Read() {
            ret 1;
        }
    }

    I16 main() {
        Box box;
        I16 value = 1;
        I16 café = 2;
        I16 κόσμος = 3;
        I16 变量 = 4;
        I16 𐐀value = 5;
        I16 unicodeTotal = café+𐐀value;
        Print(κόσμος);
        变量;
        ASM([[in, out]] R0 = value;) { MOV R0, R0 }
        ret box.Read() + value;
    }
}`;
    const { index, uri, state } = fixture(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);

    const boxRightEdge = positionAt(source, "box.Read", "box".length);
    const readStart = positionAt(source, "box.Read", "box.".length);
    const boxHover = hover(index, uri, boxRightEdge)?.contents;
    expect(typeof boxHover === "string" ? boxHover : boxHover && "value" in boxHover ? boxHover.value : "").toContain("box");

    const [boxDefinition] = definition(index, uri, boxRightEdge);
    expect(boxDefinition).toBeDefined();
    expect(textAtRange(source, boxDefinition!.range)).toBe("box");
    const [readDefinition] = definition(index, uri, readStart);
    expect(textAtRange(source, readDefinition!.range)).toBe("Read");

    const boxReferences = references(index, uri, boxRightEdge, true);
    expect(boxReferences.map((location) => textAtRange(source, location.range))).toEqual(["box", "box"]);
    expect(highlights(index, uri, boxRightEdge)).toHaveLength(2);
    expect(prepareRename(index, uri, boxRightEdge)).toMatchObject({ placeholder: "box" });

    const renamed = rename(index, {
      textDocument: { uri },
      position: boxRightEdge,
      newName: "renamedBox",
    });
    const boxEdits = renamed.changes?.[uri] ?? [];
    expect(boxEdits).toHaveLength(2);
    expect(boxEdits.every((edit) => textAtRange(source, edit.range) === "box")).toBe(true);

    expect(prepareCallHierarchy(index, uri, positionAt(source, "main()", "main".length)).map((item) => item.name)).toEqual(["main"]);
    expect(prepareTypeHierarchy(index, uri, positionAt(source, "Child:", "Child".length)).map((item) => item.name)).toEqual(["Child"]);

    const asmValueOffset = source.indexOf("value;) { MOV");
    const asmValuePosition = positionAt(source, "value;) { MOV");
    const valueSymbol = state.analysis.symbols.find((symbol) => symbol.kind === "local" && symbol.name === "value");
    expect(valueSymbol).toBeDefined();
    const internalAsmReferences = state.analysis.references.filter((reference) =>
      reference.symbolId === valueSymbol!.id && reference.range.start.offset === asmValueOffset);
    expect(internalAsmReferences.map((reference) => reference.write === true).sort()).toEqual([false, true]);

    const valueHighlights = highlights(index, uri, asmValuePosition);
    const asmHighlights = valueHighlights.filter((highlight) =>
      lspPositionToOffset(source, highlight.range.start) === asmValueOffset);
    expect(asmHighlights).toEqual([expect.objectContaining({ kind: DocumentHighlightKind.Write })]);
    expect(valueHighlights.filter((highlight) => highlight.kind === DocumentHighlightKind.Read)).toHaveLength(2);

    const unicodeRightEdges = [
      { name: "café", needle: "café+𐐀value", rightToken: "+", newName: "renamedCafe" },
      { name: "κόσμος", needle: "κόσμος)", rightToken: ")", newName: "renamedGreek" },
      { name: "变量", needle: "变量;", rightToken: ";", newName: "renamedCjk" },
      { name: "𐐀value", needle: "𐐀value;", rightToken: ";", newName: "renamedAstral" },
    ];
    for (const { name, needle, rightToken, newName } of unicodeRightEdges) {
      const rightEdge = positionAt(source, needle, name.length);
      const rightEdgeOffset = lspPositionToOffset(source, rightEdge);
      expect(state.parse.allTokens.find((token) => token.range.start.offset === rightEdgeOffset)?.lexeme, name).toBe(rightToken);
      const contents = hover(index, uri, rightEdge)?.contents;
      const hoverValue = typeof contents === "string" ? contents : contents && "value" in contents ? contents.value : "";
      expect(hoverValue, name).toContain(name);

      const [target] = definition(index, uri, rightEdge);
      expect(target, name).toBeDefined();
      expect(textAtRange(source, target!.range), name).toBe(name);
      expect(references(index, uri, rightEdge, true).map((location) => textAtRange(source, location.range)), name).toEqual([name, name]);
      expect(prepareRename(index, uri, rightEdge), name).toMatchObject({ placeholder: name });
      expect(highlights(index, uri, rightEdge).map((highlight) => textAtRange(source, highlight.range)), name).toEqual([name, name]);

      const unicodeRename = rename(index, {
        textDocument: { uri },
        position: rightEdge,
        newName,
      });
      const unicodeEdits = unicodeRename.changes?.[uri] ?? [];
      expect(unicodeEdits, name).toHaveLength(2);
      expect(unicodeEdits.every((edit) => textAtRange(source, edit.range) === name), name).toBe(true);
    }
  });

  it("F2 preserve blank lines", () => {
    const source = `module app{
I16 first(){ret 1;}



I16 second(){
I16 value=1;


ret value;
}
}`;
    const { state } = fixture(source);
    const [edit] = formatting(state);
    expect(edit).toBeDefined();
    const formatted = applyEdit(source, edit!);

    expect(formatted).toContain("    }\n\n    I16 second()");
    expect(formatted).toContain("        I16 value = 1;\n\n        ret value;");
    expect(formatted).not.toContain("\n\n\n");
    expect(formatting(fixture(formatted).state)).toEqual([]);

    const crlfSource = "module app {\r\n    I16 first(){ret 1;}\r\n\r\n    I16 second(){ret 2;}\r\n    I16 third(){ret 3;}\r\n}";
    const crlf = fixture(crlfSource);
    const selectedRange = {
      start: { line: 2, character: 0 },
      end: { line: 3, character: "    I16 second(){ret 2;}".length },
    };
    const [rangeEdit] = formatting(crlf.state, selectedRange);
    expect(rangeEdit).toBeDefined();
    expect(rangeEdit?.range).toEqual({
      start: { line: 2, character: 0 },
      end: { line: 4, character: 0 },
    });
    const rangeFormatted = applyEdit(crlfSource, rangeEdit!);
    const untouchedPrefix = crlfSource.slice(0, lspPositionToOffset(crlfSource, { line: 2, character: 0 }));
    const untouchedSuffix = crlfSource.slice(lspPositionToOffset(crlfSource, { line: 4, character: 0 }));
    expect(rangeFormatted.startsWith(untouchedPrefix)).toBe(true);
    expect(rangeFormatted.endsWith(untouchedSuffix)).toBe(true);
    expect(rangeFormatted).toContain("    I16 first(){ret 1;}\r\n\r\n    I16 second() {\r\n        ret 2;\r\n    }\r\n    I16 third(){ret 3;}");
    expect(rangeFormatted.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("F3 Init signature active parameter", () => {
    const source = `module app {
    class Box {
        OnAlloc(I16 first, I16 second) {
        }
    }

    I16 add(I16 left, I16 right) {
        ret left + right;
    }

    I16 main() {
        Box box = Init<Box>(second: 2, first: 1);
        ret add(1, 2);
    }
}`;
    const { index, uri } = fixture(source);

    const second = signatureHelp(index, uri, positionAt(source, "second: 2", "second: ".length));
    const first = signatureHelp(index, uri, positionAt(source, "first: 1", "first: ".length));
    expect(second?.activeParameter).toBe(1);
    expect(first?.activeParameter).toBe(0);
    // One call form: Init's parameters read like every function's, those of the effective OnAlloc.
    expect(second?.signatures[0]?.parameters?.map((parameter) => parameter.label)).toEqual(["I16 first", "I16 second"]);
    expect(second?.signatures[0]?.label).toBe("Box Init<Box>(I16 first, I16 second)");
    for (const parameter of second?.signatures[0]?.parameters ?? []) {
      expect(second?.signatures[0]?.label).toContain(String(parameter.label));
    }

    expect(signatureHelp(index, uri, positionAt(source, "add(1, 2)", "add(".length))?.activeParameter).toBe(0);
    expect(signatureHelp(index, uri, positionAt(source, "add(1, 2)", "add(1, ".length))?.activeParameter).toBe(1);

    const trailingSource = source.replace("second: 2, first: 1", "second: 2, ");
    const trailing = fixture(trailingSource);
    expect(signatureHelp(
      trailing.index,
      trailing.uri,
      positionAt(trailingSource, "second: 2, )", "second: 2, ".length),
    )?.activeParameter).toBe(0);

    const duplicateSource = source.replace("second: 2, first: 1", "second: 2, second: 3, ");
    const duplicate = fixture(duplicateSource);
    expect(signatureHelp(
      duplicate.index,
      duplicate.uri,
      positionAt(duplicateSource, "second: 2, second: 3, )", "second: 2, second: 3, ".length),
    )?.activeParameter).toBe(0);

    const incompleteSource = source.replace("second: 2, first: 1", "second: 2, fir");
    const incomplete = fixture(incompleteSource);
    expect(signatureHelp(
      incomplete.index,
      incomplete.uri,
      positionAt(incompleteSource, "second: 2, fir", "second: 2, fir".length),
    )?.activeParameter).toBe(0);
  });

  it("F4 useful inlay hints", () => {
    const source = `module app {
    class Box {
        OnAlloc(I16 initial, I16 step) {
        }
    }

    U0 take(I16 amount) {
        ret;
    }

    I16 main() {
        I16 combined = 1 + 2;
        Box box = Init<Box>(step: 2, initial: 1);
        take(combined);
        if (combined == 3) {
            Print(combined + 1);
        }
        while (combined < 4) {
            combined += 1;
        }
        for (I16 index = 0; index < 1; index++) {
            combined += index;
        }
        ret combined + 2;
    }
}`;
    const configured = fixture(source, {
      inlayHints: { parameterNames: true, inferredTypes: true, layout: false },
    });
    const hints = inlayHints(configured.index, configured.state);

    expect(hints.some((hint) => hint.kind === InlayHintKind.Parameter && hint.label === "initial:" && hint.position.line === positionAt(source, "step: 2").line)).toBe(false);
    expect(hints.some((hint) => hint.kind === InlayHintKind.Parameter && hint.label === "step:" && hint.position.line === positionAt(source, "initial: 1").line)).toBe(false);
    expect(hints.some((hint) => hint.kind === InlayHintKind.Parameter && hint.label === "amount:")).toBe(true);

    expect(hintAt(source, hints, ": I16", "1 + 2", "1 + 2".length)).toBeDefined();
    expect(hintAt(source, hints, ": Bool", "combined == 3", "combined == 3".length)).toBeUndefined();
    expect(hintAt(source, hints, ": Bool", "combined < 4", "combined < 4".length)).toBeUndefined();
    expect(hintAt(source, hints, ": Bool", "index < 1", "index < 1".length)).toBeUndefined();
    expect(hintAt(source, hints, ": I16", "0; index", 1)).toBeDefined();
    expect(hintAt(source, hints, ": I16", "combined + 1", "combined + 1".length)).toBeUndefined();
    expect(hintAt(source, hints, ": I16", "combined + 2", "combined + 2".length)).toBeUndefined();
  });

  it("F5 semantic token consistency", () => {
    const validSource = `module app {
    class Box {
    }

    I16 main() {
        Box box;
        ret 0;
    }
}`;
    const valid = fixture(validSource);
    const full = decodeSemanticTokens(validSource, semanticTokens(valid.state).data);
    const boxLine = positionAt(validSource, "Box box").line;
    const ranged = decodeSemanticTokens(validSource, semanticTokens(valid.state, {
      start: { line: boxLine, character: 0 },
      end: { line: boxLine + 1, character: 0 },
    }).data);
    expect(ranged).toEqual(full.filter((token) => token.line === boxLine));
    const declaration = full.find((token) => token.text === "Box" && token.line === positionAt(validSource, "Box {").line);
    expect(declaration).toMatchObject({ tokenType: "class" });
    expect(declaration?.tokenModifiers).toEqual(expect.arrayContaining(["declaration", "definition"]));

    const multilineSource = "module app {\r\nalpha\r\nbeta\r\n}";
    const multiline = fixture(multilineSource);
    const alpha = multiline.state.parse.allTokens.find((token) => token.lexeme === "alpha")!;
    const beta = multiline.state.parse.allTokens.find((token) => token.lexeme === "beta")!;
    const multilineRange: VelaRange = { uri: multiline.uri, start: alpha.range.start, end: beta.range.end };
    // Comments are left to the TextMate grammar (PROMPT 3.2A); a synthetic multi-line identifier
    // still exercises the per-line segment splitting.
    const multilineIdentifier: Token = {
      ...alpha,
      kind: TokenKind.Identifier,
      value: "alpha\r\nbeta",
      lexeme: "alpha\r\nbeta",
      range: multilineRange,
    };
    multiline.state.parse.allTokens = multiline.state.parse.allTokens
      .filter((token) => token !== alpha && token !== beta)
      .concat(multilineIdentifier)
      .sort((left, right) => left.range.start.offset - right.range.start.offset);

    const multilineFull = decodeSemanticTokens(multilineSource, semanticTokens(multiline.state).data)
      .filter((token) => token.tokenType === "variable");
    expect(multilineFull).toEqual([
      expect.objectContaining({ line: 1, character: 0, length: 5, text: "alpha" }),
      expect.objectContaining({ line: 2, character: 0, length: 4, text: "beta" }),
    ]);
    const multilineRangeTokens = decodeSemanticTokens(multilineSource, semanticTokens(multiline.state, {
      start: { line: 1, character: 2 },
      end: { line: 2, character: 2 },
    }).data).filter((token) => token.tokenType === "variable");
    expect(multilineRangeTokens).toEqual([
      expect.objectContaining({ line: 1, character: 2, length: 3, text: "pha" }),
      expect.objectContaining({ line: 2, character: 0, length: 2, text: "be" }),
    ]);
  });

  it("F6 contextual completion", () => {
    const source = `module app {
    type Contract {
        skeleton I16 Act(I16 value);
    }

    class Base {
        I16 Mix(I16 value) {
            ret value;
        }
    }

    class Box : Base {
        I16 field;

        OnAlloc(I16 seed) {
        }

        OnFree() {
        }

        I16 Mix(U8 value) {
            ret value;
        }

        I16 Read() {
            ret field;
        }
    }

    class Child : Base {
    }

    I16 global = 7;

    I16 first() {
        I16 hidden = 1;
        ret hidden;
    }

    I16 main() {
        Box box;
        box.Read();
        ret 0;
    }
}`;
    const { index, uri } = fixture(source);

    const statementItems = completions(index, uri, positionAt(source, "ret 0"));
    const statementLabels = statementItems.map((item) => item.label);
    expect(statementLabels).toContain("if");
    expect(statementLabels).toEqual(expect.arrayContaining(["Print", "first", "global"]));
    expect(statementLabels).not.toEqual(expect.arrayContaining(["module", "class", "OnAlloc", "OnFree", "hidden"]));

    const moduleLabels = completions(index, uri, positionAt(source, "\n    I16 first")).map((item) => item.label);
    expect(moduleLabels).toEqual(expect.arrayContaining(["import", "alias", "class", "type", "I16", "Base", "Box", "Child", "Contract"]));
    expect(moduleLabels).not.toEqual(expect.arrayContaining(["Print", "first", "global", "if", "ret", "ASM", "OnAlloc"]));

    const classLabels = completions(
      index,
      uri,
      positionAt(source, "class Child : Base {", "class Child : Base {".length),
    ).map((item) => item.label);
    expect(classLabels).toEqual(expect.arrayContaining(["OnAlloc", "OnFree", "Mix", "I16", "Base", "Contract"]));
    expect(classLabels).not.toEqual(expect.arrayContaining(["Print", "first", "global", "if", "ret", "ASM", "skeleton"]));

    const typeBodyLabels = completions(
      index,
      uri,
      positionAt(source, "type Contract {", "type Contract {".length),
    ).map((item) => item.label);
    expect(typeBodyLabels).toEqual(expect.arrayContaining(["skeleton", "I16", "Base", "Contract"]));
    expect(typeBodyLabels).not.toEqual(expect.arrayContaining(["Print", "first", "global", "if", "ret", "ASM", "OnAlloc"]));

    const signatureLabels = completions(index, uri, positionAt(source, "Act(I16 value)", "Act(".length)).map((item) => item.label);
    expect(signatureLabels).toEqual(expect.arrayContaining(["I16", "Base", "Contract"]));
    expect(signatureLabels).not.toEqual(expect.arrayContaining(["Print", "first", "global", "if", "ret", "ASM", "skeleton", "OnAlloc"]));

    const nonSkeletonHeaders = [
      { label: "top-level", needle: "first()", offset: "first(".length },
      { label: "top-level pre-body gap", needle: "first() {", offset: "first()".length },
      { label: "method", needle: "Mix(I16 value)", offset: "Mix(".length },
      { label: "OnAlloc", needle: "OnAlloc(I16 seed)", offset: "OnAlloc(".length },
      { label: "OnFree", needle: "OnFree()", offset: "OnFree(".length },
    ];
    for (const context of nonSkeletonHeaders) {
      const labels = completions(index, uri, positionAt(source, context.needle, context.offset)).map((item) => item.label);
      expect(labels, context.label).toEqual(expect.arrayContaining(["I16", "Base", "Contract"]));
      expect(labels, context.label).not.toEqual(expect.arrayContaining([
        "if",
        "ret",
        "ASM",
        "Print",
        "global",
        "first",
        "field",
        "value",
        "seed",
        "skeleton",
        "OnAlloc",
        "OnFree",
      ]));
    }

    const methodBodyLabels = completions(index, uri, positionAt(source, "ret value;")).map((item) => item.label);
    expect(methodBodyLabels).toEqual(expect.arrayContaining(["if", "ret", "ASM", "Print", "value"]));
    const lifecycleBodyLabels = completions(
      index,
      uri,
      positionAt(source, "OnAlloc(I16 seed) {", "OnAlloc(I16 seed) {".length),
    ).map((item) => item.label);
    expect(lifecycleBodyLabels).toEqual(expect.arrayContaining(["if", "ret", "ASM", "Print", "seed"]));

    const memberItems = completions(index, uri, positionAt(source, "box.Read", "box.".length));
    expect(memberItems.map((item) => item.label)).toEqual(expect.arrayContaining(["field", "Read", "Mix"]));
    expect(memberItems.map((item) => item.label)).not.toEqual(expect.arrayContaining(["if", "Base", "box"]));
    const overloads = memberItems.filter((item) => item.label === "Mix");
    expect(overloads).toHaveLength(2);
    expect(new Set(overloads.map((item) => item.detail)).size).toBe(2);
    expect(new Set(overloads.map((item) => item.sortText)).size).toBe(2);

    const typeItems = completions(index, uri, positionAt(source, ": Base", ": ".length));
    expect(typeItems.map((item) => item.label)).toEqual(expect.arrayContaining(["Base", "Box", "Child"]));
    expect(typeItems.every((item) => item.kind === CompletionItemKind.Class || item.kind === CompletionItemKind.Interface)).toBe(true);
    expect(typeItems.map((item) => item.label)).not.toEqual(expect.arrayContaining(["if", "I16", "box", "hidden"]));

    for (const item of [
      ...statementItems,
      ...memberItems,
      ...typeItems,
      ...completions(index, uri, positionAt(source, "\n    I16 first")),
      ...completions(index, uri, positionAt(source, "type Contract {", "type Contract {".length)),
    ]) {
      expect(item.sortText, item.label).toBeTruthy();
      expect(item.filterText, item.label).toBe(item.label);
    }
  });
});
