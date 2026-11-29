import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClientLifecycle,
  ClientLifecycleState,
  DisposableLike,
} from "../src/client-lifecycle";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

class FakeClient {
  state: ClientLifecycleState = "stopped";
  readonly listeners = new Set<(state: ClientLifecycleState) => void>();
  readonly start = vi.fn<() => Promise<void>>();
  readonly stop = vi.fn(async () => {
    this.transition("stopped");
  });
  readonly dispose = vi.fn(async () => undefined);

  transition(state: ClientLifecycleState): void {
    this.state = state;
    for (const listener of [...this.listeners]) {
      listener(state);
    }
  }
}

describe("client lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("deduplicates concurrent starts and exposes a client only after Running", async () => {
    const start = deferred<void>();
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(async () => {
        client.transition("starting");
        await start.promise;
        client.transition("running");
      });
      return client;
    });

    const first = harness.lifecycle.ensureRunning();
    const second = harness.lifecycle.ensureRunning();
    expect(harness.clients).toHaveLength(1);
    expect(harness.lifecycle.runningClient).toBeUndefined();

    start.resolve(undefined);
    await expect(Promise.all([first, second])).resolves.toEqual([
      harness.clients[0],
      harness.clients[0],
    ]);
    expect(harness.clients[0].start).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].listeners).toHaveLength(1);
  });

  it("awaits an existing client's crash auto-restart without a duplicate client or listener", async () => {
    const restart = deferred<void>();
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(async () => {
        if (client.state === "starting") {
          await restart.promise;
          client.transition("running");
          return;
        }
        client.transition("running");
      });
      return client;
    });
    const original = await harness.lifecycle.ensureRunning();

    original.transition("stopped");
    original.transition("starting");
    const commandClient = harness.lifecycle.ensureRunning();
    expect(harness.clients).toHaveLength(1);
    expect(original.listeners).toHaveLength(1);

    restart.resolve(undefined);
    await expect(commandClient).resolves.toBe(original);
    expect(original.start).toHaveBeenCalledTimes(2);
  });

  it("restarts a terminally stopped client and replaces a StartFailed client", async () => {
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(async () => client.transition("running"));
      return client;
    });
    const first = await harness.lifecycle.ensureRunning();

    first.transition("stopped");
    await expect(harness.lifecycle.ensureRunning()).resolves.toBe(first);
    expect(first.start).toHaveBeenCalledTimes(2);
    expect(harness.clients).toHaveLength(1);

    first.transition("startFailed");
    const replacement = await harness.lifecycle.ensureRunning();
    expect(replacement).not.toBe(first);
    expect(harness.clients).toHaveLength(2);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(harness.resourceDisposals[0]).toHaveBeenCalledTimes(1);
    expect(first.listeners).toHaveLength(0);
  });

  it("retires every resource exactly once when start fails", async () => {
    const failure = new Error("server rejected initialize");
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(async () => {
        client.transition("startFailed");
        throw failure;
      });
      return client;
    });

    await expect(harness.lifecycle.ensureRunning()).rejects.toBe(failure);
    expect(harness.lifecycle.runningClient).toBeUndefined();
    expect(harness.clients[0].dispose).toHaveBeenCalledTimes(1);
    expect(harness.resourceDisposals[0]).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].listeners).toHaveLength(0);

    await expect(harness.lifecycle.stop()).resolves.toBeUndefined();
    expect(harness.clients[0].dispose).toHaveBeenCalledTimes(1);
    expect(harness.resourceDisposals[0]).toHaveBeenCalledTimes(1);
  });

  it("preserves the start failure even when a StartFailed client rejects dispose", async () => {
    const failure = new Error("initialize failed");
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.dispose.mockRejectedValue(new Error("cannot stop StartFailed client"));
      client.start.mockImplementation(async () => {
        client.transition("startFailed");
        throw failure;
      });
      return client;
    });

    await expect(harness.lifecycle.ensureRunning()).rejects.toBe(failure);
    expect(harness.clients[0].dispose).toHaveBeenCalledTimes(1);
    expect(harness.resourceDisposals[0]).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].listeners).toHaveLength(0);
  });

  it("waits for an in-flight start before stopping and leaves no owned client", async () => {
    const start = deferred<void>();
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(async () => {
        client.transition("starting");
        await start.promise;
        client.transition("running");
      });
      return client;
    });

    const starting = harness.lifecycle.ensureRunning();
    const stopping = harness.lifecycle.stop();
    start.resolve(undefined);
    await expect(starting).rejects.toThrow("superseded");
    await expect(stopping).resolves.toBeUndefined();

    expect(harness.lifecycle.runningClient).toBeUndefined();
    expect(harness.clients[0].stop).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].dispose).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].listeners).toHaveLength(0);
  });

  it("waits for an automatic restart before stop so the restarted process cannot become a zombie", async () => {
    const automaticRestart = deferred<void>();
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(async () => {
        if (client.state === "starting") {
          await automaticRestart.promise;
        }
        client.transition("running");
      });
      return client;
    });
    const client = await harness.lifecycle.ensureRunning();

    client.transition("stopped");
    client.transition("starting");
    const stopping = harness.lifecycle.stop();
    expect(client.stop).not.toHaveBeenCalled();

    automaticRestart.resolve(undefined);
    await expect(stopping).resolves.toBeUndefined();
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.stop).toHaveBeenCalledTimes(1);
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(client.listeners).toHaveLength(0);
  });

  it("times out a never-resolving start and disposes its resources without an unhandled rejection", async () => {
    vi.useFakeTimers();
    const harness = createHarness(() => {
      const client = new FakeClient();
      client.start.mockImplementation(() => {
        client.transition("starting");
        return new Promise<void>(() => undefined);
      });
      return client;
    }, { startTimeoutMs: 20, stopTimeoutMs: 10 });

    const starting = harness.lifecycle.ensureRunning();
    const rejection = expect(starting).rejects.toThrow("start timed out after 20ms");
    await vi.advanceTimersByTimeAsync(40);
    await rejection;

    expect(harness.forceDisposals[0]).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].dispose).toHaveBeenCalledTimes(1);
    expect(harness.resourceDisposals[0]).toHaveBeenCalledTimes(1);
    expect(harness.clients[0].listeners).toHaveLength(0);
  });

  it("lets stop finish while start never resolves and permits a clean replacement", async () => {
    vi.useFakeTimers();
    let creation = 0;
    const harness = createHarness(() => {
      const client = new FakeClient();
      creation += 1;
      client.start.mockImplementation(creation === 1
        ? () => {
            client.transition("starting");
            return new Promise<void>(() => undefined);
          }
        : async () => client.transition("running"));
      return client;
    }, { startTimeoutMs: 100, stopTimeoutMs: 10 });

    const abandonedStart = harness.lifecycle.ensureRunning();
    void abandonedStart.catch(() => undefined);
    const stopping = harness.lifecycle.stop();
    await vi.advanceTimersByTimeAsync(15);
    await expect(stopping).resolves.toBeUndefined();
    expect(harness.forceDisposals[0]).toHaveBeenCalledTimes(1);
    expect(harness.resourceDisposals[0]).toHaveBeenCalledTimes(1);

    await expect(harness.lifecycle.ensureRunning()).resolves.toBe(harness.clients[1]);
    expect(harness.clients).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    await expect(abandonedStart).rejects.toThrow("start timed out after 100ms");
  });
});

