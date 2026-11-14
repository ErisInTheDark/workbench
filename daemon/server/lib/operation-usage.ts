/*
 * Exports:
 * - OperationUsage: where one tracked operation's time went: git runs, lease waits, worktree snapshots and object reads.
 * - OperationUsageRecorder: adds measured time to the usages of the context that created it.
 * - SLOW_OPERATION_MS: operations at least this slow log their usage.
 * - default operationUsage: track operations, capture recorders where waits start, and describe a usage for log lines.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { formatLogDuration } from "workbench-shared/process/process-log";

export interface OperationUsage {
  readonly label: string;
  git: { runs: number; runningMs: number; queuedMs: number };
  leaseMs: number;
  snapshots: { count: number; ms: number };
  /** Object reads through long-lived `cat-file` streams, which take no git slot and so never count as runs. */
  objects: { count: number; ms: number };
}

export interface OperationUsageRecorder {
  /** The innermost tracked operation's label, for lines that name who caused them. */
  readonly label: string | null;
  gitRun(runningMs: number, queuedMs: number): void;
  leaseWait(ms: number): void;
  snapshot(ms: number): void;
  objectRead(count: number, ms: number): void;
}

export const SLOW_OPERATION_MS = 2_000;

/**
 * Process-wide, so a wait recorded by code from one reload generation (a handed-off lease table, a retiring git host)
 * still reaches an operation tracked by another.
 */
const PROCESS_STATE_KEY = Symbol.for("workbench.operationUsage.v1");

function context() {
  let storage = Reflect.get(globalThis, PROCESS_STATE_KEY) as AsyncLocalStorage<readonly OperationUsage[]> | undefined;
  if (!storage) {
    storage = new AsyncLocalStorage();
    Reflect.set(globalThis, PROCESS_STATE_KEY, storage);
  }
  return storage;
}

const recorder = (usages: readonly OperationUsage[]): OperationUsageRecorder => ({
  label: usages.at(-1)?.label ?? null,
  gitRun: (runningMs, queuedMs) => {
    for (const usage of usages) {
      usage.git.runs += 1;
      usage.git.runningMs += runningMs;
      usage.git.queuedMs += queuedMs;
    }
  },
  leaseWait: (ms) => { for (const usage of usages) usage.leaseMs += ms; },
  snapshot: (ms) => {
    for (const usage of usages) {
      usage.snapshots.count += 1;
      usage.snapshots.ms += ms;
    }
  },
  objectRead: (count, ms) => {
    for (const usage of usages) {
      usage.objects.count += count;
      usage.objects.ms += ms;
    }
  },
});

const operationUsage = {
  /**
   * Starts `operation`, counting what it and everything it starts spends; enclosing tracked operations count it too.
   * `usage` keeps growing until the operation's own work settles, so read it after `completion`.
   */
  track<T>(label: string, operation: () => Promise<T>): { usage: OperationUsage; completion: Promise<T> } {
    const usage: OperationUsage = {
      label, git: { runs: 0, runningMs: 0, queuedMs: 0 }, leaseMs: 0, snapshots: { count: 0, ms: 0 }, objects: { count: 0, ms: 0 },
    };
    const storage = context();
    return { usage, completion: storage.run([...storage.getStore() ?? [], usage], operation) };
  },

  /** Binds the current operations; call where a wait starts, since whoever ends it may run in another operation's context. */
  capture(): OperationUsageRecorder {
    return recorder(context().getStore() ?? []);
  },

  /** Records `operation` as one worktree snapshot of the current operations. */
  async snapshot<T>(operation: () => Promise<T>): Promise<T> {
    const recording = recorder(context().getStore() ?? []);
    const startedAt = performance.now();
    try { return await operation(); }
    finally { recording.snapshot(performance.now() - startedAt); }
  },

  /** `git: 31 runs, 3.1s running, 0.8s queued; lease 12.9s; snapshots: 1 in 1.4s; objects: 1240 in 8.2s`, leaving out parts that took nothing. */
  describe({ git, leaseMs, snapshots, objects }: OperationUsage) {
    return [
      git.runs
        ? `git: ${git.runs} ${git.runs === 1 ? "run" : "runs"}, ${formatLogDuration(git.runningMs)} running, ${formatLogDuration(git.queuedMs)} queued`
        : "git: none",
      ...leaseMs > 0 ? [`lease ${formatLogDuration(leaseMs)}`] : [],
      ...snapshots.count ? [`snapshots: ${snapshots.count} in ${formatLogDuration(snapshots.ms)}`] : [],
      ...objects.count ? [`objects: ${objects.count} in ${formatLogDuration(objects.ms)}`] : [],
    ].join("; ");
  },
};

export default operationUsage;
