/*
 * Exports:
 * - default WorkbenchHeldTurnEnds: hold the end of a turn Workbench stops only to continue its work in another turn (compaction,
 *   refresh), dropping it once a turn carries that work and applying it when none does.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";

interface StoppingTurn {
  turnId: WorkbenchTurnId;
  /** The turn's end, once it arrived and while its stop is unsettled. */
  end: (() => Promise<unknown>) | null;
  /** A turn carries the work, so this turn's end, however late, is dropped. */
  carried: boolean;
}

export default class WorkbenchHeldTurnEnds {
  readonly #turns = new Map<WorkbenchThreadId, StoppingTurn>();

  constructor(private readonly log: ProcessLogPort) {}

  /** Workbench is about to stop `turnId` only to continue its work in another turn. */
  stopping(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId) {
    this.#turns.set(threadId, { turnId, end: null, carried: false });
  }

  /** That turn ended: true when its end waits for the stop to settle, or is dropped because a turn already carries its work. */
  hold(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, end: () => Promise<unknown>) {
    const stopping = this.#turns.get(threadId);
    if (stopping?.turnId !== turnId) return false;
    if (!stopping.carried) stopping.end ??= end;
    return true;
  }

  /** The stop settled: when `carried`, a turn continues the work and the end is dropped; otherwise it applies now. */
  settle(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, carried: boolean) {
    const stopping = this.#turns.get(threadId);
    if (stopping?.turnId !== turnId || stopping.carried) return;
    if (carried) {
      stopping.carried = true;
      stopping.end = null;
      return;
    }
    this.#turns.delete(threadId);
    void stopping.end?.().catch((error: unknown) => {
      this.log({ source: "THREAD", subject: `${threadId} held turn end`, status: "failed", error });
    });
  }
}
