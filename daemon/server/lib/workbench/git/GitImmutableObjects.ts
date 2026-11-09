/*
 * Exports:
 * - GitImmutableObject: a found object's identity and, for commits and trees, its raw contents.
 * - default GitImmutableObjects: a process-wide, byte-bounded LRU of found Git objects by repository root and full
 *   object id, so repeated arc reads of the same commits and trees skip `cat-file` across operations.
 * - isFullGitObjectId: whether an expression names one object by its full id rather than a ref or abbreviation.
 */

export interface GitImmutableObject {
  objectId: string;
  type: string;
  size: number;
  /** Raw contents; callers share the buffer and must not write to it. */
  contents: Buffer | null;
}

/** Objects with contents kept; blobs stay out because file contents are large and read once per operation. */
const CONTENT_TYPES = new Set(["commit", "tree"]);
const MAX_CACHED_OBJECT_BYTES = 1_024 * 1_024;
const DEFAULT_BUDGET_BYTES = 96 * 1_024 * 1_024;
/** Rough cost of an entry beyond its contents: key, record and map slot. */
const ENTRY_OVERHEAD_BYTES = 160;

export function isFullGitObjectId(expression: string) {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(expression);
}

function key(root: string, objectId: string) {
  return `${root}\0${objectId}`;
}

function cost(object: GitImmutableObject) {
  return ENTRY_OVERHEAD_BYTES + (object.contents?.length ?? 0);
}

export default class GitImmutableObjects {
  /** Shared by every repository in the daemon; an object id names the same bytes wherever Git finds it. */
  static readonly shared = new GitImmutableObjects();

  // Map iteration order is insertion order, so re-inserting on use makes the first key the least recently used.
  readonly #entries = new Map<string, GitImmutableObject>();
  #bytes = 0;

  constructor(private readonly budgetBytes = DEFAULT_BUDGET_BYTES) {}

  get sizeBytes() {
    return this.#bytes;
  }

  /** A cached object able to answer `mode`; info reads accept any entry, contents reads only entries holding contents. */
  get(root: string, objectId: string, mode: "contents" | "info"): GitImmutableObject | null {
    const entryKey = key(root, objectId);
    const entry = this.#entries.get(entryKey);
    if (!entry || (mode === "contents" && !entry.contents)) return null;
    this.#entries.delete(entryKey);
    this.#entries.set(entryKey, entry);
    return mode === "info" && entry.contents ? { ...entry, contents: null } : entry;
  }

  /**
   * Remember an object Git found at its full id. Only presence is cached: a missing object may appear later, while a
   * found one keeps its bytes for as long as it exists.
   */
  remember(root: string, objectId: string, object: GitImmutableObject) {
    if (!isFullGitObjectId(objectId) || object.objectId !== objectId) return;
    const keepContents = Boolean(object.contents) && CONTENT_TYPES.has(object.type) && object.size <= MAX_CACHED_OBJECT_BYTES;
    const entry: GitImmutableObject = { ...object, contents: keepContents ? object.contents : null };
    const entryKey = key(root, objectId);
    const existing = this.#entries.get(entryKey);
    // An info-only read never downgrades an entry that already holds contents.
    if (existing?.contents && !entry.contents) return;
    if (existing) {
      this.#bytes -= cost(existing);
      this.#entries.delete(entryKey);
    }
    if (cost(entry) > this.budgetBytes) return;
    this.#entries.set(entryKey, entry);
    this.#bytes += cost(entry);
    for (const [oldest, evicted] of this.#entries) {
      if (this.#bytes <= this.budgetBytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= cost(evicted);
    }
  }
}
