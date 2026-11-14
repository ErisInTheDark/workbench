/*
 * No production exports. Protects recording into usages an older reload generation created, which lack parts newer
 * code records.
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
    recording.objectRead(3, 40);
    recording.snapshot(10);
  });
  await completion;
  assert.deepEqual(usage.objects, { count: 3, ms: 40 });
  assert.deepEqual(usage.snapshots, { count: 1, ms: 10 });

  const older = { label: "older", git: { runs: 1, runningMs: 5, queuedMs: 0 }, leaseMs: 0 } as unknown as OperationUsage;
  assert.equal(operationUsage.describe(older), "git: 1 run, 5ms running, 0ms queued");
});
