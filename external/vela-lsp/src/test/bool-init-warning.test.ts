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

// The compiler warns on an explicit Init<Bool> outside stdlib/types/bool.vl; the LSP must report the same warning.
const PROGRAMS: Record<string, string> = {
  "local heap Bool": "module app {\n    import stdlib::types::{bool};\n    I16 main() {\n        Bool owned = Init<Bool>(val: 2);\n        Free(owned);\n        ret 0;\n    }\n}\n",
  "static Bool": "module app {\n    import stdlib::types::{bool};\n    [[static]] Bool ready = Init<Bool>(val: 1);\n    I16 main() {\n        if (ready) {\n            ret 1;\n        }\n        ret 0;\n    }\n}\n",
  "canonical values": "module app {\n    import stdlib::types::{bool};\n    I16 main() {\n        Bool flag = true;\n        I16 x = 1;\n        if (flag && x < 2) {\n            ret 1;\n        }\n        ret 0;\n    }\n}\n",
  "same-named class": "module app {\n    class Bool {\n        I8 v;\n    }\n    I16 main() {\n        Bool b = Init<Bool>();\n        Free(b);\n        ret 0;\n    }\n}\n",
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

describe("explicit Init<Bool> warning", () => {
  it.each(Object.entries(PROGRAMS))("matches the compiler for %s", (name, program) => {
    const projectRoot = mkdtempSync(join(tmpdir(), "vela-bool-init-"));
    roots.push(projectRoot);
    const entry = join(projectRoot, "main.vl");
    writeFileSync(entry, program);

    const compiler = compilerWarnings(entry, projectRoot);
    expect(lspWarnings(entry, projectRoot)).toEqual(compiler);
    expect(compiler.length).toBe(name.endsWith("Bool") ? 1 : 0);
  }, 60_000);
});
