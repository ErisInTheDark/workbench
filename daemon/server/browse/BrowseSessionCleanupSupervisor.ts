/*
 * Exports:
 * - BrowseSessionCleanupSupervisorOptions: thread settlement ports and the Browse stops they drive.
 * - default BrowseSessionCleanupSupervisor: long-lived daemon owner that ends a thread's Browse sessions once it settles,
 *   and at startup those of threads that settled meanwhile. Sessions never end for time or inactivity.
 */
import { logProcess } from "workbench-shared/process/process-log";

export interface BrowseSessionCleanupSupervisorOptions {
  threads: {
    /** Calls back with a thread's id whenever its state is published settled. */
    onSettled(listener: (threadId: string) => void): () => void;
    /** Whether the thread settled; null when it is unknown. */
    settled(threadId: string): Promise<boolean | null>;
  };
  stopThreadSessions(threadId: string): Promise<void>;
  stopSettledThreadSessions(settled: (threadId: string) => Promise<boolean | null>): Promise<void>;
}

export default class BrowseSessionCleanupSupervisor {
  #unsubscribe: (() => void) | null = null;

  constructor(private readonly options: BrowseSessionCleanupSupervisorOptions) {}

  start() {
    if (this.#unsubscribe) return;
    this.#unsubscribe = this.options.threads.onSettled(threadId => {
      void this.options.stopThreadSessions(threadId).catch(error => {
        logProcess({ source: "BROWSE", subject: `thread ${threadId} session cleanup`, status: "failed", error });
      });
    });
    void this.options.stopSettledThreadSessions(threadId => this.options.threads.settled(threadId)).catch(error => {
      logProcess({ source: "BROWSE", subject: "settled thread session sweep", status: "failed", error });
    });
  }

  dispose() {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }
}
