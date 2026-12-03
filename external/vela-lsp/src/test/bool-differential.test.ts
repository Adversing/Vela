import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compilerVerdict, conformanceProblems, lspVerdict, mapLimited, pathKey, velaRoot } from "./conformance.js";

// PROMPT 3.7: variants of stdlib/types/bool.vl in a copied stdlib (as tests/test_static_bool.py does);
// compiler and LSP must give the same verdict, on the same line, for every program under every variant.
const ORIGINAL = readFileSync(join(velaRoot, "stdlib", "types", "bool.vl"), "utf8");

function replaced(from: string | RegExp, to: string): string {
  const next = ORIGINAL.replace(from, to);
  if (next === ORIGINAL) throw new Error(`bool.vl variant did not apply: ${from}`);
  return next;
}

const VARIANTS: Record<string, string> = {
  original: ORIGINAL,
  "OnAlloc with two parameters": replaced("OnAlloc(I8 val) {", "OnAlloc(I8 val, I8 extra) {"),
  "payload 7 for true": replaced("[[static, visible]] Bool true = Init<Bool>(val: 1);", "[[static, visible]] Bool true = Init<Bool>(val: 7);"),
  "payload 0 for true": replaced("[[static, visible]] Bool true = Init<Bool>(val: 1);", "[[static, visible]] Bool true = Init<Bool>(val: 0);"),
  "payload 2 for false": replaced("[[static, visible]] Bool false = Init<Bool>(val: 0);", "[[static, visible]] Bool false = Init<Bool>(val: 2);"),
  "payload out of I8 range": replaced("[[static, visible]] Bool true = Init<Bool>(val: 1);", "[[static, visible]] Bool true = Init<Bool>(val: 300);"),
  "value field renamed": ORIGINAL.replace(/\bvalue\b/gu, "payload"),
  "value field declared only": replaced("[[get, visible]] I8 value;", "[[get, visible]] I8 payload;\n        [[visible]] I16 value;"),
  "true without static": replaced("[[static, visible]] Bool true = Init<Bool>(val: 1);", "[[visible]] Bool true = Init<Bool>(val: 1);"),
  "false missing": replaced("[[static, visible]] Bool false = Init<Bool>(val: 0);", ""),
  "self.value constructor": replaced("            value = val;", "            self.value = val;"),
  "two-statement constructor": replaced("            value = val;", "            value = val;\n            value = val;"),
  "bare assignment from a parameter named value": ORIGINAL.replace("OnAlloc(I8 val) {", "OnAlloc(I8 value) {").replace("            value = val;", "            value = value;").replace(/Init<Bool>\(val: /gu, "Init<Bool>(value: "),
  "extra static Bool": replaced("[[static, visible]] Bool false = Init<Bool>(val: 0);", "[[static, visible]] Bool false = Init<Bool>(val: 0);\n    [[static, visible]] Bool maybe = Init<Bool>(val: 1);"),
  "constructor parameter named value": ORIGINAL.replace("OnAlloc(I8 val) {", "OnAlloc(I8 value) {").replace("            value = val;", "            self.value = value;").replace(/Init<Bool>\(val: /gu, "Init<Bool>(value: "),
};

const PROGRAMS: Record<string, string> = {
  "explicit import": "module app {\n    import stdlib::types::{bool};\n    I16 main() {\n        Bool flag = true;\n        if (flag) {\n            ret 1;\n        }\n        ret 0;\n    }\n}\n",
  "implicit comparison": "module app {\n    I16 main() {\n        I16 x = 1;\n        if (x < 2) {\n            ret 1;\n        }\n        ret 0;\n    }\n}\n",
  "while true completes": "module app {\n    import stdlib::types::{bool};\n    I16 Loop() {\n        while (true) {\n            ret 1;\n        }\n    }\n    I16 main() {\n        ret Loop();\n    }\n}\n",
  "for false completes": "module app {\n    import stdlib::types::{bool};\n    I16 Loop() {\n        for (I16 i = 0; false; i++) {\n            ret 1;\n        }\n    }\n    I16 main() {\n        ret Loop();\n    }\n}\n",
  "while extra static completes": "module app {\n    import stdlib::types::{bool};\n    I16 Loop() {\n        while (bool::maybe) {\n            ret 1;\n        }\n    }\n    I16 main() {\n        ret Loop();\n    }\n}\n",
  "comparison only in a field initializer": "module app {\n    class Box {\n        I16 size = 1 < 2;\n    }\n    I16 main() {\n        ret 0;\n    }\n}\n",
  "no booleans": "module app {\n    I16 main() {\n        ret 0;\n    }\n}\n",
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function workspace(boolSource: string, program: string) {
  const root = mkdtempSync(join(tmpdir(), "vela-bool-variant-"));
  roots.push(root);
  cpSync(join(velaRoot, "stdlib"), join(root, "lib", "stdlib"), { recursive: true });
  writeFileSync(join(root, "lib", "stdlib", "types", "bool.vl"), boolSource);
  mkdirSync(join(root, "project"));
  writeFileSync(join(root, "project", "main.vl"), program);
  return { entry: join(root, "project", "main.vl"), projectRoot: join(root, "project"), stdlibParent: join(root, "lib") };
}

describe("canonical Bool validation against the compiler (PROMPT 3.7)", () => {
  it("gives the compiler's verdict for every bool.vl variant and program", async () => {
    const cases = Object.entries(VARIANTS).flatMap(([variant, source]) =>
      Object.entries(PROGRAMS).map(([program, text]) => ({ name: `${variant} / ${program}`, ...workspace(source, text) })));

    const outcomes = await mapLimited(cases, 4, async (testCase) => {
      const compiler = await compilerVerdict(testCase);
      return { name: testCase.name, valid: compiler.ok, problems: conformanceProblems(compiler, lspVerdict(testCase)) };
    });

    expect(outcomes.filter((outcome) => outcome.problems.length > 0)).toEqual([]);
    // Both verdicts occur, so the comparison is not vacuous.
    expect(outcomes.some((outcome) => outcome.valid)).toBe(true);
    expect(outcomes.some((outcome) => !outcome.valid)).toBe(true);
  }, 600_000);
});

describe("canonical Bool diagnostics", () => {
  it("reports the compiler's message in bool.vl and its reason, with the location, in the user's file", async () => {
    const testCase = workspace(VARIANTS["true without static"]!, PROGRAMS["implicit comparison"]!);
    const compiler = await compilerVerdict(testCase);
    const lsp = lspVerdict(testCase);
    const boolFile = pathKey(join(testCase.stdlibParent, "stdlib", "types", "bool.vl"));

    expect(compiler).toMatchObject({ ok: false, message: "stdlib::types::bool must declare [[static]] Bool true = Init<Bool>(...)", file: boolFile, line: 7 });
    expect(lsp.errorsByFile.get(boolFile)?.map((diagnostic) => [diagnostic.range.start.line, diagnostic.message])).toContainEqual([7, compiler.message]);
    expect(lsp.entryErrors).toEqual([expect.objectContaining({
      code: "vela.sem.importedModuleError",
      message: `imported module 'bool' has errors: ${compiler.message}`,
      // The compiler stops at its first error; the editor lists every error of bool.vl.
      related: [
        expect.objectContaining({ message: compiler.message, range: expect.objectContaining({ start: expect.objectContaining({ line: 7 }) }) }),
        expect.objectContaining({ message: "global initializer for 'true' must be a static literal" }),
      ],
    })]);
  }, 60_000);
});
