import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compilerVerdict, lspRoot, lspVerdict } from "./conformance.js";

// A multi-dispatch argument that is not copyable, and an object that holds the address of a local, are
// reported like the compiler: same text, hint, line and column.
const corpusRoot = join(lspRoot, "src", "test", "fixtures", "conformance");
const cases = readdirSync(corpusRoot).filter((name) =>
  /several_targets|the_address_of_local_x|holds_the_address_of_a_local_is_rejected|instance_at_its_use_class_Res_OnFree_nclass_Box/u.test(name));

describe("multi-dispatch copies and objects holding a local address", () => {
  it("has a fixture for each rejected use", () => {
    expect(cases.length).toBe(13);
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
