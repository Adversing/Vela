import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { compilerVerdict } from "./conformance.js";

const STDLIB = resolve("..", "..", "stdlib");
const APP = "module app {\n    import lib::{*};\n    I16 main() { ret dep::Value(); }\n}\n";
const DEP = "module dep {\n    [[visible]] I16 Value() { ret 1; }\n}\n";
// Files analyzed after `app.vl` (the folders are read in name order): they keep the pass running
// after `app.vl` has looked up the folder `lib`.
const FILLERS = 300;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function workspace(withLib: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "vela-late-removal-"));
  roots.push(root);
  writeFileSync(join(root, "app.vl"), APP);
  if (withLib) {
    mkdirSync(join(root, "lib"));
    writeFileSync(join(root, "lib", "dep.vl"), DEP);
  }
  mkdirSync(join(root, "zz_filler"));
  for (let file = 0; file < FILLERS; file++) {
    const name = `filler_${file.toString().padStart(4, "0")}`;
    writeFileSync(join(root, "zz_filler", `${name}.vl`),
      `module ${name} {\n    I16 Sum(I16 n) { I16 total = 0; for (I16 i = 0; i < n; i++) { total += i * ${file}; } ret total; }\n}\n`);
  }
  return root;
}

function indexOf(root: string): WorkspaceIndex {
  const index = new WorkspaceIndex(join(root, "server"));
  index.configure([root], { requireMainDiagnostic: "off", stdlibPath: STDLIB });
  return index;
}

/** Index `root` while a child process removes the folder `lib` `delay` ms after it is ready. */
async function indexWhileRemovingLib(root: string, delay: number): Promise<WorkspaceIndex> {
  const remover = spawn(process.execPath, ["-e", [
    "const { renameSync, rmSync } = require('node:fs');",
    "const [target, tombstone, delay] = process.argv.slice(1);",
    "process.stdout.write('ready\\n');",
    "setTimeout(() => { renameSync(target, tombstone); rmSync(tombstone, { recursive: true, force: true }); }, Number(delay));",
  ].join(""), join(root, "lib"), join(root, "lib-removed"), String(delay)], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolvePromise, reject) => {
      remover.once("error", reject);
      remover.stdout!.once("data", () => resolvePromise());
    });
    const index = indexOf(root);
    index.indexWorkspace();
    await new Promise<void>((resolvePromise, reject) => {
      if (remover.exitCode !== null) {
        resolvePromise();
        return;
      }
      remover.once("error", reject);
      remover.once("exit", (code) => code === 0 ? resolvePromise() : reject(new Error(`remover exited with ${code}`)));
    });
    return index;
  } finally {
    if (remover.exitCode === null) {
      remover.kill();
    }
  }
}

describe("a folder removed while the workspace is indexed (P1.8)", () => {
  it("gives its importer the compiler's error once the index has dropped the folder's files", async () => {
    const withoutLib = workspace(false);
    const compiler = await compilerVerdict({ entry: join(withoutLib, "app.vl"), projectRoot: withoutLib });
    expect(compiler).toMatchObject({ ok: false, message: "undefined module or folder 'lib'" });
    // Message and line, like the conformance corpus: the column of a folder import differs (reported apart).
    const expected = { message: compiler.message, line: compiler.line };

    const timed = workspace(true);
    const started = performance.now();
    indexOf(timed).indexWorkspace();
    const passTime = performance.now() - started;

    // Removals spread over the pass: the late ones land after `app.vl` was analyzed.
    const outcomes: { delay: number; errors: { message: string; line: number }[] }[] = [];
    for (let step = 1; step <= 12; step++) {
      const root = workspace(true);
      const delay = Math.round(passTime * step / 12);
      const index = await indexWhileRemovingLib(root, delay);
      if (index.get(pathToFileURL(join(root, "lib", "dep.vl")).toString()) !== undefined) {
        continue;
      }
      outcomes.push({
        delay,
        errors: index.diagnostics(pathToFileURL(join(root, "app.vl")).toString())
          .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)
          .map((diagnostic) => ({ message: diagnostic.message, line: diagnostic.range.start.line })),
      });
    }

    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.filter((outcome) => !outcome.errors.some((error) => error.message === expected.message && error.line === expected.line)))
      .toEqual([]);
  }, 120_000);
});
