import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd());
const configuration = JSON.parse(readFileSync(join(root, "language-configuration.json"), "utf8"));
const assemblyConfiguration = JSON.parse(readFileSync(join(root, "vela-asm-language-configuration.json"), "utf8"));

describe("Vela language configuration", () => {
  it("configures only the Vela line and block comment delimiters", () => {
    expect(configuration.comments).toEqual({
      lineComment: "//",
      blockComment: ["/*", "*/"],
    });
    expect(JSON.stringify(configuration.comments)).not.toContain("#");
  });

  it("configures Vela bracket pairs", () => {
    expect(configuration.brackets).toEqual([
      ["{", "}"],
      ["(", ")"],
      ["[", "]"],
    ]);
    expect(configuration.brackets.flat()).not.toEqual(expect.arrayContaining(["<", ">"]));
  });

  it("keeps auto-closing and surrounding pairs aligned with Vela delimiters", () => {
    expect(configuration.autoClosingPairs).toEqual(expect.arrayContaining([
      { open: "{", close: "}" },
      { open: "(", close: ")" },
      { open: "[", close: "]" },
      { open: "\"", close: "\"", notIn: ["string", "comment"] },
      { open: "'", close: "'", notIn: ["string", "comment"] },
    ]));
    expect(configuration.autoClosingPairs).not.toContainEqual({ open: "<", close: ">" });
    expect(configuration.surroundingPairs).toEqual([
      ["{", "}"],
      ["(", ")"],
      ["[", "]"],
      ["\"", "\""],
      ["'", "'"],
    ]);
    expect(configuration.surroundingPairs.flat()).not.toEqual(expect.arrayContaining(["<", ">"]));
  });

  it("uses indentation and word rules compatible with Vela identifiers", () => {
    expect(configuration.indentationRules.increaseIndentPattern).toBe("^.*\\{[^}\"']*$");
    expect(configuration.indentationRules.decreaseIndentPattern).toBe("^\\s*\\}");
    const word = new RegExp(`^(?:${configuration.wordPattern})$`, "u");
    expect(word.test("valid_name123")).toBe(true);
    expect(word.test("stdlib::types")).toBe(false);
  });
});

describe("Vela assembly language configuration", () => {
  it("uses the Vela line and block comment delimiters without hash comments", () => {
    expect(assemblyConfiguration.comments).toEqual({
      lineComment: "//",
      blockComment: ["/*", "*/"],
    });
    expect(JSON.stringify(assemblyConfiguration.comments)).not.toContain("#");
    expect(JSON.stringify(assemblyConfiguration.comments)).not.toContain(";");
  });

  it("configures assembly delimiters without Vela generic angle brackets", () => {
    expect(assemblyConfiguration.brackets).toEqual([
      ["[", "]"],
      ["{", "}"],
      ["(", ")"],
    ]);
    expect(assemblyConfiguration.autoClosingPairs).toEqual(expect.arrayContaining([
      { open: "[", close: "]" },
      { open: "{", close: "}" },
      { open: "(", close: ")" },
      { open: "\"", close: "\"", notIn: ["string", "comment"] },
      { open: "'", close: "'", notIn: ["string", "comment"] },
    ]));
  });
});
