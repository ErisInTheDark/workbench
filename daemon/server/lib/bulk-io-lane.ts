/*
 * Exports:
 * - withBulkIo: runs one unit of bulk thread-pool work (a Git object file read or write with its inflate or deflate, one
 *   stat of a big path list) in a process-wide lane, so bulk work never queues ahead of everything else in the daemon.
 * - BULK_IO_SLOTS: the lane's width.
 */
import operationUsage from "./operation-usage";

/** libuv's default when `UV_THREADPOOL_SIZE` is unset or unusable, and its own upper clamp. */
const DEFAULT_POOL_THREADS = 4;
const MAX_POOL_THREADS = 1_024;

function poolThreads() {
  const configured = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10);
  return Number.isInteger(configured) && configured > 0 ? Math.min(configured, MAX_POOL_THREADS) : DEFAULT_POOL_THREADS;
}

/** Bulk work gains little past a few threads (they mostly wait on the same disk), so a larger pool serves everything else. */
const MAX_BULK_IO_SLOTS = 3;

/**
 * Every async file read and zlib job in the process shares libuv's thread pool, first come first served. A lane narrower
 * than the pool keeps threads free for a message submit's few reads however much Git work waits, and bounds open files as
 * a side effect.
 */
export const BULK_IO_SLOTS = Math.max(1, Math.min(MAX_BULK_IO_SLOTS, poolThreads() - 1));

/** Work outside any tracked operation shares one turn. */
const UNTRACKED = {};

let held = 0;
/** Slots each operation holds right now. */
const holding = new Map<object, number>();
/** Waiters by the operation they belong to, oldest operation first. */
const waiting = new Map<object, Array<() => void>>();

function hold(owner: object, change: number) {
  const count = (holding.get(owner) ?? 0) + change;
  if (count) holding.set(owner, count);
  else holding.delete(owner);
}

/**
 * A freed slot goes to the waiting operation holding the fewest slots, so one walking thousands of objects cannot make
 * another's few reads wait behind it.
 */
function nextWaiter() {
  let chosen: object | null = null;
  for (const owner of waiting.keys()) {
    if (chosen === null || (holding.get(owner) ?? 0) < (holding.get(chosen) ?? 0)) chosen = owner;
  }
  if (chosen === null) return null;
  const queue = waiting.get(chosen)!;
  const next = queue.shift()!;
  if (!queue.length) waiting.delete(chosen);
  return { owner: chosen, next };
}

export async function withBulkIo<T>(work: () => Promise<T>): Promise<T> {
  const owner = operationUsage.outermost() ?? UNTRACKED;
  // A finishing holder hands its slot straight to the next waiter, so the count never overshoots.
  if (held >= BULK_IO_SLOTS) {
    await new Promise<void>(resolve => {
      const queue = waiting.get(owner);
      if (queue) queue.push(resolve);
      else waiting.set(owner, [resolve]);
    });
  } else {
    held += 1;
    hold(owner, 1);
  }
  try {
    return await work();
  } finally {
    hold(owner, -1);
    const waiter = nextWaiter();
    if (waiter) {
      hold(waiter.owner, 1);
      waiter.next();
    } else held -= 1;
  }
}
