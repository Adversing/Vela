import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

const BROKEN = "module broken {\n    PrivateWord hidden = 0;\n    [[visible]] I16 Value() { ret 1; }\n}\n";
const FIXED = "module broken {\n    I16 hidden = 0;\n    [[visible]] I16 Value() { ret 1; }\n}\n";
const APP = "module app {\n    import lib::broken::{Value};\n    I16 main() { ret Value(); }\n}\n";
// Classes need `stdlib::core::storeable`, which the temporary roots do not hold.
const STDLIB = resolve("..", "..", "stdlib");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "vela-import-diagnostics-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const index = new WorkspaceIndex(join(root, "server"));
  index.configure([root], { requireMainDiagnostic: "off", stdlibPath: STDLIB });
  const uri = (name: string) => pathToFileURL(join(root, name)).toString();
  const open = (name: string) => index.updateOpenDocument(uri(name), files[name]!);
  const errors = (name: string) => index.diagnostics(uri(name)).filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error);
  return { root, index, uri, open, errors };
}

describe("errors in imported modules (PROMPT 3.5)", () => {
  it("reports an error on the import of a broken module when only the importer is open", () => {
    const { open, errors, uri } = project({ "lib/broken.vl": BROKEN, "app.vl": APP });
    open("app.vl");

    expect(errors("app.vl")).toEqual([expect.objectContaining({
      code: "vela.sem.importedModuleError",
      message: "imported module 'broken' has errors: unknown type 'PrivateWord'",
      range: expect.objectContaining({ start: expect.objectContaining({ line: 2 }) }),
      related: [{ message: "unknown type 'PrivateWord'", range: expect.objectContaining({ uri: uri("lib/broken.vl"), start: expect.objectContaining({ line: 2, column: 5 }) }) }],
    })]);
  });

  it("reports each global unknown type once", () => {
    const { open, errors } = project({ "lib/broken.vl": BROKEN, "single.vl": "module single {\n    Missing value = 0;\n    Missing Read(Missing p) { ret p; }\n    I16 main() { Missing local = 0; ret 0; }\n}\n" });
    open("lib/broken.vl");
    open("single.vl");

    expect(errors("lib/broken.vl").map((diagnostic) => [diagnostic.code, diagnostic.range.start.line])).toEqual([["vela.sem.unknownType", 2]]);
    expect(errors("single.vl").map((diagnostic) => [diagnostic.code, diagnostic.range.start.line, diagnostic.range.start.column])).toEqual([
      ["vela.sem.unknownType", 2, 5],
      ["vela.sem.unknownType", 3, 5],
      ["vela.sem.unknownType", 3, 18],
      ["vela.sem.unknownType", 4, 18],
    ]);
  });

  it("follows transitive imports and import cycles without looping", () => {
    const { open, errors } = project({
      "lib/broken.vl": BROKEN,
      "lib/middle.vl": "module middle {\n    import lib::{broken};\n    [[visible]] I16 Twice() { ret broken::Value() + broken::Value(); }\n}\n",
      "lib/left.vl": "module left {\n    import lib::{right};\n    [[visible]] I16 Left() { ret 1; }\n}\n",
      "lib/right.vl": "module right {\n    import lib::{left};\n    Unknown bad = 0;\n}\n",
      "app.vl": "module app {\n    import lib::{middle, left};\n    I16 main() { ret middle::Twice() + left::Left(); }\n}\n",
    });
    open("app.vl");

    const messages = errors("app.vl").filter((diagnostic) => diagnostic.code === "vela.sem.importedModuleError").map((diagnostic) => [diagnostic.range.start.line, diagnostic.message]);
    expect(messages).toEqual([
      [2, "imported module 'broken' has errors: unknown type 'PrivateWord'"],
      [2, expect.stringMatching(/^imported module '(?:left|right)' has errors: /u)],
    ]);
  });

  it("updates when the dependency changes in a buffer or on disk", () => {
    const { root, index, open, errors, uri } = project({ "lib/broken.vl": BROKEN, "app.vl": APP });
    open("app.vl");
    expect(errors("app.vl")).toHaveLength(1);

    index.updateOpenDocument(uri("lib/broken.vl"), FIXED);
    expect(errors("app.vl")).toEqual([]);
    index.closeDocument(uri("lib/broken.vl"));

    writeFileSync(join(root, "lib", "broken.vl"), BROKEN);
    index.refreshDiskFile(join(root, "lib", "broken.vl"));
    expect(errors("app.vl").map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.importedModuleError"]);

    writeFileSync(join(root, "lib", "broken.vl"), FIXED);
    index.refreshDiskFile(join(root, "lib", "broken.vl"));
    expect(errors("app.vl")).toEqual([]);
  });

  it("does not propagate warnings or hints", () => {
    const { index, open, uri } = project({
      "lib/noisy.vl": "module noisy {\n    class Box {\n        I16 value;\n    }\n    [[visible]] I16 Value() { 1; ret 1; }\n}\n",
      "app.vl": "module app {\n    import lib::noisy::{Value};\n    I16 main() { ret Value(); }\n}\n",
    });
    open("app.vl");

    expect(index.diagnostics(uri("app.vl"))).toEqual([]);
    // Querying the importer analyzed the dependency, which does have a non-error diagnostic.
    expect(index.diagnostics(uri("lib/noisy.vl")).map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.noEffect"]);
  });
});
