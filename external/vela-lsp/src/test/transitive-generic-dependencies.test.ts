import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { compilerVerdict, pathKey } from "./conformance.js";

const STDLIB = resolve("..", "..", "stdlib");
// A uses F<I16> from B; only the instance checks the Cast in F's generic body against C's helper.
const A = "module a {\n    import b::{F};\n    I16 main() { ret F<I16>(1); }\n}\n";
const B = "module b {\n    import c::{helper};\n    [[visible]] T F<T>(T x) { ret Cast<T>(helper(1)); }\n}\n";
const C_BEFORE = "module c {\n    [[visible]] I16 helper(I16 x) { ret x; }\n}\n";
const C_AFTER = "module c {\n    [[visible]] F16 helper(I16 x) { ret 1.5; }\n}\n";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(c: string): string {
  const root = mkdtempSync(join(tmpdir(), "vela-transitive-generic-"));
  roots.push(root);
  writeFileSync(join(root, "a.vl"), A);
  writeFileSync(join(root, "b.vl"), B);
  writeFileSync(join(root, "c.vl"), c);
  return root;
}

describe("a generic body's transitive dependencies (P1.7)", () => {
  it("gives A the compiler's diagnostic after an in-memory edit of helper's signature", async () => {
    const root = project(C_BEFORE);
    const index = new WorkspaceIndex(join(root, "server"));
    index.configure([root], { requireMainDiagnostic: "off", stdlibPath: STDLIB });
    const uri = (name: string) => pathToFileURL(join(root, name)).toString();
    const errors = () => index.diagnostics(uri("a.vl")).filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error);
    index.updateOpenDocument(uri("a.vl"), A, 1);
    index.updateOpenDocument(uri("c.vl"), C_BEFORE, 1);
    expect(errors()).toEqual([]);

    index.updateOpenDocument(uri("c.vl"), C_AFTER, 2);

    const edited = project(C_AFTER);
    const compiler = await compilerVerdict({ entry: join(edited, "a.vl"), projectRoot: edited });
    expect(compiler).toMatchObject({ ok: false, file: pathKey(join(edited, "a.vl")) });
    expect(errors().map((diagnostic) => ({ message: diagnostic.message, line: diagnostic.range.start.line, column: diagnostic.range.start.column })))
      .toEqual([{ message: compiler.message, line: compiler.line, column: compiler.column }]);
  }, 60_000);
});
