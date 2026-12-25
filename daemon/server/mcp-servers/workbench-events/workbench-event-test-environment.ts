/*
 * Exports:
 * - createTestEventEnvironment: a Workbench event environment driven by hand: a clock with timers, threads, untriaged and filed
 *   feedback, and scripts.
 * - settleEvents: let queued promise work run.
 * - recordEventStream: start one source stream with a listener that records what it reports.
 */
import type { WorkbenchFiledFeedbackReport, WorkbenchUntriagedFeedback } from "../../database/stats/WorkbenchFeedbackRepository";
import type { McpEventOccurrence } from "../mcp-events-protocol";
import type {
  WorkbenchEventEnvironment, WorkbenchEventScriptResult, WorkbenchEventSource, WorkbenchEventThread,
} from "./workbench-event-source";

export function createTestEventEnvironment() {
  let now = Date.parse("2026-11-14T00:00:00.000Z");
  const timers = new Set<{ at: number; resolve(): void }>();
  const threads = new Map<string, WorkbenchEventThread>();
  const threadListeners = new Set<(thread: WorkbenchEventThread) => void>();
  const feedbackListeners = new Set<() => void>();
  let feedback: WorkbenchUntriagedFeedback = { total: 0, count: 0, reports: [] };
  const filed: WorkbenchFiledFeedbackReport[] = [];
  const scripts: Array<(signal: AbortSignal) => Promise<WorkbenchEventScriptResult>> = [];
  const scriptRuns: { threadId: string; command: string }[] = [];
  const environment: WorkbenchEventEnvironment = {
    now: () => now,
    wait: (ms, signal) => new Promise<void>((resolve, reject) => {
      const timer = { at: now + ms, resolve: () => { timers.delete(timer); resolve(); } };
      timers.add(timer);
      signal.addEventListener("abort", () => { timers.delete(timer); reject(signal.reason); }, { once: true });
    }),
    thread: async threadId => threads.get(threadId) ?? null,
    threadChanges: listener => { threadListeners.add(listener); return () => { threadListeners.delete(listener); }; },
    projectThreads: async projectId => [...threads.values()].filter(thread => thread.projectId === projectId),
    untriagedFeedback: async () => feedback,
    filedFeedback: async (_projectId, _channel, afterId) => {
      const latestId = filed.at(-1)?.id ?? null;
      return afterId === null
        ? { latestId, reports: [] }
        : { latestId: Math.max(latestId ?? afterId, afterId), reports: filed.filter(report => report.id > afterId) };
    },
    feedbackChanges: listener => { feedbackListeners.add(listener); return () => { feedbackListeners.delete(listener); }; },
    runScript: async (threadId, command, signal) => {
      scriptRuns.push({ threadId, command });
      const next = scripts.shift();
      if (!next) throw new Error("No script outcome queued.");
      return await next(signal);
    },
  };
  return {
    environment, scriptRuns,
    /** Move the clock on, firing every timer now due. */
    advance: (ms: number) => {
      now += ms;
      for (const timer of [...timers]) if (timer.at <= now) timer.resolve();
    },
    /** Pending timers' delays from now, for asserting how far a source waits. */
    pendingDelays: () => [...timers].map(timer => timer.at - now),
    setThread: (thread: WorkbenchEventThread, announce = true) => {
      threads.set(thread.threadId, thread);
      if (announce) for (const listener of [...threadListeners]) listener(thread);
    },
    setFeedback: (next: WorkbenchUntriagedFeedback) => {
      feedback = next;
      for (const listener of [...feedbackListeners]) listener();
    },
    /** File a report (ids must ascend, as the repository's do) without announcing it, or announcing it as a feedback write. */
    fileFeedback: (report: WorkbenchFiledFeedbackReport, announce = true) => {
      filed.push(report);
      if (announce) for (const listener of [...feedbackListeners]) listener();
    },
    /** Queue the next run's outcome; it gets the run's signal, which a timeout or stop aborts. */
    queueScript: (outcome: (signal: AbortSignal) => Promise<WorkbenchEventScriptResult>) => { scripts.push(outcome); },
  };
}

export const settleEvents = async () => { for (let round = 0; round < 20; round += 1) await new Promise(resolve => setImmediate(resolve)); };

export function recordEventStream(
  source: WorkbenchEventSource, args: Record<string, unknown>, environment: WorkbenchEventEnvironment,
  { projectId = "project-a", cursor = null }: { projectId?: string | null; cursor?: string | null } = {},
) {
  const lifetime = new AbortController();
  const events: McpEventOccurrence[] = [];
  const cursors: (string | null)[] = [];
  let active = false;
  const done = source.stream(args, {
    projectId, cursor, signal: lifetime.signal,
    listener: {
      active: state => { active = true; cursors.push(state.cursor); },
      event: occurrence => { events.push(occurrence); cursors.push(occurrence.cursor); },
      heartbeat: next => { cursors.push(next); },
      error: message => { throw new Error(message); },
    },
  }, environment);
  // Ending is asserted through `done`; an unawaited rejection must not fail the run.
  done.catch(() => undefined);
  return { events, cursors, done, stop: () => lifetime.abort(), isActive: () => active };
}
