/*
 * Exports:
 * - TurnUsage: one Workbench turn's billing model and thread-cumulative usage.
 * - TurnUsageDerivation: the turns one read derived, and the step that keeps them once recorded.
 * - TurnUsageHydratorOptions: provider derivation, usage recorder, and clock.
 * - default TurnUsageHydrator: re-derive turns' billing usage from a provider's own session records, one read per thread at a time.
 */
import type { WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";

export interface TurnUsage {
  turnId: WorkbenchTurnId;
  model: string | null;
  mixedModels: boolean;
  cumulative: ThreadTokenUsage["total"];
}

export interface TurnUsageDerivation {
  threadId: WorkbenchThreadId;
  usages: readonly TurnUsage[];
  /** Runs only after every usage is recorded, so an incremental reader never skips past a failed write. */
  recorded?(): void;
}

export interface TurnUsageHydratorOptions {
  /** Null when the provider no longer has the thread's session records. */
  derive(threadId: string): Promise<TurnUsageDerivation | null>;
  record(threadId: WorkbenchThreadId, usage: TurnUsage, observedAt: number): Promise<void>;
  signal: AbortSignal;
  now?: () => number;
}

export type TurnUsageHydrationState = "completed" | "unavailable";

/**
 * Provider session records survive reloads, interrupts and compaction, so they own billing usage; live turn
 * settlement may lose its write but the next hydration recovers it.
 */
export default class TurnUsageHydrator {
  private readonly runs = new Map<string, { dirty: boolean; done: Promise<TurnUsageHydrationState> }>();

  constructor(private readonly options: TurnUsageHydratorOptions) {}

  /**
   * Re-derive the thread's usage. A request during a running read marks it dirty, and the running read repeats
   * once more, so a burst of triggers costs at most one follow-up read.
   */
  hydrate(threadId: string): Promise<TurnUsageHydrationState> {
    const current = this.runs.get(threadId);
    if (current) {
      current.dirty = true;
      return current.done;
    }
    const run = { dirty: false, done: null as unknown as Promise<TurnUsageHydrationState> };
    run.done = (async () => {
      try {
        let state: TurnUsageHydrationState;
        do {
          run.dirty = false;
          state = await this.read(threadId);
        } while (run.dirty && !this.options.signal.aborted);
        return state;
      } finally {
        this.runs.delete(threadId);
      }
    })();
    this.runs.set(threadId, run);
    return run.done;
  }

  hasPendingWork() { return this.runs.size > 0; }

  async settle() {
    await Promise.allSettled([...this.runs.values()].map(run => run.done));
  }

  private async read(threadId: string): Promise<TurnUsageHydrationState> {
    this.options.signal.throwIfAborted();
    const derived = await this.options.derive(threadId);
    if (!derived) return "unavailable";
    const observedAt = (this.options.now ?? Date.now)();
    for (const usage of derived.usages) {
      this.options.signal.throwIfAborted();
      await this.options.record(derived.threadId, usage, observedAt);
    }
    derived.recorded?.();
    return "completed";
  }
}
