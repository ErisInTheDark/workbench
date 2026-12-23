/*
 * Exports:
 * - No production exports; Node tests prove abandoned work never becomes an unhandled rejection.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { captureUnhandledRejections } from "../../test/capture-unhandled-rejections.mts";
import { abandonOnAbort } from "./abandon-on-abort";

function failLater() {
  let fail!: (error: Error) => void;
  const work = new Promise<never>((_resolve, reject) => { fail = reject; });
  return { fail, work };
}

test("an already-aborted wait rejects with its reason and still observes the work it abandons", async (context) => {
  const rejections = captureUnhandledRejections(context);
  const { fail, work } = failLater();
  const controller = new AbortController();
  controller.abort(new Error("caller gone"));

  await assert.rejects(abandonOnAbort(work, controller.signal), /caller gone/u);
  fail(new Error("work failed after abandonment"));
  assert.deepEqual(await rejections.settled(), []);
});

test("a wait aborted mid-flight rejects with its reason and still observes the work it abandons", async (context) => {
  const rejections = captureUnhandledRejections(context);
  const { fail, work } = failLater();
  const controller = new AbortController();
  const waiting = abandonOnAbort(work, controller.signal);
  controller.abort(new Error("caller gone"));

  await assert.rejects(waiting, /caller gone/u);
  fail(new Error("work failed after abandonment"));
  assert.deepEqual(await rejections.settled(), []);
});
