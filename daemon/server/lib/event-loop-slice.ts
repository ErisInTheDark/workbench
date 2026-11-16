/*
 * Exports:
 * - yieldEventLoopSlice: hand the event loop back for one turn once the current synchronous slice passes its budget.
 */
import { setImmediate as nextTurn } from "node:timers/promises";

/** Synchronous work a loop may run before handing the event loop back. */
const SLICE_BUDGET_MS = 16;
let sliceStartedAt = performance.now();

/**
 * Awaiting already-settled promises only drains microtasks, so a loop over thousands of cached or synchronously read
 * items never lets timers, I/O or other requests in. Loops whose size grows with history call this per item.
 */
export async function yieldEventLoopSlice() {
  if (performance.now() - sliceStartedAt < SLICE_BUDGET_MS) return;
  await nextTurn();
  sliceStartedAt = performance.now();
}
