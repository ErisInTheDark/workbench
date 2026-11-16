/*
 * Exports:
 * - default withSlowPhaseLog: run an operation with a phase clock, and log one line naming each phase's share when it ran slow.
 */
import { logProcess, type ProcessLogPort, type ProcessLogSource } from "workbench-shared/process/process-log";

const DEFAULT_SLOW_MS = 1_000;

/**
 * `run` calls `mark(phase)` as each step finishes; a run past `slowMs` logs `<subject> slow in Xs (phase Nms, …)`, so the
 * wait a user felt names the step that held it. Failures log too, with whatever phases finished.
 */
export default async function withSlowPhaseLog<T>(
  report: { source: ProcessLogSource; subject: string; log?: ProcessLogPort; slowMs?: number },
  run: (mark: (phase: string) => void) => Promise<T>,
) {
  const started = performance.now();
  let last = started;
  const phases: string[] = [];
  const mark = (phase: string) => {
    const now = performance.now();
    phases.push(`${phase} ${Math.round(now - last)}ms`);
    last = now;
  };
  try {
    return await run(mark);
  } finally {
    const total = Math.round(performance.now() - started);
    if (total >= (report.slowMs ?? DEFAULT_SLOW_MS)) {
      (report.log ?? logProcess)({
        source: report.source, subject: report.subject, status: "slow", elapsedMs: total,
        detail: phases.join(", ") || "no phase finished",
      });
    }
  }
}
