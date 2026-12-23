/*
 * Exports:
 * - WORKBENCH_RECORDING_COMMANDS: driver commands this module owns.
 * - runDriverRecording: run one DevTools recording command (trace, CPU profile, heap sampling, heap usage, garbage
 *   collection, heap snapshot) against a session's active page and return its raw result.
 * - disposeDriverRecordings: drop a closing session's recording listeners and pollers.
 */
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";

const MAX_TRACE_EVENT_NAMES = 100;
const HEAP_POLL_INTERVAL_MS = 100;
/** One recording state per driver session manager: `{ trace?, profile?, heapSample? }`. */
const recordings = new WeakMap();

export const WORKBENCH_RECORDING_COMMANDS = [
  "workbench.heapGc",
  "workbench.heapSample",
  "workbench.heapSnapshot",
  "workbench.heapUsage",
  "workbench.profile",
  "workbench.trace",
];

function recordingState(manager) {
  let state = recordings.get(manager);
  if (!state) {
    state = {};
    recordings.set(manager, state);
  }
  return state;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sessionForEvents(page) {
  const session = page.mainSession;
  if (!session || typeof session.on !== "function" || typeof session.off !== "function") {
    throw new Error("DevTools event capture is unavailable in this browser driver.");
  }
  return session;
}

async function readHeapUsage(page) {
  const { totalSize, usedSize } = await page.sendCDP("Runtime.getHeapUsage");
  return { totalBytes: totalSize, usedBytes: usedSize };
}

async function collectGarbage(page) {
  const before = await readHeapUsage(page);
  await page.sendCDP("HeapProfiler.enable");
  await page.sendCDP("HeapProfiler.collectGarbage");
  const after = await readHeapUsage(page);
  return { afterBytes: after.usedBytes, beforeBytes: before.usedBytes, totalBytes: after.totalBytes };
}

/**
 * One sequential read loop, so readings never overlap on a busy page. A failed read means the page went away; the
 * loop stops and keeps the failure for the stop report instead of retrying.
 */
function startHeapPoller(page) {
  const heap = { endBytes: null, failure: null, peakBytes: null, startBytes: null };
  const record = (bytes) => {
    heap.startBytes ??= bytes;
    heap.peakBytes = Math.max(heap.peakBytes ?? 0, bytes);
    heap.endBytes = bytes;
  };
  let stopped = false;
  let wake = () => {};
  const pause = () => new Promise((resolve) => {
    const timer = setTimeout(resolve, HEAP_POLL_INTERVAL_MS);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  const loop = (async () => {
    while (!stopped) {
      try {
        record((await readHeapUsage(page)).usedBytes);
      } catch (error) {
        heap.failure = errorMessage(error);
        return;
      }
      if (!stopped) await pause();
    }
  })();
  const halt = () => {
    stopped = true;
    wake();
  };
  return {
    cancel: halt,
    async stop() {
      halt();
      await loop;
      if (!heap.failure) {
        try {
          record((await readHeapUsage(page)).usedBytes);
        } catch (error) {
          heap.failure = errorMessage(error);
        }
      }
      return heap;
    },
  };
}

function formatPeak(heap) {
  return heap.peakBytes === null ? "" : ` Heap peaked at ${Math.round(heap.peakBytes / 1_048_576)} MB before the failure.`;
}

async function runHeapSample(manager, page, { garbage, operation }) {
  const state = recordingState(manager);
  if (operation === "start") {
    if (state.heapSample) throw new Error("Heap sampling is already running for this session.");
    await page.sendCDP("HeapProfiler.enable");
    await page.sendCDP("HeapProfiler.startSampling", {
      includeObjectsCollectedByMajorGC: garbage === true,
      includeObjectsCollectedByMinorGC: garbage === true,
    });
    state.heapSample = { garbage: garbage === true, poller: startHeapPoller(page) };
    return { garbage: garbage === true, sampling: true };
  }
  const sample = state.heapSample;
  if (!sample) throw new Error("No heap sampling is running for this session.");
  delete state.heapSample;
  let profile;
  try {
    ({ profile } = await page.sendCDP("HeapProfiler.stopSampling"));
  } catch (error) {
    const heap = await sample.poller.stop();
    throw new Error(`Heap sampling stop failed: ${errorMessage(error)}.${formatPeak(heap)}`, { cause: error });
  }
  return { garbage: sample.garbage, heap: await sample.poller.stop(), profile };
}

async function runProfile(manager, page, operation) {
  const state = recordingState(manager);
  if (operation === "start") {
    if (state.profile) throw new Error("A CPU profile is already running for this session.");
    await page.sendCDP("Profiler.enable");
    await page.sendCDP("Profiler.start");
    state.profile = { startedAt: Date.now() };
    return { profiling: true };
  }
  const running = state.profile;
  if (!running) throw new Error("No CPU profile is running for this session.");
  delete state.profile;
  const { profile } = await page.sendCDP("Profiler.stop");
  return { durationMs: Date.now() - running.startedAt, profile };
}

/** Chunks stream straight to disk: a large heap's snapshot is longer than one JavaScript string may be. */
async function writeHeapSnapshot(page, targetPath) {
  if (typeof targetPath !== "string" || !path.isAbsolute(targetPath)) {
    throw new Error("Heap snapshot requires an absolute output path.");
  }
  const session = sessionForEvents(page);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const output = createWriteStream(targetPath);
  const written = finished(output);
  let bytes = 0;
  const onChunk = ({ chunk = "" } = {}) => {
    bytes += Buffer.byteLength(chunk);
    output.write(chunk);
  };
  session.on("HeapProfiler.addHeapSnapshotChunk", onChunk);
  try {
    await page.sendCDP("HeapProfiler.enable");
    await page.sendCDP("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
  } finally {
    session.off("HeapProfiler.addHeapSnapshotChunk", onChunk);
    output.end();
    await written;
  }
  return { bytes, path: targetPath };
}

function clearTrace(state, trace) {
  trace.session.off("Tracing.dataCollected", trace.onData);
  if (trace.onComplete) trace.session.off("Tracing.tracingComplete", trace.onComplete);
  if (state.trace === trace) delete state.trace;
}

async function runTrace(manager, page, operation) {
  const state = recordingState(manager);
  if (operation === "start") {
    if (state.trace) throw new Error("A trace is already running for this session.");
    const session = sessionForEvents(page);
    const summary = { eventCount: 0, names: new Map() };
    const onData = ({ value = [] } = {}) => {
      for (const event of value) {
        summary.eventCount += 1;
        const name = typeof event?.name === "string" ? event.name : "unknown";
        if (summary.names.has(name) || summary.names.size < MAX_TRACE_EVENT_NAMES) {
          summary.names.set(name, (summary.names.get(name) ?? 0) + 1);
        }
      }
    };
    session.on("Tracing.dataCollected", onData);
    const trace = { onComplete: null, onData, session, summary };
    state.trace = trace;
    try {
      await page.sendCDP("Tracing.start", {
        categories: "-*,devtools.timeline,disabled-by-default-devtools.timeline.frame,blink.user_timing,loading",
        transferMode: "ReportEvents",
      });
    } catch (error) {
      clearTrace(state, trace);
      throw error;
    }
    return { tracing: true };
  }

  const trace = state.trace;
  if (!trace) throw new Error("No trace is running for this session.");
  const completed = new Promise((resolve) => {
    trace.onComplete = resolve;
    trace.session.on("Tracing.tracingComplete", trace.onComplete);
  });
  try {
    await page.sendCDP("Tracing.end");
    await completed;
    return {
      eventCount: trace.summary.eventCount,
      events: Object.fromEntries([...trace.summary.names.entries()].sort((left, right) => right[1] - left[1])),
      tracing: false,
      truncatedEventNames: trace.summary.names.size >= MAX_TRACE_EVENT_NAMES,
    };
  } finally {
    clearTrace(state, trace);
  }
}

export async function runDriverRecording(manager, page, command, params = {}) {
  switch (command) {
    case "workbench.heapGc": return await collectGarbage(page);
    case "workbench.heapSample": return await runHeapSample(manager, page, params);
    case "workbench.heapSnapshot": return await writeHeapSnapshot(page, params.path);
    case "workbench.heapUsage": return await readHeapUsage(page);
    case "workbench.profile": return await runProfile(manager, page, params.operation);
    case "workbench.trace": return await runTrace(manager, page, params.operation);
    default: throw new Error(`Unsupported recording command: ${command}`);
  }
}

export function disposeDriverRecordings(manager) {
  const state = recordings.get(manager);
  if (!state) return;
  if (state.trace) clearTrace(state, state.trace);
  state.heapSample?.poller.cancel();
  recordings.delete(manager);
}
