/*
 * No production exports. Protect CPU profile attribution: self time goes to the sampled leaf, inclusive time to each
 * distinct frame on its stack once (recursion included), and pseudo-frames stay out of the frame rankings. Worker loop
 * shares cover only the window, from a late worker's own start, and count workers that left.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventLoopUtilization } from "node:perf_hooks";
import { summarizeCpuProfile, workerLoopProbe, type LoopWorker } from "./cpu-profile";
import type { CpuProfile } from "./cpu-profile-exchange";

const SOURCE = "file:///C:/git/web/workbench/daemon/server/lib/git.ts";
const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber });

test("samples charge their leaf and each distinct ancestor once, even through recursion", () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 5, 6] },
      { id: 2, callFrame: frame("poll", SOURCE, 9), children: [3] },
      { id: 3, callFrame: frame("walk", SOURCE, 19), children: [4] },
      { id: 4, callFrame: frame("walk", SOURCE, 19) },
      { id: 5, callFrame: frame("(idle)") },
      { id: 6, callFrame: frame("(garbage collector)") },
    ],
    // A sample lasts until the next one, so the last sample carries no time.
    samples: [3, 4, 2, 5, 6, 4],
    timeDeltas: [999, 100, 200, 300, 400, 500],
  };

  const summary = summarizeCpuProfile(profile);

  assert.equal(summary.totalUs, 1_500);
  assert.equal(summary.idleUs, 400);
  assert.equal(summary.gcUs, 500);
  assert.deepEqual(new Map(summary.self), new Map([
    ["walk daemon/server/lib/git.ts:20", 300],
    ["poll daemon/server/lib/git.ts:10", 300],
  ]));
  assert.deepEqual(summary.inclusive, [
    ["poll daemon/server/lib/git.ts:10", 600],
    ["walk daemon/server/lib/git.ts:20", 300],
  ]);
});

/** A worker whose loop totals since its start are set by the test, read like Node's `eventLoopUtilization`. */
function fakeWorker(name: string) {
  const totals = { active: 0, idle: 0 };
  const read = (since?: EventLoopUtilization): EventLoopUtilization => {
    const active = totals.active - (since?.active ?? 0);
    const idle = totals.idle - (since?.idle ?? 0);
    return { active, idle, utilization: active / (active + idle) };
  };
  return { totals, entry: { name, worker: { performance: { eventLoopUtilization: read } } } satisfies LoopWorker };
}

test("worker loop shares cover the window, from a late worker's start, and count workers that left", () => {
  const writer = fakeWorker("writer");
  const leaving = fakeWorker("leaving");
  const late = fakeWorker("late");
  writer.totals.active = 5_000;
  writer.totals.idle = 5_000;
  let listed = [writer.entry, leaving.entry];
  const finish = workerLoopProbe(() => listed)();

  writer.totals.active += 750;
  writer.totals.idle += 250;
  late.totals.active = 100;
  late.totals.idle = 900;
  listed = [writer.entry, late.entry];

  assert.deepEqual(finish(), [
    "worker loops (busy share of their window):",
    "   75.0%     750ms writer",
    "   10.0%     100ms late (started during sample)",
    "  1 worker exited during the sample",
  ]);
});
