import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd());
const snippets = JSON.parse(readFileSync(join(root, "snippets", "vela.code-snippets"), "utf8"));

describe("Vela snippets", () => {
  it("expands every snippet to Vela syntax accepted by the packaged parser", async () => {
    const { Lexer } = await import(pathToFileURL(join(root, "ext", "vela-lsp", "dist", "vela", "lexer.js")).toString());
    const { parseVela } = await import(pathToFileURL(join(root, "ext", "vela-lsp", "dist", "vela", "parser.js")).toString());

    for (const [name, snippet] of Object.entries(snippets)) {
      const source = snippetContext(name, expandSnippetBody((snippet as { body: string | string[] }).body));
      const uri = `file:///snippet-${name.replaceAll(/[^A-Za-z0-9_]/gu, "-")}.vl`;
      const lexed = new Lexer(source, uri).tokenize();
      const parsed = parseVela(source, uri, lexed.tokens, lexed.diagnostics);
      expect(parsed.diagnostics, `${name} should parse after snippet placeholder expansion`).toEqual([]);
    }
  });
});

function expandSnippetBody(body: string | string[]): string {
  const text = Array.isArray(body) ? body.join("\n") : body;
  return text
    .replace(/\$\{\d+:([^}]*)\}/gu, "$1")
    .replace(/\$\{\d+\}/gu, "")
    .replace(/\$\d+/gu, "");
}

function snippetContext(name: string, body: string): string {
  if (["module"].includes(name)) {
    return body;
  }
  if (["main", "import", "import stdlib", "alias", "function", "class", "class extends", "type with skeleton"].includes(name)) {
    return `module app {\n${indent(body)}\n}`;
  }
  if (["OnAlloc", "OnFree", "field get set"].includes(name)) {
    return `module app {\n    class Box {\n${indent(body, 8)}\n    }\n}`;
  }
  if (name === "skeleton") {
    return `module app {\n    type Shape {\n${indent(body, 8)}\n    }\n}`;
  }
  if (["Init", "Malloc", "SizeOf", "Cast"].includes(name)) {
    return `module app {\n    I16 main() {\n        ${body};\n        ret 0;\n    }\n}`;
  }
  return `module app {\n    I16 main() {\n        I16 value = 0;\n        I16 input = 0;\n        I16 output = 0;\n${indent(body, 8)}\n        ret value;\n    }\n}`;
}

function indent(text: string, spaces = 4): string {
  const prefix = " ".repeat(spaces);
  return text.split("\n").map((line) => `${prefix}${line}`).join("\n");
}
