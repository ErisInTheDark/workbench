/*
 * Exports:
 * - ThreadScratchFoldersOptions: scratch root, thread closure ports and error sink.
 * - ThreadScratchFolders.closes: whether a thread entry's state ends its scratch folder.
 * - default ThreadScratchFolders: single owner of each thread's scratch folder: created on demand, writable in its sandbox, and
 *   removed once its thread closes (archived; a subagent, settled) or, for another daemon's thread, once released; startup
 *   removes folders of threads already closed.
 */
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";

/** The facts of a thread entry that decide whether its scratch folder may go. */
type ScratchClosureFacts =
  | { entryKind: "draft" }
  | { entryKind: "thread"; metadata: { archived: boolean } }
  | { entryKind: "subagent"; lifecycle: { settled: boolean } };

export interface ThreadScratchFoldersOptions {
  directory: string;
  threads: {
    /** Calls back with a thread's id whenever its state is published closed. */
    onClosed(listener: (threadId: string) => void): () => void;
    /** Whether the thread is closed; null when it is unknown. */
    closed(threadId: string): Promise<boolean | null>;
  };
  onError(error: unknown): void;
}

const THREAD_FOLDER_NAME = /^[A-Za-z0-9_-]{1,128}$/u;

export default class ThreadScratchFolders {
  #unsubscribe: (() => void) | null = null;
  #sweeping: Promise<void> = Promise.resolve();
  /** One chain per thread, so a removal and a later recreation never interleave. */
  readonly #chains = new Map<string, Promise<void>>();

  constructor(private readonly options: ThreadScratchFoldersOptions) {}

  /** Subagents never archive, so settling is their end; top-level threads end at archive. */
  static closes(entry: ScratchClosureFacts) {
    return entry.entryKind === "subagent" ? entry.lifecycle.settled
      : entry.entryKind === "thread" && entry.metadata.archived;
  }

  path(threadId: string) {
    if (!THREAD_FOLDER_NAME.test(threadId)) throw new Error("A scratch folder needs a plain thread id.");
    return path.join(this.options.directory, threadId);
  }

  /** The thread's scratch folder, created when missing; a reopened thread starts from an empty one. */
  async ensure(threadId: string) {
    const folder = this.path(threadId);
    await this.#queue(threadId, async () => { await mkdir(folder, { recursive: true }); });
    return folder;
  }

  /** Removes a folder whose thread lives elsewhere, so no closure here would ever end it (a mirror replica's commands). */
  async release(threadId: string) {
    await this.#remove(threadId);
  }

  /** Follows closures, then removes folders whose thread already closed; unknown threads may only be unloaded yet, so theirs stay. */
  start() {
    this.#unsubscribe = this.options.threads.onClosed(threadId => { void this.#remove(threadId); });
    this.#sweeping = this.#sweep().catch(error => this.options.onError(error));
  }

  /** Resolves once the startup sweep and queued creations and removals have finished. */
  async idle() {
    await this.#sweeping;
    await Promise.allSettled([...this.#chains.values()]);
  }

  async dispose() {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    await this.idle();
  }

  async #sweep() {
    let entries: string[];
    try {
      entries = await readdir(this.options.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const threadId of entries.filter(entry => THREAD_FOLDER_NAME.test(entry))) {
      if ((await this.options.threads.closed(threadId)) === true) await this.#remove(threadId);
    }
  }

  async #remove(threadId: string) {
    try {
      const folder = this.path(threadId);
      await this.#queue(threadId, async () => { await rm(folder, { recursive: true, force: true }); });
    } catch (error) {
      this.options.onError(error);
    }
  }

  #queue(threadId: string, step: () => Promise<void>) {
    const next = (this.#chains.get(threadId) ?? Promise.resolve()).then(step);
    const settled = next.catch(() => undefined);
    this.#chains.set(threadId, settled);
    void settled.then(() => { if (this.#chains.get(threadId) === settled) this.#chains.delete(threadId); });
    return next;
  }
}
