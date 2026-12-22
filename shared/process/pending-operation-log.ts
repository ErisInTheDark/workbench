/*
 * Exports:
 * - PendingOperationLogOptions: the operation's log source and subject, the log port, and injectable clock and timer.
 * - default startPendingLog: log an operation still running after 2s, again every 2s, and how long it took once one of
 *   those lines was written; operations that finish sooner log nothing.
 */
import type { ProcessLogEntry, ProcessLogSource } from "./process-log";

export interface PendingOperationLogOptions {
  source: ProcessLogSource;
  subject: string;
  log(entry: ProcessLogEntry): void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => { clear(): void };
}

const PENDING_THRESHOLD_MS = 2_000;
const PENDING_INTERVAL_MS = 2_000;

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
      log({ source, subject, status: "pending", elapsedMs: now() - startedAt });
      wait(PENDING_INTERVAL_MS);
    }, delayMs);
  };
  wait(PENDING_THRESHOLD_MS);
  return {
    finish(status: "ok" | "failed") {
      if (finished) return;
      finished = true;
      timer?.clear();
      if (pending) log({ source, subject, status, elapsedMs: now() - startedAt });
    },
  };
}
