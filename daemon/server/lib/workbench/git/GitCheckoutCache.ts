/*
 * Exports:
 * - GitCheckoutRepository: the repository reads the cache needs.
 * - checkoutDigest: the sha256 hex a held path's checkout bytes are compared by.
 * - default GitCheckoutCache: a process-wide LRU of tree files' checkout bytes (as `readCheckoutBytes` writes them) and
 *   their digests, keyed by blob, mode, path and the tree's `.gitattributes`, so it never goes stale and a new tree
 *   misses only on the blobs it changed. Bytes stay within a byte budget; the small digests outlive them.
 */
import { createHash } from "node:crypto";

import ownedBuffer from "../../owned-buffer";
import type { GitTreeEdit } from "./GitTreeObjects";

export interface GitCheckoutRepository {
  readonly root: string;
  listTreePaths(treeish: string | null): Promise<string[]>;
  readTreeEntries(treeish: string, paths: readonly string[]): Promise<Map<string, GitTreeEdit>>;
  readCheckoutBytes(treeish: string, paths: readonly string[], signal?: AbortSignal): Promise<Map<string, Buffer>>;
}

const DEFAULT_BUDGET_BYTES = 128 * 1_024 * 1_024;
const DEFAULT_MAX_DIGESTS = 250_000;
/** Paths read through one Git process at a time, so a cold tree never holds every file's bytes at once. */
const READ_BATCH = 256;
const ATTRIBUTE_KEYS_LIMIT = 256;

export function checkoutDigest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Re-inserting on use keeps a Map's first key the least recently used. */
function touch<Value>(map: Map<string, Value>, key: string) {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

export default class GitCheckoutCache {
  static readonly shared = new GitCheckoutCache();

  readonly #digests = new Map<string, string>();
  readonly #bytes = new Map<string, Buffer>();
  readonly #attributeKeys = new Map<string, Promise<string>>();
  #byteTotal = 0;

  constructor(private readonly budgetBytes = DEFAULT_BUDGET_BYTES, private readonly maxDigests = DEFAULT_MAX_DIGESTS) {}

  get sizeBytes() {
    return this.#byteTotal;
  }

  /** Each path's checkout digest in `tree`, null where the tree holds no file there. */
  async readDigests(repository: GitCheckoutRepository, tree: string, paths: readonly string[], signal?: AbortSignal) {
    const read = await this.read(repository, tree, paths, false, signal);
    return new Map(paths.map(relative => [relative, read.get(relative)?.digest ?? null]));
  }

  /** Each path's checkout bytes in `tree`, null where the tree holds no file there. Callers must not write to them. */
  async readBytes(repository: GitCheckoutRepository, tree: string, paths: readonly string[], signal?: AbortSignal) {
    const read = await this.read(repository, tree, paths, true, signal);
    return new Map(paths.map(relative => [relative, read.get(relative)?.bytes ?? null]));
  }

  /** Found paths' digests (and bytes when asked), captured as read; misses are read a batch at a time. */
  private async read(repository: GitCheckoutRepository, tree: string, paths: readonly string[], bytes: boolean, signal?: AbortSignal) {
    const [entries, attributes] = await Promise.all([
      repository.readTreeEntries(tree, paths),
      this.attributeKey(repository, tree),
    ]);
    const found = new Map<string, { digest: string; bytes: Buffer | null }>();
    const missing: Array<{ relative: string; key: string }> = [];
    // Bytes this read returns; evicting them for its own misses would make every repeat of an oversized read miss again.
    const kept = new Set<string>();
    for (const relative of paths) {
      const entry = entries.get(relative);
      if (!entry) continue;
      const key = `${repository.root}\0${attributes}\0${entry.mode}\0${entry.id}\0${relative}`;
      const digest = touch(this.#digests, key);
      const cached = bytes ? touch(this.#bytes, key) : undefined;
      if (cached) kept.add(key);
      if (digest && (!bytes || cached)) found.set(relative, { digest, bytes: cached ?? null });
      else missing.push({ relative, key });
    }
    for (let offset = 0; offset < missing.length; offset += READ_BATCH) {
      signal?.throwIfAborted();
      const batch = missing.slice(offset, offset + READ_BATCH);
      const read = await repository.readCheckoutBytes(tree, batch.map(({ relative }) => relative), signal);
      for (const { relative, key } of batch) {
        const content = read.get(relative);
        // Entries without file bytes (submodules) read as absent.
        if (!content) continue;
        const digest = checkoutDigest(content);
        this.remember(key, digest, content, kept);
        found.set(relative, { digest, bytes: bytes ? content : null });
      }
    }
    return found;
  }

  /** Attributes shape checkout filters, so trees whose `.gitattributes` differ never share entries. */
  private async attributeKey(repository: GitCheckoutRepository, tree: string) {
    const cacheKey = `${repository.root}\0${tree}`;
    let key = this.#attributeKeys.get(cacheKey);
    if (!key) {
      key = (async () => {
        const files = (await repository.listTreePaths(tree)).filter(file => file === ".gitattributes" || file.endsWith("/.gitattributes"));
        const entries = await repository.readTreeEntries(tree, files);
        return createHash("sha256").update(files.map(file => `${file}\0${entries.get(file)?.id ?? ""}`).join("\0")).digest("hex");
      })();
      this.#attributeKeys.set(cacheKey, key);
      key.catch(() => { this.#attributeKeys.delete(cacheKey); });
      if (this.#attributeKeys.size > ATTRIBUTE_KEYS_LIMIT) this.#attributeKeys.delete(this.#attributeKeys.keys().next().value!);
    }
    return await key;
  }

  /** Bytes that only fit by evicting `kept` (the current read's own) stay uncached, so that read keeps what it has. */
  private remember(key: string, digest: string, content: Buffer, kept: Set<string>) {
    this.#digests.delete(key);
    this.#digests.set(key, digest);
    while (this.#digests.size > this.maxDigests) this.#digests.delete(this.#digests.keys().next().value!);
    const previous = this.#bytes.get(key);
    if (previous) {
      this.#byteTotal -= previous.length;
      this.#bytes.delete(key);
    }
    if (content.length > this.budgetBytes) return;
    for (const [oldest, evicted] of this.#bytes) {
      if (this.#byteTotal + content.length <= this.budgetBytes || kept.has(oldest)) break;
      this.#bytes.delete(oldest);
      this.#byteTotal -= evicted.length;
    }
    if (this.#byteTotal + content.length > this.budgetBytes) return;
    // Batch reads hand out views of one large output buffer; a cached view would keep all of it alive.
    this.#bytes.set(key, ownedBuffer(content));
    this.#byteTotal += content.length;
    kept.add(key);
  }
}
