/*
 * Exports:
 * - default BrowseBackgroundTasks: the handler's background work by session; a session's next command waits for its own.
 * - BrowseRequestCapture: one request's pending end-of-request screenshot; a later capture-worthy command replaces it.
 */

interface BrowseBackgroundTask {
  session: string | null;
  signal: AbortSignal;
}

export default class BrowseBackgroundTasks {
  readonly #tasks = new Map<Promise<void>, BrowseBackgroundTask>();

  track(task: Promise<void>, owner: BrowseBackgroundTask) {
    this.#tasks.set(task, owner);
    void task.then(() => this.#tasks.delete(task), () => this.#tasks.delete(task));
  }

  /** Resolves once the session's running tasks end, however they end. */
  async settled(session: string) {
    await Promise.allSettled([...this.#tasks].filter(([, owner]) => owner.session === session).map(([task]) => task));
  }

  /** Resolves once every task of a live request ends. */
  async idle() {
    await Promise.allSettled([...this.#tasks].filter(([, owner]) => !owner.signal.aborted).map(([task]) => task));
  }
}

interface PendingCapture {
  session: string;
  /** Takes the screenshot and records the command's result with it. */
  take: () => Promise<void>;
  /** Records the command's result with no screenshot. */
  skip: () => void;
}

export class BrowseRequestCapture {
  #pending: PendingCapture | null = null;

  defer(capture: PendingCapture) {
    this.#pending?.skip();
    this.#pending = capture;
  }

  /** Starts the request's last deferred capture; an aborted request records it without one. */
  flush(background: BrowseBackgroundTasks, signal: AbortSignal) {
    const pending = this.#pending;
    this.#pending = null;
    if (!pending) return;
    if (signal.aborted) {
      pending.skip();
      return;
    }
    background.track(pending.take(), { session: pending.session, signal });
  }
}
