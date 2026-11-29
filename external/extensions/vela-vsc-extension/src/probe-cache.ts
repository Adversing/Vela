/** Deduplicates successful probes but never turns a transient failure into a permanent cache entry. */
export class SuccessfulProbeCache<K, V> {
  private readonly entries = new Map<K, Promise<V>>();

  constructor(private readonly successful: (value: V) => boolean) {}

  get(key: K, probe: () => V | Promise<V>): Promise<V> {
    const cached = this.entries.get(key);
    if (cached) {
      return cached;
    }

    let pending: Promise<V>;
    pending = Promise.resolve()
      .then(probe)
      .then(
        (value) => {
          if (!this.successful(value) && this.entries.get(key) === pending) {
            this.entries.delete(key);
          }
          return value;
        },
        (error: unknown) => {
          if (this.entries.get(key) === pending) {
            this.entries.delete(key);
          }
          throw error;
        },
      );
    this.entries.set(key, pending);
    return pending;
  }

  clear(): void {
    this.entries.clear();
  }
}
