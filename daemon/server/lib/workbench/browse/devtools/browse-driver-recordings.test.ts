/*
 * No production exports. Protect the Browse driver's DevTools recording lifecycle: traces summarise and always drop their
 * listeners, heap sampling sends the garbage choice and reports the heap peak even when stop fails, recordings reject
 * double starts and orphan stops, and closing a session drops what it was recording.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { disposeDriverRecordings, runDriverRecording } from "./browse-driver-recordings.mjs";

class FakeCdpSession {
  private readonly handlers = new Map<string, Set<(params?: object) => void>>();

  emit(event: string, params?: object) {
    for (const handler of this.handlers.get(event) ?? []) handler(params);
  }

  listenerCount(event: string) {
    return this.handlers.get(event)?.size ?? 0;
  }

  off(event: string, handler: (params?: object) => void) {
    this.handlers.get(event)?.delete(handler);
  }

  on(event: string, handler: (params?: object) => void) {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler);
    this.handlers.set(event, handlers);
  }
}

type CdpHandler = (method: string, params?: Record<string, unknown>) => object | Promise<object>;

function fakePage(handler: CdpHandler, session = new FakeCdpSession()) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  return {
    calls,
    page: {
      mainSession: session,
      sendCDP: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return await handler(method, params);
      },
    },
    session,
  };
}

test("summarizes traces and removes listeners when stopped", async () => {
  const session = new FakeCdpSession();
  const { page } = fakePage((method) => {
    if (method === "Tracing.end") {
      session.emit("Tracing.dataCollected", { value: [{ name: "Layout" }, { name: "Layout" }, { name: "Paint" }] });
      session.emit("Tracing.tracingComplete");
    }
    return {};
  }, session);
  const manager = {};
  await runDriverRecording(manager, page, "workbench.trace", { operation: "start" });
  assert.deepEqual(await runDriverRecording(manager, page, "workbench.trace", { operation: "stop" }), {
    eventCount: 3,
    events: { Layout: 2, Paint: 1 },
    tracing: false,
    truncatedEventNames: false,
  });
  assert.equal(session.listenerCount("Tracing.dataCollected"), 0);
});

test("removes trace listeners when trace start or completion fails", async () => {
  const failing = (failure: string) => fakePage((method) => {
    if (method === failure) throw new Error(`${failure} failed`);
    return {};
  });
  const ending = failing("Tracing.end");
  const manager = {};
  await runDriverRecording(manager, ending.page, "workbench.trace", { operation: "start" });
  await assert.rejects(runDriverRecording(manager, ending.page, "workbench.trace", { operation: "stop" }), /Tracing\.end failed/u);
  assert.equal(ending.session.listenerCount("Tracing.dataCollected"), 0);
  assert.equal(ending.session.listenerCount("Tracing.tracingComplete"), 0);

  const starting = failing("Tracing.start");
  await assert.rejects(runDriverRecording(manager, starting.page, "workbench.trace", { operation: "start" }), /Tracing\.start failed/u);
  assert.equal(starting.session.listenerCount("Tracing.dataCollected"), 0);
  await assert.rejects(runDriverRecording(manager, starting.page, "workbench.trace", { operation: "stop" }), /No trace is running/u);
});

test("heap sampling counts collected garbage only when asked and reports the heap it saw", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => await new Promise((resolve) => setImmediate(resolve));
  let used = 100;
  const { calls, page } = fakePage((method) => {
    if (method === "Runtime.getHeapUsage") return { totalSize: 1_000, usedSize: used };
    if (method === "HeapProfiler.stopSampling") return { profile: { head: { callFrame: {}, children: [], selfSize: 0 } } };
    return {};
  });
  const manager = {};
  await runDriverRecording(manager, page, "workbench.heapSample", { garbage: true, operation: "start" });
  await assert.rejects(runDriverRecording(manager, page, "workbench.heapSample", { operation: "start" }), /already running/u);
  await settle();
  used = 900;
  context.mock.timers.tick(100);
  await settle();
  used = 200;
  const stopped = await runDriverRecording(manager, page, "workbench.heapSample", { operation: "stop" }) as {
    garbage: boolean;
    heap: { endBytes: number; peakBytes: number; startBytes: number };
  };
  assert.deepEqual(calls.find(({ method }) => method === "HeapProfiler.startSampling")?.params, {
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  assert.equal(stopped.garbage, true);
  assert.deepEqual(
    { end: stopped.heap.endBytes, peak: stopped.heap.peakBytes, start: stopped.heap.startBytes },
    { end: 200, peak: 900, start: 100 },
  );
  await assert.rejects(runDriverRecording(manager, page, "workbench.heapSample", { operation: "stop" }), /No heap sampling is running/u);

  const survivors = fakePage(() => ({ totalSize: 1, usedSize: 1 }));
  const survivorManager = {};
  await runDriverRecording(survivorManager, survivors.page, "workbench.heapSample", { operation: "start" });
  disposeDriverRecordings(survivorManager);
  assert.deepEqual(survivors.calls.find(({ method }) => method === "HeapProfiler.startSampling")?.params, {
    includeObjectsCollectedByMajorGC: false,
    includeObjectsCollectedByMinorGC: false,
  });
});

test("a failed heap sampling stop names the peak and frees the session for a new sample", async () => {
  let crashed = false;
  const { page } = fakePage((method) => {
    if (method === "Runtime.getHeapUsage") {
      if (crashed) throw new Error("Target closed");
      return { totalSize: 4_000_000_000, usedSize: 1_700 * 1_048_576 };
    }
    if (method === "HeapProfiler.stopSampling") throw new Error("Target closed");
    return {};
  });
  const manager = {};
  await runDriverRecording(manager, page, "workbench.heapSample", { garbage: true, operation: "start" });
  crashed = true;
  await assert.rejects(
    runDriverRecording(manager, page, "workbench.heapSample", { operation: "stop" }),
    /Target closed\. Heap peaked at 1700 MB before the failure\./u,
  );
  crashed = false;
  await runDriverRecording(manager, page, "workbench.heapSample", { operation: "start" });
  disposeDriverRecordings(manager);
});

test("CPU profiles reject orphan stops and closing a session drops its recordings", async () => {
  const { page } = fakePage((method) => method === "Profiler.stop" ? { profile: { nodes: [] } } : {});
  const manager = {};
  await assert.rejects(runDriverRecording(manager, page, "workbench.profile", { operation: "stop" }), /No CPU profile is running/u);
  await runDriverRecording(manager, page, "workbench.profile", { operation: "start" });
  await assert.rejects(runDriverRecording(manager, page, "workbench.profile", { operation: "start" }), /already running/u);
  assert.deepEqual((await runDriverRecording(manager, page, "workbench.profile", { operation: "stop" }) as { profile: object }).profile, { nodes: [] });
  await runDriverRecording(manager, page, "workbench.profile", { operation: "start" });
  disposeDriverRecordings(manager);
  await runDriverRecording(manager, page, "workbench.profile", { operation: "start" });
});

test("heap snapshots stream every chunk to the target file and drop their listener", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browse-snapshot-"));
  context.after(async () => await fs.rm(directory, { force: true, recursive: true }));
  const session = new FakeCdpSession();
  const { page } = fakePage((method) => {
    if (method === "HeapProfiler.takeHeapSnapshot") {
      session.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "{\"snap" });
      session.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "shot\":{}}" });
    }
    return {};
  }, session);
  const target = path.join(directory, "nested", "heap.heapsnapshot");
  assert.deepEqual(await runDriverRecording({}, page, "workbench.heapSnapshot", { path: target }), { bytes: 15, path: target });
  assert.equal(await fs.readFile(target, "utf8"), "{\"snapshot\":{}}");
  assert.equal(session.listenerCount("HeapProfiler.addHeapSnapshotChunk"), 0);
  await assert.rejects(runDriverRecording({}, page, "workbench.heapSnapshot", { path: "relative.heapsnapshot" }), /absolute output path/u);
});