function createHarness(
  factory: () => FakeClient,
  options: { startTimeoutMs?: number; stopTimeoutMs?: number } = {},
): {
  lifecycle: ClientLifecycle<FakeClient>;
  clients: FakeClient[];
  resourceDisposals: Array<ReturnType<typeof vi.fn>>;
  forceDisposals: Array<ReturnType<typeof vi.fn>>;
} {
  const clients: FakeClient[] = [];
  const resourceDisposals: Array<ReturnType<typeof vi.fn>> = [];
  const forceDisposals: Array<ReturnType<typeof vi.fn>> = [];
  const lifecycle = new ClientLifecycle<FakeClient>({
    create: () => {
      const client = factory();
      const dispose = vi.fn();
      const forceDispose = vi.fn();
      clients.push(client);
      resourceDisposals.push(dispose);
      forceDisposals.push(forceDispose);
      return { client, disposables: [{ dispose }] };
    },
    state: (client) => client.state,
    start: (client) => client.start(),
    stop: (client) => client.stop(),
    dispose: (client) => client.dispose(),
    forceDispose: (client) => {
      const forceDispose = forceDisposals[clients.indexOf(client)];
      if (forceDispose) {
        (forceDispose as () => void)();
      }
    },
    onDidChangeState: (client, listener): DisposableLike => {
      client.listeners.add(listener);
      return { dispose: () => { client.listeners.delete(listener); } };
    },
  }, options);
  return { lifecycle, clients, resourceDisposals, forceDisposals };
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}
