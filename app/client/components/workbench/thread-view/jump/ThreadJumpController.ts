/*
 * Exports:
 * - ThreadJumpItemTarget: a transcript item a reader asked to be taken to.
 * - ThreadJumpTarget: that, or the thread's end.
 * - ThreadJumpLoader: loads the history around a target for the thread a viewport shows.
 * - default ThreadJumpController: the place one thread viewport is travelling to; the newest request replaces the one
 *   before, and the thread shown binds how unloaded targets load.
 */
export interface ThreadJumpItemTarget {
  readonly itemId: string;
  /** Which way an unloaded target lies from the reader; history lies up. A drawn target is simply measured. */
  readonly toward?: "up" | "down";
}

/** The thread's end is always loaded, however much unloaded history lies between it and the reader. */
export type ThreadJumpTarget = ThreadJumpItemTarget | { readonly end: true };

/**
 * Resolves once the target belongs to the loaded transcript, with the item that draws at its place: itself, or its
 * shown neighbour when the thread hides it. Null when it could not be loaded. Rendering follows on its own.
 */
export type ThreadJumpLoader = (target: ThreadJumpItemTarget) => Promise<string | null>;

export default class ThreadJumpController {
  readonly #listeners = new Set<() => void>();
  #loader: ThreadJumpLoader | null = null;
  #target: ThreadJumpTarget | null = null;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  readonly getTarget = () => this.#target;

  readonly request = (target: ThreadJumpTarget) => {
    this.#publish({ ...target });
  };

  /** The returned release unbinds this loader only. */
  bind(loader: ThreadJumpLoader) {
    this.#loader = loader;
    return () => {
      if (this.#loader === loader) this.#loader = null;
    };
  }

  /** Null when nothing shows a thread that can load it. */
  load(target: ThreadJumpItemTarget) {
    return this.#loader?.(target) ?? Promise.resolve(null);
  }

  /** Ignored once a newer request replaced this target's jump. */
  finish(target: ThreadJumpTarget) {
    if (this.#target === target) this.#publish(null);
  }

  #publish(target: ThreadJumpTarget | null) {
    this.#target = target;
    for (const listener of [...this.#listeners]) listener();
  }
}
