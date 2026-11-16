/*
 * Exports:
 * - default GitPackIndex: a version 2 pack index held in memory: find an object's offset by id, list ids by prefix, and
 *   bound each entry's bytes. `load` shares one parse per index file process-wide, least recently used out first,
 *   since pack files are named by their contents and never change.
 */
import fs from "node:fs/promises";

import ByteBoundedCache from "../../byte-bounded-cache";

const INDEX_MAGIC = 0xff744f63;
const FAN_OUT_START = 8;
const FAN_OUT_END = FAN_OUT_START + 256 * 4;
const LARGE_OFFSET = 0x80000000;
const LOADED_BUDGET_BYTES = 256 * 1_024 * 1_024;

/** A parsed index's bytes and its lazily sorted offsets: plain data, so reload generations can share it. */
interface LoadedIndex {
  data: Buffer;
  sorted: Float64Array | null;
}

const loaded = ByteBoundedCache.processWide<Promise<LoadedIndex>>("gitPackIndexes", LOADED_BUDGET_BYTES);

export default class GitPackIndex {
  /** Shared per file; a failed load is retried by the next caller. */
  static async load(file: string, idBytes: number) {
    const known = loaded.get(file);
    if (known) return new GitPackIndex(file, await known, idBytes);
    const loading = fs.readFile(file).then((data): LoadedIndex => ({ data, sorted: null }));
    loaded.set(file, loading, 0);
    try {
      const parsed = new GitPackIndex(file, await loading, idBytes);
      if (loaded.peek(file) === loading) loaded.set(file, loading, parsed.bytes);
      return parsed;
    } catch (error) {
      if (loaded.peek(file) === loading) loaded.delete(file);
      throw error;
    }
  }

  /** Every id a pack index lists, read fresh rather than kept, for callers about to rewrite or delete packs. */
  static async listIds(file: string, idBytes: number) {
    return new GitPackIndex(file, { data: await fs.readFile(file), sorted: null }, idBytes).ids();
  }

  readonly count: number;
  readonly #names: number;
  readonly #offsets32: number;
  readonly #offsets64: number;
  readonly #index: LoadedIndex;
  private readonly data: Buffer;

  constructor(readonly file: string, index: LoadedIndex, readonly idBytes: number) {
    this.#index = index;
    const data = index.data;
    this.data = data;
    if (data.length < FAN_OUT_END || data.readUInt32BE(0) !== INDEX_MAGIC || data.readUInt32BE(4) !== 2) {
      throw new Error(`Unsupported Git pack index ${file}.`);
    }
    this.count = data.readUInt32BE(FAN_OUT_END - 4);
    this.#names = FAN_OUT_END;
    this.#offsets32 = this.#names + this.count * idBytes + this.count * 4;
    this.#offsets64 = this.#offsets32 + this.count * 4;
    if (data.length < this.#offsets64 + 2 * idBytes) throw new Error(`Truncated Git pack index ${file}.`);
  }

  get bytes() {
    return this.data.length + this.count * Float64Array.BYTES_PER_ELEMENT;
  }

  #fanOut(byte: number) {
    return byte < 0 ? 0 : this.data.readUInt32BE(FAN_OUT_START + byte * 4);
  }

  idAt(position: number) {
    const start = this.#names + position * this.idBytes;
    return this.data.toString("hex", start, start + this.idBytes);
  }

  offsetAt(position: number) {
    const small = this.data.readUInt32BE(this.#offsets32 + position * 4);
    if (!(small & LARGE_OFFSET)) return small;
    return Number(this.data.readBigUInt64BE(this.#offsets64 + (small & ~LARGE_OFFSET) * 8));
  }

  /** Position of the first name not below `key`'s first `key.length` bytes, within its fan-out bucket. */
  #lowerBound(key: Buffer) {
    let low = this.#fanOut(key[0]! - 1);
    let high = this.#fanOut(key[0]!);
    while (low < high) {
      const middle = (low + high) >>> 1;
      const start = this.#names + middle * this.idBytes;
      if (this.data.compare(key, 0, key.length, start, start + key.length) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** The position of the full binary `id`, or -1. */
  find(id: Buffer) {
    const position = this.#lowerBound(id);
    if (position >= this.#fanOut(id[0]!)) return -1;
    const start = this.#names + position * this.idBytes;
    return this.data.compare(id, 0, id.length, start, start + this.idBytes) === 0 ? position : -1;
  }

  /** Up to `limit` full ids starting with the lowercase hex `prefix`. */
  matching(prefix: string, limit: number) {
    const key = Buffer.from(prefix.length % 2 ? `${prefix}0` : prefix, "hex");
    const end = this.#fanOut(key[0]!);
    const ids: string[] = [];
    for (let position = this.#lowerBound(key); position < end && ids.length < limit; position += 1) {
      const id = this.idAt(position);
      if (!id.startsWith(prefix)) break;
      ids.push(id);
    }
    return ids;
  }

  ids() {
    return Array.from({ length: this.count }, (_, position) => this.idAt(position));
  }

  /** Where the entry at `offset` ends: the next entry's start, or `dataEnd` (the pack's trailing checksum). */
  entryEnd(offset: number, dataEnd: number) {
    let sorted = this.#index.sorted;
    if (!sorted) {
      sorted = new Float64Array(this.count);
      for (let position = 0; position < this.count; position += 1) sorted[position] = this.offsetAt(position);
      this.#index.sorted = sorted.sort();
    }
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (sorted[middle]! <= offset) low = middle + 1;
      else high = middle;
    }
    return low < sorted.length ? sorted[low]! : dataEnd;
  }
}
