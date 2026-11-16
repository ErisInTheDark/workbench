/*
 * Exports: none. Protect the loose object file bound: however many reads and writes start together, at most
 * OBJECT_FILE_SLOTS run at once, every one still runs, and a failing one frees its slot.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { OBJECT_FILE_SLOTS, withObjectFileSlot } from "./git-object-file-slots";

test("bulk object file work runs within the bound, all of it, even when some of it fails", async () => {
  let running = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const total = OBJECT_FILE_SLOTS * 3;
  const results = Array.from({ length: total }, async (_, index) => await withObjectFileSlot(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise<void>(resolve => releases.push(resolve));
    running -= 1;
    if (index % 5 === 0) throw new Error("unreadable");
    return index;
  }).then(() => "read", () => "failed"));
  // Release holders as they arrive, so queued work proceeds through freed slots.
  while (releases.length || running) {
    await new Promise<void>(resolve => setImmediate(resolve));
    releases.splice(0).forEach(release => release());
  }
  const outcomes = await Promise.all(results);
  assert.equal(peak, OBJECT_FILE_SLOTS);
  assert.equal(outcomes.filter(outcome => outcome === "read").length, total - Math.ceil(total / 5));
});
