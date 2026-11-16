/*
 * Exports:
 * - withObjectFileSlot: runs one loose object file's open-to-close under a process-wide bound, so bulk reads and writes
 *   of thousands of loose objects (a big tree rewrite, maintenance checking a sweep batch) never exhaust file handles.
 * - OBJECT_FILE_SLOTS: that bound.
 */
export const OBJECT_FILE_SLOTS = 64;

let held = 0;
const waiting: Array<() => void> = [];

export async function withObjectFileSlot<T>(work: () => Promise<T>): Promise<T> {
  // A finishing holder hands its slot straight to the next waiter, so the count never overshoots.
  if (held >= OBJECT_FILE_SLOTS) await new Promise<void>(resolve => waiting.push(resolve));
  else held += 1;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else held -= 1;
  }
}
