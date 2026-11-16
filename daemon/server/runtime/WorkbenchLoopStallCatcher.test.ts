/* Exports: none. Protect the stall catcher: a main thread held by synchronous JS is paused and named by its own frames. */
import assert from "node:assert/strict";
import { test } from "node:test";

import startLoopStallCatcher, { type WorkbenchLoopStallCatch } from "./WorkbenchLoopStallCatcher";

function deliberatelyStallTheLoop(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* hold the event loop */ }
}

test("a synchronous stall is caught inside the function holding the loop", async () => {
  let resolveCaught!: (caught: WorkbenchLoopStallCatch) => void;
  const caught = new Promise<WorkbenchLoopStallCatch>(resolve => { resolveCaught = resolve; });
  const catcher = startLoopStallCatcher({ stallMs: 300, report: resolveCaught });
  try {
    // Let the worker start and see a few heartbeats before the stall.
    await new Promise(resolve => setTimeout(resolve, 600));
    deliberatelyStallTheLoop(2_000);
    const result = await caught;
    assert.equal(result.kind, "caught", JSON.stringify(result));
    if (result.kind === "caught") {
      assert.match(result.frames[0] ?? "", /deliberatelyStallTheLoop daemon\/server\/runtime\/WorkbenchLoopStallCatcher\.test\.ts:\d+/u, result.frames.join("\n"));
      assert.ok(result.stalledMs >= 300);
    }
  } finally {
    await catcher.stop();
  }
});
