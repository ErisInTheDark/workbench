/*
 * Exports:
 * - WorkbenchMemoryReporterOptions: memory reads, scheduling, event-loop watching and logging ports.
 * - default WorkbenchMemoryReporter: once started, log one periodic daemon memory breakdown, including process-wide cache
 *   usage, database worker heaps, machine free memory and the interval's longest event-loop delay, and warn whenever one block passes 1s,
 *   with the stack a watchdog caught it running.
 */

import os from "node:os";
import startEventLoopWatch, { type EventLoopWatchOptions } from "workbench-shared/process/event-loop-watch";
import { dim } from "workbench-shared/process/terminal-style";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { readProcessCaches, type ProcessCacheUsage } from "../lib/process-cache-ledger";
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
  watchEventLoop?: EventLoopWatchOptions["watchBlocks"];
  catchStalls?: EventLoopWatchOptions["catchStalls"];
}

const DEFAULT_INTERVAL_MS = 60_000;

function megabytes(bytes: number) {
  return `${Math.round(bytes / 1_048_576)}MB`;
}

function gigabytes(bytes: number) {
  return (bytes / 1_073_741_824).toFixed(1);
}

function heap(value: WorkerHeap | null) {
  return value ? `${Math.round(value.used / 1_048_576)}/${megabytes(value.total)}` : "off";
}

function defaultSchedule(tick: () => void, intervalMs: number) {
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export default class WorkbenchMemoryReporter {
  private timer: { stop(): void } | null = null;
  private loop: ReturnType<typeof startEventLoopWatch> | null = null;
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
    this.loop = startEventLoopWatch({
      processName: "daemon",
      warn: entry => this.options.warn(formatProcessLog(entry)),
      ...this.options.watchEventLoop ? { watchBlocks: this.options.watchEventLoop } : {},
      ...this.options.catchStalls ? { catchStalls: this.options.catchStalls } : {},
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
    void this.loop?.stop();
    this.loop = null;
  }
}
