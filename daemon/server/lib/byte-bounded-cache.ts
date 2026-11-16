/*
 * Exports:
 * - default ByteBoundedCache: a least-recently-used map whose entries carry a byte cost and whose total stays within a
 *   budget; an entry costing more than the whole budget is never kept. `processWide` keeps one store per name for the
 *   whole process, so reload generations share it instead of each filling their own.
 */

interface Store<T> {
  // Map iteration order is insertion order, so re-inserting on use makes the first key the least recently used.
  entries: Map<string, { value: T; bytes: number }>;
  bytes: number;
}

export default class ByteBoundedCache<T> {
  /**
   * A cache whose entries live in process-wide state under `name`. Entries must be plain data (buffers, records,
   * strings), never objects or functions of reloadable code, since they outlive the generation that stored them.
   */
  static processWide<T>(name: string, budget: number) {
    const key = Symbol.for(`workbench.byteBoundedCache.${name}.v1`);
    let store = Reflect.get(globalThis, key) as Store<T> | undefined;
    if (!store) {
      store = { entries: new Map(), bytes: 0 };
      Reflect.set(globalThis, key, store);
    }
    return new ByteBoundedCache<T>(budget, store);
  }

  readonly #store: Store<T>;

  constructor(private readonly budget: number, store?: Store<T>) {
    this.#store = store ?? { entries: new Map(), bytes: 0 };
  }

  get bytes() {
    return this.#store.bytes;
  }

  get(key: string) {
    const entry = this.#store.entries.get(key);
    if (!entry) return undefined;
    this.#store.entries.delete(key);
    this.#store.entries.set(key, entry);
    return entry.value;
  }

  /** The value without counting as a use. */
  peek(key: string) {
    return this.#store.entries.get(key)?.value;
  }

  delete(key: string) {
    const entry = this.#store.entries.get(key);
    if (!entry) return;
    this.#store.entries.delete(key);
    this.#store.bytes -= entry.bytes;
  }

  set(key: string, value: T, bytes: number) {
    this.delete(key);
    if (bytes > this.budget) return;
    this.#store.entries.set(key, { value, bytes });
    this.#store.bytes += bytes;
    for (const [oldest, entry] of this.#store.entries) {
      if (this.#store.bytes <= this.budget) break;
      this.#store.entries.delete(oldest);
      this.#store.bytes -= entry.bytes;
    }
  }
}
