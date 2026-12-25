/*
 * Exports:
 * - No production exports; Node tests cover per-session settling and end-of-request capture replacement.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import BrowseBackgroundTasks, { BrowseRequestCapture } from "./BrowseBackgroundTasks.ts";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function isSettled(promise: Promise<void>) {
  let settled = false;
  void promise.then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  return settled;
}

test("a session settles only after its own running tasks end, even failed ones", async () => {
  const background = new BrowseBackgroundTasks();
  const signal = new AbortController().signal;
  const own = deferred();
  const other = deferred();
  background.track(own.promise, { session: "a", signal });
  background.track(other.promise, { session: "b", signal });

  const settled = background.settled("a");
  assert.equal(await isSettled(settled), false);
  own.reject(new Error("capture failed"));
  assert.equal(await isSettled(settled), true);
});

test("a request captures once, for its last capture-worthy command, and none when aborted", async () => {
  const background = new BrowseBackgroundTasks();
  const events: string[] = [];
  const capture = new BrowseRequestCapture();
  const command = (name: string) => ({
    session: "a",
    take: async () => { events.push(`take ${name}`); },
    skip: () => { events.push(`skip ${name}`); },
  });
  capture.defer(command("open"));
  capture.defer(command("viewport"));
  capture.flush(background, new AbortController().signal);
  await background.settled("a");
  assert.deepEqual(events, ["skip open", "take viewport"]);

  const aborted = new AbortController();
  aborted.abort();
  capture.defer(command("click"));
  capture.flush(background, aborted.signal);
  assert.deepEqual(events.slice(2), ["skip click"]);
});
