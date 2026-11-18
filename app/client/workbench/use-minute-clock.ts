/*
 * Exports:
 * - default useMinuteClock: the current time, re-rendering once a minute while any component watches it, so relative
 *   times such as "in 47m" stay honest between data updates.
 */
"use client";

import { useSyncExternalStore } from "react";

const MINUTE_MS = 60_000;

/** One shared timer for every watcher; it runs only while someone watches. */
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let now = Date.now();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const watcher of [...listeners]) watcher();
    }, MINUTE_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size || !timer) return;
    clearInterval(timer);
    timer = null;
  };
}

/** Unwatched, the time catches up on the next read; it moves at most once a minute, so repeated reads agree. */
function read() {
  if (!timer && Date.now() - now >= MINUTE_MS) now = Date.now();
  return now;
}

export default function useMinuteClock() {
  return useSyncExternalStore(subscribe, read, read);
}
