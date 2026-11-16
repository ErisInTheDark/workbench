/*
 * Exports:
 * - OperationUsage: where one tracked operation's time went: git runs and the processes it spawned, lease waits, worktree
 *   snapshots and object reads.
 * - OperationUsageRecorder: adds measured time to the usages of the context that created it, and describes the innermost.
 * - SLOW_OPERATION_MS: operations at least this slow log their usage.
 * - default operationUsage: track operations, capture recorders where waits start, name the outermost operation, and
 *   describe a usage for log lines.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { formatLogDuration } from "workbench-shared/process/process-log";

export interface OperationUsage {
  readonly label: string;
  git: { runs: number; runningMs: number; queuedMs: number };
  leaseMs: number;
  snapshots: { count: number; ms: number };
  /** In-process object reads; `ms` is wall time while any of them was in flight, so overlapping reads count once. */
  objects: { count: number; ms: number };
  /** Git processes started, by subcommand: on Windows each spawn costs a malware scan too. */
  spawns: Record<string, number>;
}

export interface OperationUsageRecorder {
  /** The innermost tracked operation's label, for lines that name who caused them. */
  readonly label: string | null;
  /** What the innermost tracked operation has spent so far, as `operationUsage.describe` words it. */
  describe(): string | null;
  gitRun(runningMs: number, queuedMs: number): void;
  gitSpawn(command: string): void;
  leaseWait(ms: number): void;
  snapshot(ms: number): void;
  /** Starts reading `count` objects; call the returned function once they are read. */
  objectReads(count: number, now?: number): (now?: number) => void;
}

/** Spawns a usage line names before folding the rest into a count. */
const NAMED_SPAWNS = 4;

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

/**
 * Usages are shared process-wide across reloads, so one created by an older generation's code can lack parts a newer
 * generation records into; missing parts start at zero instead of crashing whoever records.
 */
function complete(usage: OperationUsage) {
  usage.git ??= { runs: 0, runningMs: 0, queuedMs: 0 };
  usage.leaseMs ??= 0;
  usage.snapshots ??= { count: 0, ms: 0 };
  usage.objects ??= { count: 0, ms: 0 };
  usage.spawns ??= {};
  return usage;
}

/**
 * `git: 31 runs, 3.1s running, 0.8s queued; spawned: add 4, write-tree 3, diff-index 1; lease 12.9s; snapshots: 1 in 1.4s;
 * objects: 1240 in 8.2s`, leaving out parts that took nothing.
 */
function describeUsage(usage: OperationUsage) {
  const { git, leaseMs, snapshots, objects, spawns } = complete(usage);
  const spawned = Object.entries(spawns).sort(([leftName, left], [rightName, right]) => right - left || leftName.localeCompare(rightName));
  const named = spawned.slice(0, NAMED_SPAWNS).map(([command, count]) => `${command} ${count}`);
  const others = spawned.slice(NAMED_SPAWNS).reduce((total, [, count]) => total + count, 0);
  return [
    git.runs
      ? `git: ${git.runs} ${git.runs === 1 ? "run" : "runs"}, ${formatLogDuration(git.runningMs)} running, ${formatLogDuration(git.queuedMs)} queued`
      : "git: none",
    ...named.length ? [`spawned: ${[...named, ...others ? [`${others} more`] : []].join(", ")}`] : [],
    ...leaseMs > 0 ? [`lease ${formatLogDuration(leaseMs)}`] : [],
    ...snapshots.count ? [`snapshots: ${snapshots.count} in ${formatLogDuration(snapshots.ms)}`] : [],
    ...objects.count ? [`objects: ${objects.count} in ${formatLogDuration(objects.ms)}`] : [],
  ].join("; ");
}

/** Object reads each usage has in flight, and since when; per generation, as only this generation's reads end here. */
const readsInFlight = new WeakMap<OperationUsage, { active: number; since: number }>();

const recorder = (usages: readonly OperationUsage[]): OperationUsageRecorder => ({
  label: usages.at(-1)?.label ?? null,
  describe: () => {
    const innermost = usages.at(-1);
    return innermost ? describeUsage(innermost) : null;
  },
  gitRun: (runningMs, queuedMs) => {
    for (const { git } of usages.map(complete)) {
      git.runs += 1;
      git.runningMs += runningMs;
      git.queuedMs += queuedMs;
    }
  },
  gitSpawn: (command) => { for (const { spawns } of usages.map(complete)) spawns[command] = (spawns[command] ?? 0) + 1; },
  leaseWait: (ms) => { for (const usage of usages.map(complete)) usage.leaseMs += ms; },
  snapshot: (ms) => {
    for (const { snapshots } of usages.map(complete)) {
      snapshots.count += 1;
      snapshots.ms += ms;
    }
  },
  objectReads: (count, startedAt = performance.now()) => {
    const reading = usages.map(complete);
    for (const usage of reading) {
      usage.objects.count += count;
      const flight = readsInFlight.get(usage);
      if (flight?.active) flight.active += 1;
      else readsInFlight.set(usage, { active: 1, since: startedAt });
    }
    let finished = false;
    return (endedAt = performance.now()) => {
      if (finished) return;
      finished = true;
      for (const usage of reading) {
        const flight = readsInFlight.get(usage);
        if (!flight) continue;
        flight.active -= 1;
        if (!flight.active) usage.objects.ms += endedAt - flight.since;
      }
    };
  },
});

const operationUsage = {
  /**
   * Starts `operation`, counting what it and everything it starts spends; enclosing tracked operations count it too.
   * `usage` keeps growing until the operation's own work settles, so read it after `completion`.
   */
  track<T>(label: string, operation: () => Promise<T>): { usage: OperationUsage; completion: Promise<T> } {
    const usage: OperationUsage = {
      label, git: { runs: 0, runningMs: 0, queuedMs: 0 }, leaseMs: 0, snapshots: { count: 0, ms: 0 }, objects: { count: 0, ms: 0 }, spawns: {},
    };
    const storage = context();
    return { usage, completion: storage.run([...storage.getStore() ?? [], usage], operation) };
  },

  /** Binds the current operations; call where a wait starts, since whoever ends it may run in another operation's context. */
  capture(): OperationUsageRecorder {
    return recorder(context().getStore() ?? []);
  },

  /** The outermost tracked operation of the current context: the request or job that all of its work belongs to. */
  outermost(): OperationUsage | null {
    return context().getStore()?.[0] ?? null;
  },

  /** Records `operation` as one worktree snapshot of the current operations. */
  async snapshot<T>(operation: () => Promise<T>): Promise<T> {
    const recording = recorder(context().getStore() ?? []);
    const startedAt = performance.now();
    try { return await operation(); }
    finally { recording.snapshot(performance.now() - startedAt); }
  },

  describe: describeUsage,
};

export default operationUsage;
