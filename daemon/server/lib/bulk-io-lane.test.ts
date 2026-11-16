/*
 * Exports: none. Protect the bulk I/O lane: it leaves at least one pool thread free, and however much work starts
 * together, at most BULK_IO_SLOTS run at once, every one still runs, and a failing one frees its slot.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { BULK_IO_SLOTS, withBulkIo } from "./bulk-io-lane";

test("bulk work runs within a lane narrower than the thread pool, all of it, even when some of it fails", async () => {
  const pool = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10) || 4;
  assert.ok(BULK_IO_SLOTS >= 1 && BULK_IO_SLOTS < Math.max(2, pool), `lane ${BULK_IO_SLOTS} must leave a thread of ${pool} free`);
  let running = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const total = BULK_IO_SLOTS * 5 + 3;
  const results = Array.from({ length: total }, async (_, index) => await withBulkIo(async () => {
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
  assert.equal(peak, BULK_IO_SLOTS);
  assert.equal(outcomes.filter(outcome => outcome === "read").length, total - Math.ceil(total / 5));
});
