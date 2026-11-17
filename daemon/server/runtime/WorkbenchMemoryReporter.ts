/*
 * Exports:
 * - WorkbenchMemoryReporterOptions: memory reads, scheduling, event-loop watching and logging ports.
 * - WorkbenchEventLoopWatch: running event-loop watch that reports its interval's longest delay.
 * - WorkbenchLoopIo: completed I/O events and loop turns across one block.
 * - default WorkbenchMemoryReporter: once started, log one periodic daemon memory breakdown, including process-wide cache
 *   usage, database worker heaps, machine free memory and the interval's longest event-loop delay, and warn whenever one block passes 1s,
 *   with the stack a watchdog caught it running.
 */

import os from "node:os";
import { monitorEventLoopDelay, performance, PerformanceObserver } from "node:perf_hooks";
import { dim } from "workbench-shared/process/terminal-style";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { readProcessCaches, type ProcessCacheUsage } from "../lib/process-cache-ledger";
import startLoopStallCatcher, { type WorkbenchLoopStallCatch } from "./WorkbenchLoopStallCatcher";
type WorkerHeap = { used: number; total: number };

export interface WorkbenchMemoryReporterOptions {
  readProcess?: () => Pick<NodeJS.MemoryUsage, "rss" | "heapUsed" | "heapTotal" | "external" | "arrayBuffers">;
  /** The writer and search worker are null when not running; readers lists the open read pool, in pool order. */
  readWorkerHeaps(): Promise<{ writer: WorkerHeap | null; readers: readonly WorkerHeap[]; search: WorkerHeap | null }>;
  /** Process-wide caches' held bytes, so buffer growth can be told apart from caches filling to their budgets. */
  readCaches?: () => readonly ProcessCacheUsage[];
  /** Machine memory, so an incident shows whether RAM ran out rather than leaving it to inference from rss. */
  readSystem?: () => { free: number; total: number };
  log(message: string): void;
  warn(message: string): void;
  intervalMs?: number;
  schedule?: (tick: () => void, intervalMs: number) => { stop(): void };
  /**
   * Starts watching the event loop; `onBlocked` receives each block's length once the loop runs again, and the share of
   * it the loop spent running work rather than waiting in its poll.
   */
  watchEventLoop?: (onBlocked: (blockedMs: number, busyShare: number, io?: WorkbenchLoopIo) => void) => WorkbenchEventLoopWatch;
  /** Starts catching what holds a stalled loop; the default pauses it through its inspector from a watchdog worker. */
  catchStalls?: (report: (caught: WorkbenchLoopStallCatch) => void) => { stop(): unknown };
}

/**
 * libuv's completed I/O events and loop turns across a block (thousands of events in a few turns mean a completion flood),
 * and how much of it V8 spent collecting garbage.
 */
export interface WorkbenchLoopIo {
  events: number;
  iterations: number;
  gcMs: number;
}

export interface WorkbenchEventLoopWatch {
  /** Longest event-loop delay since the previous call, in milliseconds. */
  takeMaxDelayMs(): number;
  stop(): void;
}

const DEFAULT_INTERVAL_MS = 60_000;
/** A single block this long is worth a log line: it is far past any healthy turn and well before the host's silence kill. */
const BLOCK_WARNING_MS = 1_000;
const BLOCK_PROBE_MS = 500;

/**
 * A histogram for the interval maximum plus a probe timer whose lateness measures each individual block. Event-loop
 * utilisation over the late probe tells running work (busy) apart from a loop that sat in its poll and woke late.
 */
function defaultWatchEventLoop(onBlocked: (blockedMs: number, busyShare: number, io?: WorkbenchLoopIo) => void): WorkbenchEventLoopWatch {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let expected = performance.now() + BLOCK_PROBE_MS;
  let utilization = performance.eventLoopUtilization();
  let metrics = performance.nodeTiming.uvMetricsInfo;
  // A long collection stalls whatever frame runs next, so blocks report how much of them was garbage collection.
  let collections: { startedAt: number; durationMs: number }[] = [];
  const gc = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) collections.push({ startedAt: entry.startTime, durationMs: entry.duration });
  });
  gc.observe({ entryTypes: ["gc"] });
  const probe = setInterval(() => {
    const now = performance.now();
    const late = now - expected;
    expected = now + BLOCK_PROBE_MS;
    const since = performance.eventLoopUtilization(utilization);
    utilization = performance.eventLoopUtilization();
    const current = performance.nodeTiming.uvMetricsInfo;
    const io = { events: current.events - metrics.events, iterations: current.loopCount - metrics.loopCount };
    metrics = current;
    const windowStart = now - Math.max(late, 0) - BLOCK_PROBE_MS;
    if (late >= BLOCK_WARNING_MS) {
      // Observer entries from the block are delivered after this timer, in the same loop turn's immediates.
      setImmediate(() => {
        const gcMs = collections.filter(entry => entry.startedAt >= windowStart).reduce((sum, entry) => sum + entry.durationMs, 0);
        onBlocked(late, since.utilization, { ...io, gcMs: Math.round(gcMs) });
      });
    }
    collections = collections.filter(entry => entry.startedAt >= windowStart);
  }, BLOCK_PROBE_MS);
  probe.unref();
  return {
    takeMaxDelayMs: () => {
      const max = histogram.max / 1_000_000;
      histogram.reset();
      return max;
    },
    stop: () => {
      clearInterval(probe);
      gc.disconnect();
      histogram.disable();
    },
  };
}

