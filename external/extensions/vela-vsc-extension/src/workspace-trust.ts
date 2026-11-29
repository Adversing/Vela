export interface WorkspaceExecutionDecision {
  readonly allowed: boolean;
  readonly message?: string;
}

export function workspaceExecutionDecision(isTrusted: boolean): WorkspaceExecutionDecision {
  return isTrusted
    ? { allowed: true }
    : {
        allowed: false,
        message: "Vela compile and run operations are disabled until this workspace is trusted.",
      };
}
