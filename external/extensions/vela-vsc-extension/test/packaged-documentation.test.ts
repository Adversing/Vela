import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd());
type Position = { line: number; character: number };
type Markdown = { kind: string; value: string };
type Symbol = { name: string; kind: string; documentation?: string; defaultLibrary?: boolean };
interface PackagedIndex {
  configure(roots: string[], settings: { stdlibPath: string; requireMainDiagnostic: string }): void;
  indexWorkspace(): { errors: unknown[] };
  allSymbols(): Symbol[];
  updateOpenDocument(uri: string, source: string): { analysis: { diagnostics: Array<{ severity: number }> } };
}

describe("packaged source-only documentation", () => {
  it.each(["missing", "contradictory"])("uses VelaDoc with %s external Markdown and preserves source Markdown rendering", async (externalDocs) => {
    const moduleUrl = (path: string) => pathToFileURL(join(root, "ext", "vela-lsp", "dist", path)).href;
    const { WorkspaceIndex } = await import(moduleUrl("workspace/workspaceIndex.js")) as {
      WorkspaceIndex: new (serverRoot: string) => PackagedIndex;
    };
    const { hover, completions, signatureHelp } = await import(moduleUrl("lsp/features.js")) as {
      hover(index: PackagedIndex, uri: string, position: Position): { contents: Markdown } | undefined;
      completions(index: PackagedIndex, uri: string, position: Position): Array<{ label: string; detail?: string; documentation?: Markdown }>;
      signatureHelp(index: PackagedIndex, uri: string, position: Position): { signatures: Array<{ label: string; documentation?: Markdown }> } | undefined;
    };
    const tempRoot = mkdtempSync(join(tmpdir(), "vela-package-docs-"));
    try {
      mkdirSync(join(tempRoot, "external", "vela-lsp"), { recursive: true });
      mkdirSync(join(tempRoot, "stdlib", "core"), { recursive: true });
      // Every module sees the prelude, and every class implicitly extends Storeable: the stdlib must provide both.
      for (const file of ["prelude.vl", "storeable.vl"]) {
        copyFileSync(join(root, "stdlib", "core", file), join(tempRoot, "stdlib", "core", file));
      }
      if (externalDocs === "contradictory") {
        mkdirSync(join(tempRoot, "docs"));
        writeFileSync(join(tempRoot, "docs", "stdlib.md"), [
          "## 1. Documented", "U0 Documented();", "EXTERNAL prose must not win.",
          "## 2. Undocumented", "U0 Undocumented();", "EXTERNAL prose must not fill missing docs.",
          "## 3. Box", "EXTERNAL prose must not fill getter docs.",
        ].join("\n"));
      }
      writeFileSync(join(tempRoot, "stdlib", "math.vl"), [
        "module math {",
        "    /*@docs # Source heading",
        "        **Source only.** Formula $x^2$.",
        "    */",
        "    [[visible]] I16 Documented() { ret 1; }",
        "    [[visible]] I16 Undocumented() { ret 2; }",
        "    [[visible]] class Box {",
        "        /*@docs Source getter documentation. */",
        "        [[get, visible]] I16 value;",
        "        [[get, visible]] I16 raw;",
        "        OnAlloc() { value = 1; raw = 2; }",
        "    }",
        "}",
      ].join("\n"));
      const index = new WorkspaceIndex(join(tempRoot, "external", "vela-lsp"));
      index.configure([tempRoot], { stdlibPath: join(tempRoot, "stdlib"), requireMainDiagnostic: "off" });
      expect(index.indexWorkspace().errors).toEqual([]);
      const symbols = index.allSymbols().filter((symbol) => symbol.defaultLibrary);
      expect(symbols.find((symbol) => symbol.name === "Documented")?.documentation).toContain("**Source only.**");
      expect(symbols.find((symbol) => symbol.name === "Undocumented")?.documentation).toBeUndefined();
      expect(symbols.find((symbol) => symbol.name === "GetValue")?.documentation).toBe("Source getter documentation.");
      expect(symbols.find((symbol) => symbol.name === "GetRaw")?.documentation).toBeUndefined();

      const source = [
        "module app {",
        "    import stdlib::math::{Box, Documented, Undocumented};",
        "    I16 main() {",
        "        Box box = Init<Box>();",
        "        Documented();",
        "        Undocumented();",
        "        box.GetValue();",
        "        box.GetRaw();",
        "        ret 0;",
        "    }",
        "}",
      ].join("\n");
      const uri = pathToFileURL(join(tempRoot, "app.vl")).href;
      const state = index.updateOpenDocument(uri, source);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 1)).toEqual([]);
      for (const [name, receiver, documentation] of [
        ["Documented", "", "**Source only.**"],
        ["Undocumented", "", undefined],
        ["GetValue", "box.", "Source getter documentation."],
        ["GetRaw", "box.", undefined],
      ] as const) {
        const call = `${receiver}${name}(`;
        const position = positionAt(source, call, receiver.length);
        const hovered = hover(index, uri, position);
        const completion = completions(index, uri, position).find((item) => item.label === name);
        const signature = signatureHelp(index, uri, positionAt(source, call, call.length))?.signatures[0];
        expect(hovered?.contents.kind).toBe("markdown");
        expect(hovered?.contents.value).toContain(`I16 ${name}()`);
        expect(completion?.detail).toBe(`I16 ${name}()`);
        expect(signature?.label).toBe(`I16 ${receiver ? "Box." : ""}${name}()`);
        if (documentation) {
          for (const payload of [hovered?.contents, completion?.documentation, signature?.documentation]) {
            expect(payload?.kind).toBe("markdown");
            expect(payload?.value).toContain(documentation);
            expect(payload?.value).not.toContain("EXTERNAL");
            if (name === "Documented") {
              expect(payload?.value).toContain("# Source heading");
              expect(payload?.value).toContain("data:image/svg+xml;base64,");
              expect(payload?.value).not.toContain("$x^2$");
            }
          }
        } else {
          expect(hovered?.contents.value).toBe(`\`\`\`vela\nI16 ${name}()\n\`\`\``);
          expect(completion?.documentation).toBeUndefined();
          expect(signature?.documentation).toBeUndefined();
        }
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

function positionAt(source: string, needle: string, offset: number): Position {
  const start = source.indexOf(needle);
  expect(start, needle).toBeGreaterThanOrEqual(0);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}
