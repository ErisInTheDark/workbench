/*
 * No production exports. Protects the ambient canvas staying visible when its worker cannot run.
 */
import assert from "node:assert/strict";
import test from "node:test";
import AmbientCanvasWorkerClient, { type AmbientCanvasWorker } from "./AmbientCanvasWorkerClient";
import type { AmbientCanvasSettings } from "./AmbientCanvasScene";

const settings: AmbientCanvasSettings = {
  colors: ["#ffffff"],
  density: "backdrop",
  moving: true,
  seed: 0,
  size: { height: 10, pixelRatio: 1, width: 10 },
  variant: "winter",
};

function fakeWorker() {
  const worker: AmbientCanvasWorker & { terminated: boolean } = {
    onerror: null,
    postMessage: () => undefined,
    terminate: () => { worker.terminated = true; },
    terminated: false,
  };
  return worker;
}

const transferableCanvas = () => ({ transferControlToOffscreen: () => ({}) as OffscreenCanvas });

test("a failed worker hands live canvases back to the main thread and later canvases skip it", () => {
  const workers: ReturnType<typeof fakeWorker>[] = [];
  const client = new AmbientCanvasWorkerClient(() => {
    const worker = fakeWorker();
    workers.push(worker);
    return worker;
  });
  const failed: string[] = [];

  assert.ok(client.attach(transferableCanvas(), settings, () => failed.push("backdrop")));
  const swatch = client.attach(transferableCanvas(), settings, () => failed.push("swatch"));
  assert.ok(swatch);
  swatch.dispose();
  assert.ok(client.attach(transferableCanvas(), settings, () => failed.push("opener")));

  // Node has no ErrorEvent; the client only cancels the event's default report.
  workers[0].onerror?.(new Event("error") as ErrorEvent);

  assert.deepEqual(failed, ["backdrop", "opener"]);
  assert.equal(workers[0].terminated, true);
  assert.equal(client.attach(transferableCanvas(), settings, () => failed.push("late")), null);
  assert.equal(workers.length, 1);
});

test("canvases that cannot transfer render on the main thread without starting a worker", () => {
  let created = 0;
  const client = new AmbientCanvasWorkerClient(() => {
    created += 1;
    return fakeWorker();
  });

  assert.equal(client.attach({}, settings, () => undefined), null);
  assert.equal(created, 0);
});
