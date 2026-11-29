export type ClientLifecycleState = "stopped" | "starting" | "running" | "startFailed";

export interface DisposableLike {
  dispose(): void | Promise<void>;
}

export interface ManagedClientBundle<TClient> {
  client: TClient;
  disposables?: readonly DisposableLike[];
}

export interface ClientLifecycleAdapter<TClient> {
  create(): ManagedClientBundle<TClient>;
  state(client: TClient): ClientLifecycleState;
  start(client: TClient): Promise<void>;
  stop(client: TClient): Promise<void>;
  dispose(client: TClient): void | Promise<void>;
  onDidChangeState(
    client: TClient,
    listener: (state: ClientLifecycleState) => void,
  ): DisposableLike;
  onStateChanged?(state: ClientLifecycleState): void;
  forceDispose?(client: TClient): void | Promise<void>;
}

export interface ClientLifecycleOptions {
  readonly startTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;

interface ManagedClientRecord<TClient> {
  readonly client: TClient;
  readonly disposables: DisposableLike[];
  disposed: boolean;
}

/**
 * Serialises language-client ownership while leaving the language client's own
 * crash auto-restart in charge of an existing instance. Public state, rather
 * than the presence of an object or a stale start promise, decides readiness.
 */
export class ClientLifecycle<TClient> {
  private record: ManagedClientRecord<TClient> | undefined;
  private startPromise: Promise<TClient> | undefined;
  private stopPromise: Promise<void> | undefined;

  private readonly startTimeoutMs: number;
  private readonly stopTimeoutMs: number;

  constructor(
    private readonly adapter: ClientLifecycleAdapter<TClient>,
    options: ClientLifecycleOptions = {},
  ) {
    this.startTimeoutMs = positiveTimeout(options.startTimeoutMs, DEFAULT_START_TIMEOUT_MS);
    this.stopTimeoutMs = positiveTimeout(options.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS);
  }

  get state(): ClientLifecycleState {
    return this.record ? this.adapter.state(this.record.client) : "stopped";
  }

  get runningClient(): TClient | undefined {
    const record = this.record;
    return record && this.adapter.state(record.client) === "running"
      ? record.client
      : undefined;
  }

  async ensureRunning(): Promise<TClient> {
    if (this.stopPromise) {
      await this.stopPromise;
    }

    const running = this.runningClient;
    if (running) {
      return running;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const attempt = this.startUntilRunning();
    this.startPromise = attempt;
    try {
      return await attempt;
    } finally {
      if (this.startPromise === attempt) {
        this.startPromise = undefined;
      }
    }
  }

  async restart(): Promise<TClient> {
    await this.stop();
    return this.ensureRunning();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const operation = this.stopCurrent();
    this.stopPromise = operation;
    try {
      await operation;
    } finally {
      if (this.stopPromise === operation) {
        this.stopPromise = undefined;
      }
    }
  }

  private async startUntilRunning(): Promise<TClient> {
    let current = this.record;
    if (current && this.adapter.state(current.client) === "startFailed") {
      this.record = undefined;
      try {
        await this.disposeRecord(current, false);
      } catch {
        // A failed client is irrecoverable; replacement must still proceed.
      }
      current = undefined;
    }

    const record = current ?? this.createRecord();
    try {
      // Calling start while the client is Starting is intentional: the real
      // language client returns its in-flight start promise. This also lets its
      // own crash auto-restart win without creating a second client/listener.
      await withTimeout(
        this.adapter.start(record.client),
        this.startTimeoutMs,
        `Vela language client start timed out after ${this.startTimeoutMs}ms.`,
      );
      if (this.record !== record) {
        throw new Error("The Vela language client start was superseded.");
      }
      const state = this.adapter.state(record.client);
      if (state !== "running") {
        throw new Error(`The Vela language client finished starting in state ${state}.`);
      }
      return record.client;
    } catch (error) {
      if (this.record === record) {
        this.record = undefined;
        try {
          const state = this.adapter.state(record.client);
          await this.disposeRecord(record, state === "running" || state === "starting");
        } catch {
          // Preserve the start failure; disposal was still attempted completely.
        }
      }
      throw error;
    }
  }

  private createRecord(): ManagedClientRecord<TClient> {
    const bundle = this.adapter.create();
    const record: ManagedClientRecord<TClient> = {
      client: bundle.client,
      disposables: [...(bundle.disposables ?? [])],
      disposed: false,
    };
    const stateListener = this.adapter.onDidChangeState(bundle.client, (state) => {
      if (this.record === record) {
        this.adapter.onStateChanged?.(state);
      }
    });
    record.disposables.push(stateListener);
    this.record = record;
    this.adapter.onStateChanged?.(this.adapter.state(bundle.client));
    return record;
  }

  private async stopCurrent(): Promise<void> {
    // Detach the public lifecycle from a timed start attempt immediately. Its
    // timeout handler remains attached to consume a late resolve/reject, while
    // a later ensureRunning call may safely create a replacement after cleanup.
    this.startPromise = undefined;
    const record = this.record;
    this.record = undefined;
    if (record) {
      await this.disposeRecord(record, true);
    }
    this.adapter.onStateChanged?.("stopped");
  }

  private async disposeRecord(record: ManagedClientRecord<TClient>, stop: boolean): Promise<void> {
    if (record.disposed) {
      return;
    }
    record.disposed = true;

    let stopError: unknown;
    if (stop && this.adapter.state(record.client) === "starting") {
      try {
        // An automatic language-client restart is not represented by our own
        // startPromise. Await the client's shared start promise before stop;
        // vscode-languageclient cannot stop safely while it is Starting.
        await withTimeout(
          this.adapter.start(record.client),
          this.stopTimeoutMs,
          `Vela language client restart did not settle within ${this.stopTimeoutMs}ms.`,
        );
      } catch {
        try {
          await this.adapter.forceDispose?.(record.client);
        } catch {
          // Resource disposal below must still run.
        }
      }
    }
    if (stop && this.adapter.state(record.client) === "running") {
      try {
        await withTimeout(
          this.adapter.stop(record.client),
          this.stopTimeoutMs,
          `Vela language client stop timed out after ${this.stopTimeoutMs}ms.`,
        );
      } catch (error) {
        stopError = error;
        try {
          await this.adapter.forceDispose?.(record.client);
        } catch {
          // Resource disposal below must still run.
        }
      }
    }

    for (const disposable of record.disposables.splice(0).reverse()) {
      try {
        await disposable.dispose();
      } catch {
        // Continue releasing the remaining resources.
      }
    }
    try {
      await withTimeout(
        Promise.resolve(this.adapter.dispose(record.client)),
        this.stopTimeoutMs,
        `Vela language client dispose timed out after ${this.stopTimeoutMs}ms.`,
      );
    } catch (error) {
      stopError ??= error;
    }
    if (stopError) {
      throw stopError;
    }
  }
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(message));
      }
    }, timeoutMs);
    void operation.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      (error: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      },
    );
  });
}
