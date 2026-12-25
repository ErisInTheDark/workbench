/*
 * Exports:
 * - PendingOperationLogOptions: the operation's log source and subject, the log port, and injectable clock and timer.
 * - PENDING_WARNING_THRESHOLD_MS/nextPendingWarningDelay: when still-running work first says so, and how long until it
 *   says so again; every pending warning in the daemon and app follows this schedule.
 * - default startPendingLog: log an operation still running after 2s, again on the pending schedule, and how long it took
 *   once one of those lines was written; operations that finish sooner log nothing.
 */
import type { ProcessLogEntry, ProcessLogSource } from "./process-log";

export const PENDING_WARNING_THRESHOLD_MS = 2_000;
const MAX_PENDING_WARNING_INTERVAL_MS = 60_000;

/**
 * Warnings double their spacing (2s, 4s, 8s ... then each minute): a stuck operation stays visible without a line every
 * 2s for as long as it runs.
 */
export function nextPendingWarningDelay(elapsedMs: number) {
  return Math.min(Math.max(elapsedMs, PENDING_WARNING_THRESHOLD_MS), MAX_PENDING_WARNING_INTERVAL_MS);
}

export interface PendingOperationLogOptions {
  source: ProcessLogSource;
  subject: string;
  log: (entry: ProcessLogEntry) => void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => { clear(): void };
}

function defaultSetTimer(callback: () => void, delayMs: number) {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return { clear: () => clearTimeout(timer) };
}

export default function startPendingLog({ source, subject, log, now = Date.now, setTimer = defaultSetTimer }: PendingOperationLogOptions) {
  const startedAt = now();
  let pending = false;
  let finished = false;
  let timer: { clear(): void } | null = null;
  const wait = (delayMs: number) => {
    timer = setTimer(() => {
      if (finished) return;
      pending = true;
      const elapsedMs = now() - startedAt;
      log({ source, subject, status: "pending", elapsedMs });
      wait(nextPendingWarningDelay(elapsedMs));
    }, delayMs);
  };
  wait(PENDING_WARNING_THRESHOLD_MS);
  return {
    finish(status: "ok" | "failed") {
      if (finished) return;
      finished = true;
      timer?.clear();
      if (pending) log({ source, subject, status, elapsedMs: now() - startedAt });
    },
  };
}
