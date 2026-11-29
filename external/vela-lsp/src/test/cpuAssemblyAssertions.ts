import { expect } from "vitest";

export function expectCurrentCpuAssembly(value: unknown): void {
  expect(typeof value).toBe("string");
  const assembly = value as string;
  const declarations = [...assembly.matchAll(/^[\t ]*([A-Za-z_][A-Za-z0-9_]*)[\t ]*[:=]/gmu)]
    .map((match) => match[1]!);
  expect(declarations.filter((name) => name.toLowerCase() === "main")).toEqual(["main"]);
  expect(assembly.split(/\r?\n/u).filter((line) => line === "main:")).toHaveLength(1);
  expect(declarations.filter((name) => name.startsWith("__"))).toEqual([]);
}
