import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compilerVerdict, lspRoot, lspVerdict } from "./conformance.js";

// The address of a temporary, and a field of one, are reported like the compiler: same text, hint, line and column.
const corpusRoot = join(lspRoot, "src", "test", "fixtures", "conformance");
const cases = readdirSync(corpusRoot).filter((name) =>
  /(stores|returns|frees|storing)_the_address_of_a_temporary|address_of_requires_an_addressable_expression|cannot_assign_to_a_field_of_a_temporary_object/u.test(name));

describe("address of a temporary", () => {
  it("has a fixture for each rejected use", () => {
    expect(cases.length).toBe(12);
  });

  it.each(cases)("reports %s like the compiler", async (name) => {
    const testCase = { entry: join(corpusRoot, name), projectRoot: corpusRoot };
    const compiler = await compilerVerdict(testCase);
    expect(compiler.ok).toBe(false);
    expect(lspVerdict(testCase).entryErrors.map((diagnostic) => ({
      message: diagnostic.message,
      hint: diagnostic.hint,
      line: diagnostic.range.start.line,
      column: diagnostic.range.start.column,
    }))).toEqual([{ message: compiler.message, hint: compiler.hint, line: compiler.line, column: compiler.column }]);
  }, 60_000);
});
