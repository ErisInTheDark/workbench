/*
 * No production exports. Node tests protect arrival-time barriers, FIFO ordering, and generation invalidation.
 */

import assert from "node:assert/strict";
import test from "node:test";

import CodexBridgeTransitionController from "./CodexBridgeTransitionController";

const unexpectedError = (error: unknown) => assert.fail(error instanceof Error ? error : String(error));

test("pre-transition messages drain before replacement and during-transition messages wait", async () => {
  const controller = new CodexBridgeTransitionController();
  const events: string[] = [];
  let releaseFirst!: () => void;
  let resolveFirstStarted!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise<void>((resolve) => { resolveFirstStarted = resolve; });
  void controller.enqueueUpstreamMessage(controller.currentGeneration, async () => {
    events.push("old:start");
    resolveFirstStarted();
    await firstGate;
    events.push("old:end");
  }, unexpectedError);

  const transition = controller.runTransition(async () => {
    events.push("replace");
  });
  void controller.enqueueUpstreamMessage(controller.currentGeneration, () => {
    events.push("new");
  }, unexpectedError);
  await firstStarted;
  assert.deepEqual(events, ["old:start"]);
  releaseFirst();
  await transition;
  await controller.waitForIdle();
  assert.deepEqual(events, ["old:start", "old:end", "replace", "new"]);
});

test("hard transition invalidates queued old-generation messages", async () => {
  const controller = new CodexBridgeTransitionController();
  const events: string[] = [];
  void controller.enqueueUpstreamMessage(controller.currentGeneration, () => { events.push("stale"); }, unexpectedError);
  await controller.runTransition(() => { events.push("replace"); }, { drain: false, invalidateGeneration: true });
  await controller.waitForIdle();
  assert.deepEqual(events, ["replace"]);
});
