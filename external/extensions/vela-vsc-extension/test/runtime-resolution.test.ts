import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd());
const extensionEntry = join(root, "dist", "src", "extension.js");
const serverEntry = join(root, "ext", "vela-lsp", "dist", "server.js");
const vsixIgnorePatterns = readFileSync(join(root, ".vscodeignore"), "utf8")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("!"));

describe("runtime module resolution", () => {
  it("resolves client and server dependencies from their packaged entrypoints", () => {
    const cases = [
      {
        from: extensionEntry,
        specifier: "vscode-languageclient/node",
        expectedSuffix: "node_modules/vscode-languageclient/lib/node/main.js",
      },
      {
        from: extensionEntry,
        specifier: "semver/functions/parse",
        expectedSuffix: "node_modules/semver/functions/parse.js",
      },
      {
        from: extensionEntry,
        specifier: "minimatch",
        expectedSuffix: "node_modules/minimatch/dist/commonjs/index.js",
      },
      {
        from: serverEntry,
        specifier: "vscode-languageserver/node",
        expectedSuffix: "node_modules/vscode-languageserver/lib/node/main.js",
      },
      {
        from: serverEntry,
        specifier: "vscode-languageserver-protocol/node",
        expectedSuffix: "node_modules/vscode-languageserver-protocol/lib/node/main.js",
      },
      {
        from: serverEntry,
        specifier: "vscode-jsonrpc/node",
        expectedSuffix: "node_modules/vscode-jsonrpc/lib/node/main.js",
      },
      {
        from: serverEntry,
        specifier: "vscode-languageserver-textdocument",
        expectedSuffix: "node_modules/vscode-languageserver-textdocument/lib/umd/main.js",
      },
    ];

    for (const item of cases) {
      const resolved = createRequire(item.from).resolve(item.specifier);
      const relativePath = normalizedRelativePath(resolved);
      expect(relativePath).toBe(item.expectedSuffix);
      expectPackagedRuntimeFile(resolved);
      expect(relativePath).not.toContain("/lib/browser/");
    }
  });

  it("keeps package metadata and ESM textdocument entrypoint packagable", () => {
    const packageJsonFiles = [
      join(root, "node_modules", "vscode-languageclient", "package.json"),
      join(root, "node_modules", "vscode-languageserver", "package.json"),
      join(root, "node_modules", "vscode-languageserver-protocol", "package.json"),
      join(root, "node_modules", "vscode-jsonrpc", "package.json"),
      join(root, "node_modules", "vscode-languageserver-textdocument", "package.json"),
      join(root, "node_modules", "minimatch", "package.json"),
      join(root, "node_modules", "semver", "package.json"),
    ];

    for (const file of packageJsonFiles) {
      expectPackagedRuntimeFile(file);
    }

    const textDocumentRoot = join(root, "node_modules", "vscode-languageserver-textdocument");
    const metadata = JSON.parse(readFileSync(join(textDocumentRoot, "package.json"), "utf8"));
    expect(metadata.exports["."].import).toBe("./lib/esm/main.js");

    const esmEntry = join(textDocumentRoot, metadata.exports["."].import);
    expectPackagedRuntimeFile(esmEntry);
    expectPackagedRuntimeFile(join(dirname(esmEntry), "package.json"));
  });

  it("matches the VSIX ignore patterns used by runtime packaging checks", () => {
    expect(isIgnoredByVsix("node_modules/example/lib/main.d.ts")).toBe(true);
    expect(isIgnoredByVsix("node_modules/example/README.md")).toBe(true);
    expect(isIgnoredByVsix("node_modules/example/lib/main.js")).toBe(false);
    expect(isIgnoredByVsix("node_modules/example/package.json")).toBe(false);
  });
});

function expectPackagedRuntimeFile(file: string): void {
  const relativePath = normalizedRelativePath(file);
  expect(relativePath.startsWith("..")).toBe(false);
  expect(existsSync(file), `${relativePath} should exist`).toBe(true);
  expect(isIgnoredByVsix(relativePath), `${relativePath} should not be ignored by .vscodeignore`).toBe(false);
  expect(relativePath).not.toContain("/typings/");
  expect(relativePath).not.toMatch(/\.d\.ts$/);
  expect(relativePath).not.toMatch(/\.map$/);
}

function normalizedRelativePath(file: string): string {
  return relative(root, file).replaceAll("\\", "/");
}

function isIgnoredByVsix(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  return vsixIgnorePatterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = normalized.split("/");
  let source = "^";

  segments.forEach((segment, index) => {
    if (segment === "**") {
      source += index === segments.length - 1 ? ".*" : "(?:[^/]+/)*";
      return;
    }

    source += globSegmentToRegExpSource(segment);
    if (index < segments.length - 1) {
      source += "/";
    }
  });

  return new RegExp(`${source}$`);
}

function globSegmentToRegExpSource(segment: string): string {
  let source = "";

  for (const char of segment) {
    if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(char);
    }
  }

  return source;
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$+?.()|[\]{}]/g, "\\$&");
}
