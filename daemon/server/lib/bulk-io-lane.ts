/*
 * Exports:
 * - withBulkIo: runs one unit of bulk thread-pool work (a Git object file read or write with its inflate or deflate, one
 *   stat of a big path list) in a process-wide lane, so bulk work never queues ahead of everything else in the daemon.
 * - BULK_IO_SLOTS: the lane's width.
 */

/** libuv's default when `UV_THREADPOOL_SIZE` is unset or unusable, and its own upper clamp. */
const DEFAULT_POOL_THREADS = 4;
const MAX_POOL_THREADS = 1_024;

function poolThreads() {
  const configured = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10);
  return Number.isInteger(configured) && configured > 0 ? Math.min(configured, MAX_POOL_THREADS) : DEFAULT_POOL_THREADS;
}

/**
 * Every async file read and zlib job in the process shares libuv's small thread pool, first come first served. A lane
 * one thread narrower than the pool keeps a thread free for a message submit's few reads however much Git work waits,
 * and bounds open files as a side effect.
 */
export const BULK_IO_SLOTS = Math.max(1, poolThreads() - 1);

let held = 0;
const waiting: Array<() => void> = [];

export async function withBulkIo<T>(work: () => Promise<T>): Promise<T> {
  // A finishing holder hands its slot straight to the next waiter, so the count never overshoots.
  if (held >= BULK_IO_SLOTS) await new Promise<void>(resolve => waiting.push(resolve));
  else held += 1;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else held -= 1;
  }
}
