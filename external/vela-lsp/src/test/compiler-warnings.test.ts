import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { lspRoot, velaRoot } from "./conformance.js";
import { findPythonCommand } from "./python.js";

// The LSP must report exactly the compiler's warnings: redundant, duplicate and unused imports
// (a `*` none of whose names is used included), an ignored non-U0 call result, and a statement
// with no effect. Each program's name ends with the number of warnings the compiler reports for it.
const PROGRAMS: Record<string, string> = {
  "import warnings: 4": [
    "module app {",
    "    import stdlib::core::prelude::{I16};",
    "    import stdlib::types::bool::{Bool};",
    "    import stdlib::types::bool::{Bool};",
    "    import stdlib::types::int::{Int};",
    "    import stdlib::types::char::*;",
    "    I16 main() {",
    "        Bool flag = true;",
    "        ret 0;",
    "    }",
    "}",
    "",
  ].join("\n"),
  "redundant glob: 1": [
    "module app {",
    "    import stdlib::types::bool::{Bool};",
    "    import stdlib::types::bool::*;",
    "    import stdlib::types::int::*;",
    "    I16 main() {",
    "        Bool flag = true;",
    "        Int n = 2;",
    "        ret n.Abs();",
    "    }",
    "}",
    "",
  ].join("\n"),
  "boxed values: 0": "module app {\n    import stdlib::types::bool::{Bool};\n    I16 main() {\n        Bool flag = true;\n        I16 x = 1;\n        if (flag.IsTrue() && x < 2) {\n            ret 1;\n        }\n        ret 0;\n    }\n}\n",
  "same-named class: 0": "module app {\n    class Bool {\n        I8 v;\n    }\n    I16 main() {\n        Bool b = Init<Bool>();\n        ret 0;\n    }\n}\n",
  "ignored call results: 4": [
    "module app {",
    "    class Persona {",
    "        [[get]] I16 eta;",
    "        OnAlloc() { eta = 3; }",
    "        U0 Saluta() { ret; }",
    "    }",
    "    I16 Doppio(I16 x) { ret x + x; }",
    "    U0 main() {",
    "        Persona mario = Init<Persona>();",
    "        Ptr<Persona> p = mario.Pointer();",
    "        mario.GetEta();",
    "        p.GetEta();",
    "        mario.Saluta();",
    "        Doppio(2);",
    "        I16 kept = Doppio(1);",
    "        {mario, p}.Saluta();",
    "        Init<Persona>();",
    "    }",
    "}",
    "",
  ].join("\n"),
  "statements with no effect: 3": [
    "module app {",
    "    I16 Doppio(I16 x) { ret x + x; }",
    "    U0 main() {",
    "        I16 i = 0;",
    "        Ptr<I16> cell = Cast<Ptr<I16>>(Malloc(2));",
    "        i + 1;",
    "        i;",
    "        *cell;",
    "        i++;",
    "        i + Doppio(i);",
    "        for (I16 j = 0; j < 2; j++) { i += j; }",
    "    }",
    "}",
    "",
  ].join("\n"),
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

type Warning = { message: string; line: number; column: number };

/** The compiler CLI (velac) prints warnings before its success line. */
function compilerWarnings(entry: string, projectRoot: string): Warning[] {
  const result = spawnSync(findPythonCommand(), ["-m", "src.main", entry, "-o", join(projectRoot, "out.de1")], {
    cwd: velaRoot,
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return [...result.stdout.matchAll(/^warning: (.*)\r?\n --> .*:(\d+):(\d+)\s*$/gmu)]
    .map((match) => ({ message: match[1]!.trim(), line: Number(match[2]), column: Number(match[3]) }));
}

function lspWarnings(entry: string, projectRoot: string): Warning[] {
  const index = new WorkspaceIndex(lspRoot);
  index.configure([projectRoot], { requireMainDiagnostic: "off" });
  const uri = pathToFileURL(entry).toString();
  index.updateOpenDocument(uri, readFileSync(entry, "utf8"));
  return index.diagnostics(uri)
    .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Warning)
    .map((diagnostic) => ({ message: diagnostic.message, line: diagnostic.range.start.line, column: diagnostic.range.start.column }));
}

describe("compiler warnings", () => {
  it.each(Object.entries(PROGRAMS))("matches the compiler for %s", (name, program) => {
    const projectRoot = mkdtempSync(join(tmpdir(), "vela-warnings-"));
    roots.push(projectRoot);
    const entry = join(projectRoot, "main.vl");
    writeFileSync(entry, program);

    const compiler = compilerWarnings(entry, projectRoot);
    expect(lspWarnings(entry, projectRoot)).toEqual(compiler);
    expect(compiler.length).toBe(Number(name.split(": ")[1]));
  }, 60_000);
});
