/* No exports. Protect slow-operation logging: still-running work says so at backing-off intervals capped at a minute, and only it reports its total. */
import assert from "node:assert/strict";
import test from "node:test";

import type { ProcessLogEntry } from "./process-log";
import startPendingLog from "./pending-operation-log";

/** A clock and timers that only move when the test advances them. */
function fakeTime() {
  let time = 0;
  let timers: { at: number; callback: () => void; cleared: boolean }[] = [];
  return {
    now: () => time,
    setTimer: (callback: () => void, delayMs: number) => {
      const timer = { at: time + delayMs, callback, cleared: false };
      timers.push(timer);
      return { clear: () => { timer.cleared = true; } };
    },
    advance(ms: number) {
      const until = time + ms;
      for (let next = timers.find(timer => !timer.cleared && timer.at <= until); next; next = timers.find(timer => !timer.cleared && timer.at <= until)) {
        time = next.at;
        next.cleared = true;
        next.callback();
      }
      timers = timers.filter(timer => !timer.cleared);
      time = until;
    },
  };
}

test("an operation still running logs pending at doubling intervals, then its total; a fast one logs nothing", () => {
  const clock = fakeTime();
  const lines: ProcessLogEntry[] = [];
  const watch = (subject: string) => startPendingLog({ source: "WS", subject, log: entry => lines.push(entry), ...clock });

  const fast = watch("fast");
  clock.advance(1_999);
  fast.finish("ok");
  clock.advance(10_000);
  assert.equal(lines.length, 0, "an operation that finished before the threshold logged");

  const slow = watch("slow");
  clock.advance(20_000);
  slow.finish("failed");
  slow.finish("ok");
  clock.advance(10_000);
  assert.deepEqual(lines.map(entry => [entry.subject, entry.status, entry.elapsedMs]), [
    ["slow", "pending", 2_000],
    ["slow", "pending", 4_000],
    ["slow", "pending", 8_000],
    ["slow", "pending", 16_000],
    ["slow", "failed", 20_000],
  ]);
});

test("a stuck operation keeps saying so once a minute", () => {
  const clock = fakeTime();
  const lines: ProcessLogEntry[] = [];
  startPendingLog({ source: "WS", subject: "stuck", log: entry => lines.push(entry), ...clock });
  clock.advance(5 * 60_000);
  const elapsed = lines.map(entry => entry.elapsedMs);
  assert.deepEqual(elapsed.slice(0, 6), [2_000, 4_000, 8_000, 16_000, 32_000, 64_000]);
  assert.deepEqual(elapsed.slice(6), [124_000, 184_000, 244_000]);
});
