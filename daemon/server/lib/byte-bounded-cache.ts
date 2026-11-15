/*
 * Exports:
 * - default ByteBoundedCache: a least-recently-used map whose entries carry a byte cost and whose total stays within a
 *   budget; an entry costing more than the whole budget is never kept.
 */
export default class ByteBoundedCache<T> {
  // Map iteration order is insertion order, so re-inserting on use makes the first key the least recently used.
  readonly #entries = new Map<string, { value: T; bytes: number }>();
  #bytes = 0;

  constructor(private readonly budget: number) {}

  get bytes() {
    return this.#bytes;
  }

  get(key: string) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  /** The value without counting as a use. */
  peek(key: string) {
    return this.#entries.get(key)?.value;
  }

  delete(key: string) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#bytes -= entry.bytes;
  }

  set(key: string, value: T, bytes: number) {
    this.delete(key);
    if (bytes > this.budget) return;
    this.#entries.set(key, { value, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#bytes <= this.budget) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
  }
}
