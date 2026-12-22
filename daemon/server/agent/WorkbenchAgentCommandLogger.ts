/*
 * Exports:
 * - WorkbenchAgentCommandLogOutcome: terminal command timing outcomes.
 * - WorkbenchAgentCommandLoggerOptions: injectable clock, usage tracking and logging ports.
 * - WorkbenchAgentCommandFailureReader: maps a command result to its failure reason, or null when it succeeded.
 * - default WorkbenchAgentCommandLogger: own pending warnings, terminal timing logs, slow commands' usage breakdown and failure reasons for CLI/MCP commands.
 */

import { formatProcessLog } from "workbench-shared/process/process-log";
import { nextPendingWarningDelay, PENDING_WARNING_THRESHOLD_MS } from "workbench-shared/process/pending-operation-log";
import { isWorkbenchAgentMcpRuntimeReloadInterruption } from "../lib/workbench/commands/workbench-agent-command-definition";
import { WORKBENCH_LONG_WAIT_TOOLS } from "../lib/workbench/commands/long-wait-tools";
import operationUsage, { SLOW_OPERATION_MS, type OperationUsage } from "../lib/operation-usage";

const LOG_OMISSION_LABELS = new Set(["wb shell", "wb rg", "wb request user input", "wb subagent queue"]);

/** Long Waits wait by design: a "pending" warning every 2s is noise, their completion still logs. */
function waitsByDesign(label: string) {
  return WORKBENCH_LONG_WAIT_TOOLS.has(label.replace(/^wb /u, "").replaceAll(" ", "_"));
}

type Timer = ReturnType<typeof setTimeout>;

export type WorkbenchAgentCommandLogOutcome = "cancelled" | "error" | "ok";

export type WorkbenchAgentCommandFailureReader<TValue> = (value: TValue) => Promise<string | null> | string | null;

export interface WorkbenchAgentCommandLoggerOptions {
  cancel?: (timer: Timer) => void;
  now?: () => number;
  pendingThresholdMs?: number;
  schedule?: (callback: () => void, delayMs: number) => Timer;
  track?: UsageTracker;
  writeLine?: (line: string) => void;
}

type UsageTracker = <T>(label: string, operation: () => Promise<T>) => { usage: OperationUsage; completion: Promise<T> };

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export default class WorkbenchAgentCommandLogger {
  private readonly cancel: NonNullable<WorkbenchAgentCommandLoggerOptions["cancel"]>;
  private readonly now: NonNullable<WorkbenchAgentCommandLoggerOptions["now"]>;
  private readonly pendingThresholdMs: number;
  private readonly schedule: NonNullable<WorkbenchAgentCommandLoggerOptions["schedule"]>;
  private readonly track: UsageTracker;
  private readonly writeLine: NonNullable<WorkbenchAgentCommandLoggerOptions["writeLine"]>;

  constructor({
    cancel = clearTimeout,
    now = Date.now,
    pendingThresholdMs = PENDING_WARNING_THRESHOLD_MS,
    schedule = setTimeout,
    track = (label, operation) => operationUsage.track(label, operation),
    writeLine = (line) => process.stdout.write(`${line}\n`),
  }: WorkbenchAgentCommandLoggerOptions = {}) {
    this.cancel = cancel;
    this.now = now;
    this.pendingThresholdMs = pendingThresholdMs;
    this.schedule = schedule;
    this.track = track;
    this.writeLine = writeLine;
  }

  async run<TValue>(
    label: string,
    signal: AbortSignal,
    operation: () => Promise<TValue>,
    readFailure: WorkbenchAgentCommandFailureReader<TValue> = () => null,
  ) {
    const omitted = LOG_OMISSION_LABELS.has(label);
    const startedAt = this.now();
    let timer: Timer | null = null;
    const warn = () => {
      const elapsedMs = this.now() - startedAt;
      this.writeLine(formatProcessLog({ source: "CLI", subject: label, status: "pending", elapsedMs }));
      timer = this.schedule(warn, nextPendingWarningDelay(elapsedMs));
    };
    if (!omitted && !waitsByDesign(label)) {
      timer = this.schedule(warn, this.pendingThresholdMs);
    }
    let outcome: WorkbenchAgentCommandLogOutcome = "error";
    let failure: string | null = null;
    const settle = async () => await operation();
    const tracked = omitted ? { usage: null, completion: settle() } : this.track(label, settle);
    try {
      const value = await tracked.completion;
      const reloadInterrupted = isWorkbenchAgentMcpRuntimeReloadInterruption(signal.reason);
      if (signal.aborted && !reloadInterrupted) {
        outcome = "cancelled";
      } else {
        // A reason that cannot be read must not replace the command's own result.
        failure = await Promise.resolve(value).then(readFailure).catch(describeError);
        outcome = failure === null ? "ok" : "error";
      }
      return value;
    } catch (error) {
      outcome = signal.aborted ? "cancelled" : "error";
      if (outcome === "error") failure = describeError(error);
      throw error;
    } finally {
      if (timer) this.cancel(timer);
      if (
        !omitted && (
          !isWorkbenchAgentMcpRuntimeReloadInterruption(signal.reason)
          || outcome === "ok"
        )
      ) {
        const reason = failure?.trimEnd();
        const elapsedMs = this.now() - startedAt;
        this.writeLine(formatProcessLog({
          source: "CLI", subject: label, status: outcome, elapsedMs,
          ...tracked.usage && elapsedMs >= SLOW_OPERATION_MS ? { detail: operationUsage.describe(tracked.usage) } : {},
          ...reason ? { error: reason } : {},
        }));
      }
    }
  }
}
