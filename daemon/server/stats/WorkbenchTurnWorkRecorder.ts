/*
 * Exports:
 * - WorkbenchTurnWorkRecorderOptions: SQLite turn-work and attribution ports, clock, and scheduler.
 * - default WorkbenchTurnWorkRecorder: record the work of every ended turn that still lacks it, a few turns per writer
 *   hold, refreshing usage model attribution first; callers share one walk.
 */
import type { TurnWorkProgress } from "../database/stats/WorkbenchTurnWorkRepository";

export interface WorkbenchTurnWorkRecorderOptions {
  database: {
    recordTurnWork(after: number, maxTurns: number, now: number): Promise<TurnWorkProgress>;
    repairStatsAttributions(now: number): Promise<object>;
  };
  now?: () => number;
  yieldToEventLoop?: () => Promise<void>;
}

const TURN_WORK_BATCH_SIZE = 8;

export default class WorkbenchTurnWorkRecorder {
  private readonly lifetime = new AbortController();
  private walk: Promise<void> | null = null;
  /** Storage position every turn up to which is recorded, expired, or beyond measuring. */
  private floor = 0;

  constructor(private readonly options: WorkbenchTurnWorkRecorderOptions) {}

  /** Turn work is measured from items retention will delete, and run statistics read nothing else. */
  record(): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve();
    this.walk ??= this.run().finally(() => { this.walk = null; });
    return this.walk;
  }

  hasPendingWork() { return Boolean(this.walk); }

  /** Stops between batches; a batch already sent to the writer finishes, so disposal waits for it. */
  async dispose() {
    this.lifetime.abort();
    await this.walk?.catch(() => undefined);
  }

  private async run() {
    await this.options.database.repairStatsAttributions(this.now());
    let cursor = this.floor;
    let firstLive: number | null = null;
    while (!this.lifetime.signal.aborted) {
      const step = await this.options.database.recordTurnWork(cursor, TURN_WORK_BATCH_SIZE, this.now());
      firstLive ??= step.firstLive;
      cursor = step.cursor;
      if (step.done) {
        // The next walk resumes before the oldest turn still running, so its work is recorded once it ends.
        this.floor = firstLive === null ? cursor : firstLive - 1;
        return;
      }
      await (this.options.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve))))();
    }
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }
}
