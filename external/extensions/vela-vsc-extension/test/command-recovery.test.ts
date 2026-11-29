import { describe, expect, it, vi } from "vitest";
import {
  LOCAL_RECOVERY_COMMAND,
  registerRecoveryCommand,
  suppressDynamicRecoveryCommand,
} from "../src/command-recovery";

describe("client lifecycle command recovery", () => {
  it("keeps restart available after StartFailed without duplicate dynamic registration", async () => {
    const callbacks = new Map<string, (...args: unknown[]) => unknown>();
    const registrar = {
      registerCommand: vi.fn((command: string, callback: (...args: unknown[]) => unknown) => {
        if (callbacks.has(command)) {
          throw new Error(`duplicate command: ${command}`);
        }
        callbacks.set(command, callback);
        return { dispose: () => { callbacks.delete(command); } };
      }),
    };
    let state = "startFailed";
    const restart = vi.fn(async () => { state = "running"; });
    const localRegistration = registerRecoveryCommand(registrar, restart);

    const dynamicRegistrations: string[][] = [];
    const feature = {
      register: (data: { id: string; registerOptions: { commands: string[] } }) => {
        const commands = [...data.registerOptions.commands];
        for (const command of commands) {
          if (callbacks.has(command)) {
            throw new Error(`duplicate command: ${command}`);
          }
          callbacks.set(command, vi.fn());
        }
        dynamicRegistrations.push(commands);
      },
    };
    suppressDynamicRecoveryCommand(feature);
    feature.register({
      id: "server-commands",
      registerOptions: {
        commands: ["vela.compileCurrentFile", LOCAL_RECOVERY_COMMAND, "vela.runCurrentProgram"],
      },
    });

    expect(dynamicRegistrations).toEqual([["vela.compileCurrentFile", "vela.runCurrentProgram"]]);
    expect(callbacks.has(LOCAL_RECOVERY_COMMAND)).toBe(true);
    await callbacks.get(LOCAL_RECOVERY_COMMAND)?.();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(state).toBe("running");

    localRegistration.dispose();
    expect(callbacks.has(LOCAL_RECOVERY_COMMAND)).toBe(false);
  });

  it("drops an empty dynamic registration for the locally owned command", () => {
    const register = vi.fn();
    const feature = { register };
    suppressDynamicRecoveryCommand(feature);
    feature.register({ id: "restart-only", registerOptions: { commands: [LOCAL_RECOVERY_COMMAND] } });
    expect(register).not.toHaveBeenCalled();
  });
});
