/*
 * No production exports. Protects recording into usages an older reload generation created, which lack parts newer
 * code records, and object read time counting overlapping reads once.
 */
import assert from "node:assert/strict";
import test from "node:test";

import operationUsage, { type OperationUsage } from "./operation-usage";

test("recording into a usage an older generation created fills its missing parts instead of throwing", async () => {
  const { usage, completion } = operationUsage.track("older", async () => {
    await Promise.resolve();
    // A usage shaped by code from before object reads were billed.
    delete (usage as Partial<OperationUsage>).objects;
    delete (usage as Partial<OperationUsage>).snapshots;
    const recording = operationUsage.capture();
    recording.objectReads(3, 0)(40);
    recording.snapshot(10);
  });
  await completion;
  assert.deepEqual(usage.objects, { count: 3, ms: 40 });
  assert.deepEqual(usage.snapshots, { count: 1, ms: 10 });

  const older = { label: "older", git: { runs: 1, runningMs: 5, queuedMs: 0 }, leaseMs: 0 } as unknown as OperationUsage;
  assert.equal(operationUsage.describe(older), "git: 1 run, 5ms running, 0ms queued");
});

test("overlapping object reads bill the wall time any of them was in flight, not the sum of their waits", async () => {
  const { usage, completion } = operationUsage.track("reads", async () => {
    const recording = operationUsage.capture();
    const first = recording.objectReads(2, 0);
    const second = recording.objectReads(3, 10);
    first(30);
    second(50);
    recording.objectReads(1, 100)(105);
  });
  await completion;
  assert.deepEqual(usage.objects, { count: 6, ms: 55 });
});
