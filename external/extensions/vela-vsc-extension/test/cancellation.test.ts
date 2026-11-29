import { describe, expect, it, vi } from "vitest";
import {
  CancellationSourceLike,
  CancellationTokenLike,
  forwardCancellation,
  isCancellationFailure,
  withForwardedCancellation,
} from "../src/cancellation";

class FakeToken implements CancellationTokenLike {
  isCancellationRequested = false;
  readonly listeners = new Set<() => void>();
  readonly disposedListeners: Array<ReturnType<typeof vi.fn>> = [];

  readonly onCancellationRequested = (listener: () => void): { dispose(): void } => {
    const dispose = vi.fn(() => this.listeners.delete(listener));
    this.listeners.add(listener);
    this.disposedListeners.push(dispose);
    return { dispose };
  };

  cancel(): void {
    if (this.isCancellationRequested) {
      return;
    }
    this.isCancellationRequested = true;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

class FakeSource implements CancellationSourceLike<FakeToken> {
  readonly token = new FakeToken();
  readonly cancel = vi.fn(() => this.token.cancel());
  readonly dispose = vi.fn();
}

describe("cancellation", () => {
  it("forwards progress or task cancellation to the request token exactly once", () => {
    const progress = new FakeToken();
    const task = new FakeToken();
    const request = new FakeSource();
    const link = forwardCancellation([progress, task], request);

    task.cancel();
    progress.cancel();
    expect(request.cancel).toHaveBeenCalledTimes(1);
    expect(request.token.isCancellationRequested).toBe(true);

    link.dispose();
    link.dispose();
    expect(progress.disposedListeners[0]).toHaveBeenCalledTimes(1);
    expect(task.disposedListeners[0]).toHaveBeenCalledTimes(1);
    expect(progress.listeners).toHaveLength(0);
    expect(task.listeners).toHaveLength(0);
  });

  it("propagates cancellation that happened before sendRequest registered listeners", () => {
    const task = new FakeToken();
    task.cancel();
    const request = new FakeSource();

    const link = forwardCancellation([task], request);
    expect(request.cancel).toHaveBeenCalledTimes(1);
    expect(request.token.isCancellationRequested).toBe(true);
    expect(task.listeners).toHaveLength(0);
    link.dispose();
  });

  it("passes the linked token to sendRequest and releases token listeners after cancellation", async () => {
    const progress = new FakeToken();
    const task = new FakeToken();
    const request = new FakeSource();
    const sendRequest = vi.fn(async (token: FakeToken) => {
      await new Promise<void>((resolvePromise) => token.onCancellationRequested(resolvePromise));
      return { cancelled: true };
    });

    const pending = withForwardedCancellation(
      [progress, task],
      request,
      (token) => sendRequest(token),
    );
    task.cancel();

    await expect(pending).resolves.toEqual({ cancelled: true });
    expect(sendRequest).toHaveBeenCalledWith(request.token);
    expect(request.cancel).toHaveBeenCalledTimes(1);
    expect(request.dispose).toHaveBeenCalledTimes(1);
    expect(progress.disposedListeners[0]).toHaveBeenCalledTimes(1);
    expect(task.disposedListeners[0]).toHaveBeenCalledTimes(1);
  });

  it("classifies voluntary LSP cancellation without swallowing unrelated failures", () => {
    const cancelledToken = new FakeToken();
    cancelledToken.cancel();

    expect(isCancellationFailure(new Error("transport closed"), cancelledToken)).toBe(true);
    expect(isCancellationFailure({ code: -32800 })).toBe(true);
    expect(isCancellationFailure({ code: -32802 })).toBe(true);
    expect(isCancellationFailure({ name: "CancellationError" })).toBe(true);
    expect(isCancellationFailure(new Error("compiler failed"))).toBe(false);
  });
});