function megabytes(bytes: number) {
  return `${Math.round(bytes / 1_048_576)}MB`;
}

function gigabytes(bytes: number) {
  return (bytes / 1_073_741_824).toFixed(1);
}

function heap(value: WorkerHeap | null) {
  return value ? `${Math.round(value.used / 1_048_576)}/${megabytes(value.total)}` : "off";
}

/** The stack of whatever holds the loop past the warning threshold, caught by a watchdog worker while it holds it. */
function defaultCatchStalls(report: (caught: WorkbenchLoopStallCatch) => void) {
  return startLoopStallCatcher({ stallMs: BLOCK_WARNING_MS, report });
}

function defaultSchedule(tick: () => void, intervalMs: number) {
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export default class WorkbenchMemoryReporter {
  private timer: { stop(): void } | null = null;
  private loop: WorkbenchEventLoopWatch | null = null;
  private stalls: { stop(): unknown } | null = null;
  private pendingSince: number | null = null;
  private disposed = false;
  private readonly intervalMs: number;

  constructor(private readonly options: WorkbenchMemoryReporterOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /**
   * Begin periodic samples. Owners start this once their runtime is committed: the host's silence watchdog reads any
   * output as liveness, so samples during a stalled startup would keep it from ever recovering the process.
   */
  start() {
    if (this.disposed || this.timer) return;
    this.timer = (this.options.schedule ?? defaultSchedule)(() => { void this.tick(); }, this.intervalMs);
    this.loop = (this.options.watchEventLoop ?? defaultWatchEventLoop)((blockedMs, busyShare, io) => {
      if (!this.disposed) {
        const busy = Math.round(busyShare * 100);
        const events = io ? `, ${io.events} I/O events in ${io.iterations} loop turns, gc ${io.gcMs}ms` : "";
        const cause = io && io.gcMs * 2 >= blockedMs ? "garbage collection held the daemon event loop"
          : busy >= 50 ? "synchronous work held the daemon event loop"
            : "the loop waited in its poll and woke late";
        const detail = `loop busy ${busy}% of it${events}: ${cause}`;
        this.options.warn(formatProcessLog({ source: "LOOP", status: "blocked", elapsedMs: blockedMs, detail }));
      }
    });
    this.stalls = (this.options.catchStalls ?? defaultCatchStalls)((caught) => {
      if (this.disposed) return;
      this.options.warn(caught.kind === "caught"
        ? formatProcessLog({ source: "LOOP", subject: "stall", status: "blocked", elapsedMs: caught.stalledMs, detail: `caught in ${caught.frames.join(" <- ")}` })
        : formatProcessLog({ source: "LOOP", subject: "stall", status: "failed", error: caught.error }));
    });
  }

  async tick() {
    if (this.disposed) return;
    // A sample that outlives its interval means the event loop or the workers stalled.
    if (this.pendingSince !== null) {
      this.options.log(formatProcessLog({ source: "MEM", subject: "sample", status: "pending", elapsedMs: this.intervalMs }));
      return;
    }
    this.pendingSince = Date.now();
    try {
      const memory = (this.options.readProcess ?? process.memoryUsage)();
      const workers = await this.options.readWorkerHeaps();
      if (this.disposed) return;
      const system = (this.options.readSystem ?? (() => ({ free: os.freemem(), total: os.totalmem() })))();
      const loopMax = this.loop ? `, loop max ${Math.round(this.loop.takeMaxDelayMs())}ms` : "";
      const caches = (this.options.readCaches ?? readProcessCaches)();
      const cached = caches.length
        ? `caches ${megabytes(caches.reduce((total, cache) => total + cache.bytes, 0))} of ${megabytes(caches.reduce((total, cache) => total + cache.budget, 0))}: `
          + `${caches.map(cache => `${cache.name} ${megabytes(cache.bytes)}`).join(" ")}, `
        : "";
      this.options.log(
        ` MEM heap ${Math.round(memory.heapUsed / 1_048_576)}/${megabytes(memory.heapTotal)}, rss ${megabytes(memory.rss)}, `
        + `system free ${gigabytes(system.free)}/${Math.round(system.total / 1_073_741_824)}GB `
        + dim(`(external ${megabytes(memory.external)}, array buffers ${megabytes(memory.arrayBuffers)}, ${cached}`
          + `db workers: writer ${heap(workers.writer)}, readers ${workers.readers.length ? workers.readers.map(reader => heap(reader)).join(" ") : "off"}, `
          + `search ${heap(workers.search)}${loopMax})`),
      );
    } catch (error) {
      if (!this.disposed) this.options.warn(formatProcessLog({ source: "MEM", subject: "sample", status: "failed", error }));
    } finally {
      this.pendingSince = null;
    }
  }

  dispose() {
    this.disposed = true;
    this.timer?.stop();
    this.timer = null;
    this.loop?.stop();
    this.loop = null;
    void this.stalls?.stop();
    this.stalls = null;
  }
}
