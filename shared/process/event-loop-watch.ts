/*
 * Exports:
 * - WorkbenchLoopIo: completed I/O events and loop turns across one block.
 * - WorkbenchEventLoopWatch: running event-loop watch that reports its interval's longest delay.
 * - LOOP_BLOCK_WARNING_MS: how long one block must hold the loop to earn a log line.
 * - watchEventLoop: report each block past the warning threshold with its busy share, I/O and garbage collection.
 * - loopBlockEntry / loopStallEntry: a block, or the stack a watchdog caught holding one, as a log entry naming the process.
 * - EventLoopWatchOptions: process name, warning port and the replaceable block and stall watchers.
 * - default startEventLoopWatch: watch a process's event loop, warning on each block and on the stack holding it; every
 *   process that watches its loop starts it here.
 */
import { monitorEventLoopDelay, performance, PerformanceObserver } from "node:perf_hooks";
import startLoopStallCatcher, { type WorkbenchLoopStallCatch } from "./loop-stall-catcher";
import type { ProcessLogEntry } from "./process-log";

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

/** A single block this long is worth a log line: it is far past any healthy turn and well before the host's silence kill. */
export const LOOP_BLOCK_WARNING_MS = 1_000;
const BLOCK_PROBE_MS = 500;

/**
 * A histogram for the interval maximum plus a probe timer whose lateness measures each individual block. Event-loop
 * utilisation over the late probe tells running work (busy) apart from a loop that sat in its poll and woke late.
 */
export function watchEventLoop(onBlocked: (blockedMs: number, busyShare: number, io?: WorkbenchLoopIo) => void): WorkbenchEventLoopWatch {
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
    if (late >= LOOP_BLOCK_WARNING_MS) {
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

export function loopBlockEntry(processName: string, blockedMs: number, busyShare: number, io?: WorkbenchLoopIo): ProcessLogEntry {
  const busy = Math.round(busyShare * 100);
  const events = io ? `, ${io.events} I/O events in ${io.iterations} loop turns, gc ${io.gcMs}ms` : "";
  const cause = io && io.gcMs * 2 >= blockedMs ? `garbage collection held the ${processName} event loop`
    : busy >= 50 ? `synchronous work held the ${processName} event loop`
      : "the loop waited in its poll and woke late";
  return { source: "LOOP", status: "blocked", elapsedMs: blockedMs, detail: `loop busy ${busy}% of it${events}: ${cause}` };
}

export function loopStallEntry(caught: WorkbenchLoopStallCatch): ProcessLogEntry {
  return caught.kind === "caught"
    ? { source: "LOOP", subject: "stall", status: "blocked", elapsedMs: caught.stalledMs, detail: `caught in ${caught.frames.join(" <- ")}` }
    : { source: "LOOP", subject: "stall", status: "failed", error: caught.error };
}

export interface EventLoopWatchOptions {
  /** Names the process in block causes: "synchronous work held the app event loop". */
  processName: string;
  warn: (entry: ProcessLogEntry) => void;
  /** Measures blocks; `onBlocked` receives each block once the loop runs again. Tests replace it. */
  watchBlocks?: (onBlocked: (blockedMs: number, busyShare: number, io?: WorkbenchLoopIo) => void) => WorkbenchEventLoopWatch;
  /** Catches what holds a stalled loop; the default pauses it through its inspector from a watchdog worker. Tests replace it. */
  catchStalls?: (report: (caught: WorkbenchLoopStallCatch) => void) => { stop(): unknown };
}

function catchStallsByInspector(report: (caught: WorkbenchLoopStallCatch) => void) {
  return startLoopStallCatcher({ stallMs: LOOP_BLOCK_WARNING_MS, report });
}

/** Both halves at once: each block's length and cause once the loop runs again, and the stack a watchdog caught during it. */
export default function startEventLoopWatch({
  processName, warn, watchBlocks = watchEventLoop, catchStalls = catchStallsByInspector,
}: EventLoopWatchOptions) {
  let stopped = false;
  const loop = watchBlocks((blockedMs, busyShare, io) => { if (!stopped) warn(loopBlockEntry(processName, blockedMs, busyShare, io)); });
  const stalls = catchStalls(caught => { if (!stopped) warn(loopStallEntry(caught)); });
  return {
    takeMaxDelayMs: () => loop.takeMaxDelayMs(),
    stop: async () => {
      stopped = true;
      loop.stop();
      await stalls.stop();
    },
  };
}
