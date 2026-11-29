import { describe, expect, it } from "vitest";
import { expectCurrentCpuAssembly } from "./cpuAssemblyAssertions.js";

describe("current CPU assembly assertions", () => {
  it("accepts reserved-looking text in literals and comments", () => {
    expectCurrentCpuAssembly('space:\r\n_vela_d0 = "__entry_main: __data = main:"\r\n# __comment:\r\nmain:\r\nTEXT "__literal:"\r\n');
  });

  it.each([
    "_vela_f0:\nMOV R0, V0\n",
    "main:\nmain:\n",
    "main:\nMAIN:\n",
    "MAIN:\n",
    "main:\n__entry_main:\n",
    "space:\n__heap: 2\nmain:\n",
    "space:\n__data = 00000000\nmain:\n",
  ])("rejects missing/duplicate boot entries and reserved declarations: %s", (assembly) => {
    expect(() => expectCurrentCpuAssembly(assembly)).toThrow();
  });
});
