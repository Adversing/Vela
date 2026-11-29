import { describe, expect, it } from "vitest";
import { commandErrorMessage } from "../src/command-result";

describe("command result messages", () => {
  it("shows the CPU script's Error line from stderr for a failed Run", () => {
    expect(commandErrorMessage("vela.runCurrentProgram", {
      ok: false,
      stdout: "--- Running C:\work\main.de1 ---\r\n",
      stderr: "Error: program does not fit in instruction memory\r\n",
      error: "CPU simulator exited with code 1",
    })).toBe("CPU simulator exited with code 1: Error: program does not fit in instruction memory");
  });

  it("keeps the last Python exception line and ignores traceback frames", () => {
    expect(commandErrorMessage("vela.runCurrentProgram", {
      stderr: "Traceback (most recent call last):\n  File \"<string>\", line 7, in <module>\nModuleNotFoundError: No module named 'src'\n\n",
      error: "CPU simulator exited with code 1",
    })).toBe("CPU simulator exited with code 1: ModuleNotFoundError: No module named 'src'");
  });

  it("does not repeat a detail already in the error or decorate other commands", () => {
    expect(commandErrorMessage("vela.runCurrentProgram", { stderr: "CPU simulator timed out after 60000ms", error: "CPU simulator timed out after 60000ms" }))
      .toBe("CPU simulator timed out after 60000ms");
    expect(commandErrorMessage("vela.compileCurrentFile", { stderr: "Error: bad", error: "compiler exited with code 1" })).toBe("compiler exited with code 1");
    expect(commandErrorMessage("vela.runCurrentProgram", { ok: true, stderr: "" })).toBeUndefined();
  });
});
