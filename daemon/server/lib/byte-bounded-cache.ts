/*
 * Exports:
 * - default ByteBoundedCache: a least-recently-used map whose entries carry a byte cost and whose total stays within a
 *   budget; an entry costing more than the whole budget is never kept. `processWide` keeps one store per name for the
 *   whole process, so reload generations share it instead of each filling their own, and reports it to memory samples.
 */
import { registerProcessCache } from "./process-cache-ledger";

interface Entry<T> {
  key: string;
  value: T;
  bytes: number;
  older: Entry<T> | null;
  newer: Entry<T> | null;
}

/**
 * Recency is a linked list, so use and eviction are constant time. Evicting by iterating a Map from its start walked the
 * holes every earlier delete left there, which grew with churn until one insert held the event loop for seconds.
 */
interface Store<T> {
  entries: Map<string, Entry<T>>;
  oldest: Entry<T> | null;
  newest: Entry<T> | null;
  bytes: number;
}

const STORE_VERSION = 2;

function emptyStore<T>(): Store<T> {
  return { entries: new Map(), oldest: null, newest: null, bytes: 0 };
}

export default class ByteBoundedCache<T> {
  /**
   * A cache whose entries live in process-wide state under `name`. Entries must be plain data (buffers, records,
   * strings), never objects or functions of reloadable code, since they outlive the generation that stored them.
   */
  static processWide<T>(name: string, budget: number) {
    const key = Symbol.for(`workbench.byteBoundedCache.${name}.v${STORE_VERSION}`);
    let store = Reflect.get(globalThis, key) as Store<T> | undefined;
    if (!store) {
      store = emptyStore();
      Reflect.set(globalThis, key, store);
      // An older generation's store shape is unreadable here; dropping its entries frees its budget.
      const previous = Symbol.for(`workbench.byteBoundedCache.${name}.v${STORE_VERSION - 1}`);
      (Reflect.get(globalThis, previous) as { entries?: Map<unknown, unknown> } | undefined)?.entries?.clear();
      Reflect.deleteProperty(globalThis, previous);
    }
    const shared = store;
    registerProcessCache(name, budget, () => shared.bytes);
    return new ByteBoundedCache<T>(budget, store);
  }

  readonly #store: Store<T>;

  constructor(private readonly budget: number, store?: Store<T>) {
    this.#store = store ?? emptyStore();
  }

  get bytes() {
    return this.#store.bytes;
  }

  get(key: string) {
    const entry = this.#store.entries.get(key);
    if (!entry) return undefined;
    this.#unlink(entry);
    this.#append(entry);
    return entry.value;
  }

  /** The value without counting as a use. */
  peek(key: string) {
    return this.#store.entries.get(key)?.value;
  }

  delete(key: string) {
    const entry = this.#store.entries.get(key);
    if (entry) this.#remove(entry);
  }

  set(key: string, value: T, bytes: number) {
    this.delete(key);
    if (bytes > this.budget) return;
    const entry: Entry<T> = { key, value, bytes, older: null, newer: null };
    this.#store.entries.set(key, entry);
    this.#store.bytes += bytes;
    this.#append(entry);
    while (this.#store.bytes > this.budget && this.#store.oldest) this.#remove(this.#store.oldest);
  }

  #remove(entry: Entry<T>) {
    this.#store.entries.delete(entry.key);
    this.#store.bytes -= entry.bytes;
    this.#unlink(entry);
  }

  #unlink(entry: Entry<T>) {
    if (entry.older) entry.older.newer = entry.newer;
    else this.#store.oldest = entry.newer;
    if (entry.newer) entry.newer.older = entry.older;
    else this.#store.newest = entry.older;
    entry.older = null;
    entry.newer = null;
  }

  #append(entry: Entry<T>) {
    entry.older = this.#store.newest;
    if (this.#store.newest) this.#store.newest.newer = entry;
    else this.#store.oldest = entry;
    this.#store.newest = entry;
  }
}
