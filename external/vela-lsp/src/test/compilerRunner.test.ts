import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCompiler } from "../compilerRunner.js";
import { expectCurrentCpuAssembly } from "./cpuAssemblyAssertions.js";

describe("compiler runner", () => {
  it("compiles supplied in-memory source instead of stale disk contents", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-compile-"));
    const sourcePath = join(tempRoot, "main.vl");
    const staleOutput = join(tempRoot, "stale.de1");
    const memoryOutput = join(tempRoot, "memory.de1");

    try {
      writeFileSync(sourcePath, "module app { U0 main() { ret } }");
      const disk = await runCompiler(sourcePath, staleOutput, tempRoot, resolve("..", ".."));
      expect(disk.ok).toBe(false);

      const memory = await runCompiler(sourcePath, memoryOutput, tempRoot, resolve("..", ".."), "module app { U0 main() { ret; } }");
      expect(memory.ok).toBe(true);
      expect(existsSync(memoryOutput)).toBe(true);
      expectCurrentCpuAssembly(readFileSync(memoryOutput, "utf8"));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("passes in-memory source and diagnostics through as UTF-8", async () => {
    // U+0100 is one character, out of U8's range: a locale-encoded stdin would split it in two.
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-compile-utf8-"));
    try {
      const result = await runCompiler(join(tempRoot, "wide.vl"), join(tempRoot, "wide.de1"), tempRoot, resolve("..", ".."), "module app { I16 main() { I16 c = 'Ā'; ret c; } }");
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain("error: char literal U+0100 is outside the U8 range");
      expect(result.stderr).toContain("I16 c = 'Ā';");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports the compiler's warnings like the command line, on success and before an error", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-lsp-compile-warnings-"));
    const entry = join(tempRoot, "app.vl");
    const unused = "module app {\n    import stdlib::types::int::{Int};\n    I16 main() {\n        ret 0;\n    }\n}\n";
    try {
      const accepted = await runCompiler(entry, join(tempRoot, "app.de1"), tempRoot, resolve("..", ".."), unused);
      expect(accepted.ok).toBe(true);
      expect(accepted.stdout.replaceAll("\r\n", "\n")).toContain(`warning: unused import 'Int'\n --> ${entry}:2:33`);

      const rejected = await runCompiler(entry, join(tempRoot, "app.de1"), tempRoot, resolve("..", ".."), unused.replace("ret 0;", "ret 0;\n        I16 x = y;"));
      expect(rejected.ok).toBe(false);
      expect(rejected.stderr).toContain("error: undefined identifier 'y'");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
