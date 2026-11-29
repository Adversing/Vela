export const LOCAL_RECOVERY_COMMAND = "vela.restartServer";

export interface DisposableLike {
  dispose(): void;
}

export interface CommandRegistrar {
  registerCommand(command: string, callback: (...args: unknown[]) => unknown): DisposableLike;
}

export interface ExecuteCommandRegistrationData {
  readonly id: string;
  readonly registerOptions: {
    commands: string[];
    readonly [key: string]: unknown;
  };
}

export interface ExecuteCommandFeatureLike {
  register(data: ExecuteCommandRegistrationData): void;
}

export function registerRecoveryCommand(
  registrar: CommandRegistrar,
  restart: () => unknown,
): DisposableLike {
  return registrar.registerCommand(LOCAL_RECOVERY_COMMAND, restart);
}

/** Keeps the locally owned restart command out of all static/dynamic LSP registrations. */
export function suppressDynamicRecoveryCommand(feature: ExecuteCommandFeatureLike): void {
  const originalRegister = feature.register.bind(feature);
  feature.register = (data) => {
    const commands = data.registerOptions.commands;
    if (!commands.includes(LOCAL_RECOVERY_COMMAND)) {
      originalRegister(data);
      return;
    }
    const filtered = commands.filter((command) => command !== LOCAL_RECOVERY_COMMAND);
    if (filtered.length === 0) {
      return;
    }
    originalRegister({
      ...data,
      registerOptions: { ...data.registerOptions, commands: filtered },
    });
  };
}
