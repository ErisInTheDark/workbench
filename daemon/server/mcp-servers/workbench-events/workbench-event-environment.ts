/*
 * Exports:
 * - WorkbenchEventEnvironmentPorts: the thread state, feedback, sandbox and clock owners Workbench's event sources read.
 * - default createWorkbenchEventEnvironment: adapt those owners to what event sources see; a script its signal stopped resolves with
 *   what it printed.
 */
import type { WorkbenchFeedbackChannel } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type {
  WorkbenchFiledFeedback, WorkbenchFiledFeedbackRequest, WorkbenchUntriagedFeedback, WorkbenchUntriagedFeedbackRequest,
} from "../../database/stats/WorkbenchFeedbackRepository";
import { readWorkbenchShellPartialOutput } from "../../exec/workbench-shell-partial-output";
import { waitAbortably } from "../McpEventFeed";
import type { WorkbenchEventEnvironment, WorkbenchEventScriptResult, WorkbenchEventThread } from "./workbench-event-source";

type ThreadEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;

export interface WorkbenchEventEnvironmentPorts {
  /** A thread's project and entry; null once it is gone. */
  thread(threadId: string): Promise<{ projectId: string; entry: ThreadEntry } | null>;
  subscribe(listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void): () => void;
  projectEntries(projectId: string): Promise<readonly WorkbenchThreadSidebarEntry[]>;
  readUntriagedFeedback(request: WorkbenchUntriagedFeedbackRequest): Promise<WorkbenchUntriagedFeedback>;
  readFiledFeedback(request: WorkbenchFiledFeedbackRequest): Promise<WorkbenchFiledFeedback>;
  onFeedbackChanged(listener: () => void): () => void;
  /** This daemon's network identity, naming its own addressed feedback; null without one. */
  daemonId(): string | null;
  runScript(threadId: string, command: string, signal: AbortSignal): Promise<WorkbenchEventScriptResult>;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function eventThread(projectId: string, entry: ThreadEntry): WorkbenchEventThread {
  return { threadId: entry.threadId, projectId, title: entry.title, lifecycle: entry.lifecycle, proposals: entry.gitArc?.proposals ?? [] };
}

export default function createWorkbenchEventEnvironment(ports: WorkbenchEventEnvironmentPorts): WorkbenchEventEnvironment {
  return {
    now: ports.now ?? Date.now,
    wait: ports.wait ?? waitAbortably,
    thread: async threadId => {
      const found = await ports.thread(threadId);
      return found ? eventThread(found.projectId, found.entry) : null;
    },
    threadChanges: listener => ports.subscribe((projectId, entry) => {
      if (entry.entryKind !== "draft") listener(eventThread(projectId, entry));
    }),
    projectThreads: async projectId => (await ports.projectEntries(projectId))
      .flatMap(entry => entry.entryKind === "draft" ? [] : [eventThread(projectId, entry)]),
    untriagedFeedback: async (projectId: string, channel: WorkbenchFeedbackChannel | null) =>
      await ports.readUntriagedFeedback({ projectId, channel, daemonId: ports.daemonId() }),
    filedFeedback: async (projectId, channel, afterId) => await ports.readFiledFeedback({ projectId, channel, afterId }),
    feedbackChanges: listener => ports.onFeedbackChanged(listener),
    runScript: async (threadId, command, signal) => {
      try {
        return await ports.runScript(threadId, command, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        const printed = readWorkbenchShellPartialOutput(error);
        return { exitCode: null, output: [printed?.stdout.trimEnd(), printed?.stderr.trimEnd()].filter(Boolean).join("\n") };
      }
    },
  };
}
