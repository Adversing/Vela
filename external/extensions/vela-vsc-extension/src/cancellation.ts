export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  readonly onCancellationRequested: (listener: () => void) => DisposableLike;
}

export interface CancellationSourceLike<TToken extends CancellationTokenLike = CancellationTokenLike> {
  readonly token: TToken;
  cancel(): void;
  dispose(): void;
}

export interface DisposableLike {
  dispose(): void;
}

/** Forwards cancellation from any input token and owns the forwarding listeners. */
export function forwardCancellation(
  tokens: readonly CancellationTokenLike[],
  destination: CancellationSourceLike,
): DisposableLike {
  const listeners: DisposableLike[] = [];
  let disposed = false;
  let cancelled = false;
  const cancel = (): void => {
    if (!cancelled) {
      cancelled = true;
      destination.cancel();
    }
  };

  for (const token of tokens) {
    if (token.isCancellationRequested) {
      cancel();
    } else {
      listeners.push(token.onCancellationRequested(cancel));
    }
  }

  return {
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const listener of listeners.splice(0).reverse()) {
        listener.dispose();
      }
    },
  };
}

export async function withForwardedCancellation<T, TToken extends CancellationTokenLike>(
  tokens: readonly CancellationTokenLike[],
  destination: CancellationSourceLike<TToken>,
  operation: (token: TToken) => Promise<T>,
): Promise<T> {
  const forwarding = forwardCancellation(tokens, destination);
  try {
    return await operation(destination.token);
  } finally {
    forwarding.dispose();
    destination.dispose();
  }
}

export function isCancellationFailure(error: unknown, token?: Pick<CancellationTokenLike, "isCancellationRequested">): boolean {
  if (token?.isCancellationRequested) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { code?: unknown; name?: unknown };
  return candidate.name === "CancellationError"
    || candidate.code === -32800
    || candidate.code === -32802;
}
