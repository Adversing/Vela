import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd());

describe("packaged LSP layout", () => {
  it("ships the repository license with the extension package", () => {
    expect(readFileSync(join(root, "LICENSE"), "utf8")).toContain("MIT License");
  });

  it("ships the declared 256x256 PNG Marketplace icon", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const icon = readFileSync(join(root, manifest.icon));

    expect(manifest.icon).toBe("images/icon.png");
    expect(icon.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(icon.readUInt32BE(16)).toBe(256);
    expect(icon.readUInt32BE(20)).toBe(256);
  });

  it("ships transparent 32x32 PNG file icons for light and dark themes", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const vela = manifest.contributes.languages.find((language: { id: string }) => language.id === "vela");

    expect(vela.icon).toEqual({
      light: "./images/vela-file-light.png",
      dark: "./images/vela-file-dark.png",
    });

    for (const relativePath of Object.values(vela.icon) as string[]) {
      const icon = readFileSync(join(root, relativePath));
      expect(icon.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(icon.readUInt32BE(16)).toBe(32);
      expect(icon.readUInt32BE(20)).toBe(32);
      expect(icon[25]).toBe(6);
    }
  });

  it("keeps the packaged extension entry point free of stale source map references", () => {
    const extensionEntry = join(root, "dist", "src", "extension.js");
    expect(readFileSync(extensionEntry, "utf8")).not.toContain("sourceMappingURL=");
  });

  it("keeps the extension build output limited to runtime JavaScript", () => {
    const files = collectFiles(join(root, "dist")).map((file) => file.replaceAll("\\", "/"));
    expect(files.sort()).toEqual([
      join(root, "dist", "src", "cancellation.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "client-lifecycle.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "command-recovery.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "command-result.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "extension.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "probe-cache.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "runtime.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "tasks.js").replaceAll("\\", "/"),
      join(root, "dist", "src", "workspace-trust.js").replaceAll("\\", "/"),
    ].sort());
    expect(files.some((file) => file.endsWith(".js.map"))).toBe(false);
    expect(files.some((file) => file.includes("/dist/test/"))).toBe(false);
  });

  it("places the official server where the extension launches it", () => {
    const server = join(root, "ext", "vela-lsp", "dist", "server.js");
    expect(existsSync(server)).toBe(true);
  });

  it("makes the server resolve compilerRoot and repoRoot to the extension root", () => {
    const server = join(root, "ext", "vela-lsp", "dist", "server.js");
    const serverExtensionRoot = resolve(dirname(server), "..");
    expect(resolve(serverExtensionRoot, "..", "..")).toBe(root);
  });

  it("packages LSP module metadata so Node treats the ESM server as a module", () => {
    const metadata = JSON.parse(readFileSync(join(root, "ext", "vela-lsp", "package.json"), "utf8"));
    expect(metadata).toMatchObject({
      name: "vela-lsp",
      type: "module",
      bin: {
        "vela-lsp": "./dist/server.js",
      },
      dependencies: {
        mathjax: "4.1.3",
        "vscode-languageserver": "^10.1.0",
        "vscode-languageserver-textdocument": "^1.0.13",
      },
    });
  });

  it("ships the MathJax runtime and SVG font used by LSP documentation", () => {
    expect(existsSync(join(root, "node_modules", "mathjax", "node-main.mjs"))).toBe(true);
    expect(existsSync(join(root, "node_modules", "mathjax", "input", "tex.js"))).toBe(true);
    expect(existsSync(join(root, "node_modules", "mathjax", "output", "svg.js"))).toBe(true);
    expect(existsSync(join(root, "node_modules", "@mathjax", "mathjax-newcm-font", "svg.js"))).toBe(true);
    expect(readFileSync(join(root, "ext", "vela-lsp", "dist", "lsp", "documentation.js"), "utf8")).toContain('"mathjax"');
  });

  it("loads MathJax from the packaged LSP layout and renders a formula", async () => {
    const rendererPath = pathToFileURL(join(root, "ext", "vela-lsp", "dist", "lsp", "documentation.js")).href;
    const renderer = await import(rendererPath) as {
      documentationMarkdown(source: string): { kind: string; value: string };
    };
    const documentation = renderer.documentationMarkdown("Packaged $x^2$ formula.");

    expect(documentation.kind).toBe("markdown");
    expect(documentation.value).toContain("data:image/svg+xml;base64,");
    expect(documentation.value).not.toContain("$x^2$");
  });

  it("ships compiler and VelaDoc source assets without the obsolete Markdown fallback", () => {
    expect(existsSync(join(root, "src", "extension.ts"))).toBe(true);
    expect(existsSync(join(root, "src", "lexer", "lexer.py"))).toBe(true);
    expect(existsSync(join(root, "src", "main.py"))).toBe(true);
    expect(existsSync(join(root, "stdlib", "types", "int.vl"))).toBe(true);
    expect(readFileSync(join(root, "stdlib", "types", "int.vl"), "utf8")).toContain("/*@docs");
    expect(existsSync(join(root, "docs", "stdlib.md"))).toBe(false);
    expect(readFileSync(join(root, ".vscodeignore"), "utf8")).toContain("docs/stdlib.md");
    expect(existsSync(join(root, "src", "codegen", "cpu_compat.py"))).toBe(false);
  });

  it("ships compiler and stdlib bytes from the current repository sources with no stale modules", () => {
    const velaRoot = resolve(root, "..", "..", "..");
    for (const [directory, suffix] of [["src", ".py"], ["stdlib", ".vl"]]) {
      const sourceRoot = join(velaRoot, directory);
      const packagedRoot = join(root, directory);
      const sourceFiles = collectFiles(sourceRoot).filter((path) => path.endsWith(suffix));
      const packagedFiles = collectFiles(packagedRoot).filter((path) => path.endsWith(suffix));
      expect(packagedFiles.map((path) => relative(packagedRoot, path)).sort())
        .toEqual(sourceFiles.map((path) => relative(sourceRoot, path)).sort());
      for (const path of sourceFiles) {
        expect(readFileSync(join(packagedRoot, relative(sourceRoot, path))), path).toEqual(readFileSync(path));
      }
    }
  });

  it("cleans stale packaged compiler files without deleting the client TypeScript source", () => {
    const script = readFileSync(join(root, "scripts", "prepare-lsp.mjs"), "utf8");
    expect(script).toContain("cleanPackagedCompilerSource(target)");
    expect(script).toContain("cleanPackagedCompilerSource(entryPath)");
    expect(script).toContain('!entry.name.endsWith(".ts")');
    expect(script).toContain("rmSync(entryPath, { recursive: true, force: true })");
  });

  it("serializes LSP preparation so concurrent package/test builds cannot corrupt runtime assets", () => {
    const script = readFileSync(join(root, "scripts", "prepare-lsp.mjs"), "utf8");
    expect(script).toContain("const prepareLockDir");
    expect(script).toContain("withPrepareLock(() =>");
    expect(script).toContain("mkdirSync(prepareLockDir)");
    expect(script).toContain("Timed out waiting for Vela extension prepare lock");
    expect(readFileSync(join(root, ".vscodeignore"), "utf8")).toContain(".prepare-lsp.lock/**");
  });

  it("builds vela-lsp from the extension lock without installing into or cleaning the sibling project", () => {
    const script = readFileSync(join(root, "scripts", "prepare-lsp.mjs"), "utf8");
    expect(script).toContain("buildLspInExtensionStagingDirectory");
    expect(script).toContain('join(prepareLockDir, "vela-lsp")');
    expect(script).toContain('join(extensionRoot, "node_modules", "typescript", "bin", "tsc")');
    expect(script).toContain("shell: false");
    expect(script).not.toContain('"install"');
    expect(script).not.toContain("--package-lock=false");
    expect(script).not.toContain("cleanLspDist");
  });

  it("does not package stale vela-lsp test build outputs as runtime files", () => {
    expect(existsSync(join(root, "ext", "vela-lsp", "dist", "test"))).toBe(false);
  });

  it("keeps packaged LSP dist limited to runtime JavaScript files", () => {
    const files = collectFiles(join(root, "ext", "vela-lsp", "dist")).map((file) => file.replaceAll("\\", "/"));
    expect(files.some((file) => file.endsWith(".js.map"))).toBe(false);
    expect(files.some((file) => file.endsWith(".d.ts"))).toBe(false);
    for (const file of files.filter((item) => item.endsWith(".js"))) {
      expect(readFileSync(file, "utf8")).not.toContain("sourceMappingURL=");
    }
  });

  it("excludes development-only node_modules files from the VSIX", () => {
    const ignore = readFileSync(join(root, ".vscodeignore"), "utf8");
    expect(ignore).toContain("node_modules/**/*.d.ts");
    expect(ignore).toContain("node_modules/**/README*");
    expect(ignore).toContain("node_modules/**/eslint.config.js");
    expect(ignore).toContain("node_modules/**/bin/**");
  });
});

function collectFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? collectFiles(path) : [path];
  });
}
