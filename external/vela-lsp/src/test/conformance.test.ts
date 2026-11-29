import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { compilerVerdict, conformanceProblems, type ConformanceCase, duplicateDiagnostics, lspRoot, lspVerdict, mapLimited, velaRoot } from "./conformance.js";

// PROMPT 3.8: every program gets the same verdict from the Python compiler and the LSP, and an
// error on the same line of the same file. Directories are multi-module cases rooted at main.vl.
const corpusRoot = join(lspRoot, "src", "test", "fixtures", "conformance");
const examplesRoot = join(velaRoot, "examples");

function corpus(): (ConformanceCase & { name: string })[] {
  const cases = readdirSync(corpusRoot, { withFileTypes: true }).map((entry) => entry.isDirectory()
    ? { name: entry.name, entry: join(corpusRoot, entry.name, "main.vl"), projectRoot: join(corpusRoot, entry.name) }
    : { name: entry.name, entry: join(corpusRoot, entry.name), projectRoot: corpusRoot });
  // examples/tags.vl is an empty untracked scratch file, excluded by the PROMPT.
  const examples = readdirSync(examplesRoot)
    .filter((name) => name.endsWith(".vl") && name !== "tags.vl")
    .map((name) => ({ name: `examples/${name}`, entry: join(examplesRoot, name), projectRoot: examplesRoot }));
  return [...cases, ...examples];
}

describe("compiler and LSP conformance (PROMPT 3.8)", () => {
  it("agrees with the compiler on every corpus program and never repeats a diagnostic", async () => {
    const cases = corpus();
    expect(cases.every((testCase) => existsSync(testCase.entry))).toBe(true);

    const outcomes = await mapLimited(cases, 4, async (testCase) => {
      const compiler = await compilerVerdict(testCase);
      const lsp = lspVerdict(testCase);
      return {
        name: testCase.name,
        valid: compiler.ok,
        problems: [...conformanceProblems(compiler, lsp), ...duplicateDiagnostics(lsp).map((duplicate) => `duplicate diagnostic ${duplicate}`)],
      };
    });

    expect(outcomes.filter((outcome) => outcome.problems.length > 0)).toEqual([]);
    // The corpus must exercise both verdicts.
    expect(outcomes.filter((outcome) => outcome.valid).length).toBeGreaterThanOrEqual(15);
    expect(outcomes.filter((outcome) => !outcome.valid).length).toBeGreaterThanOrEqual(25);
    expect(outcomes.map((outcome) => basename(outcome.name))).toContain("hello.vl");
  }, 300_000);
});
