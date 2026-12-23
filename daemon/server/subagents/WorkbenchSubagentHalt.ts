/*
 * Exports:
 * - SubagentHaltCause: why a thread's subagents stop with it: the user or its parent stopped it, it ran out of usage, or a thread
 *   above it stopped.
 * - SubagentStopCause: the halt causes that stop the thread itself.
 * - WorkbenchSubagentHaltPorts: relationship, lifecycle, listening, stop, remote halt and next-input notice ports.
 * - default WorkbenchSubagentHalt: when a thread stops or runs out of usage, stop its working, auto-resuming or listening
 *   descendants (user-locked ones excepted), looking through idle children for working grandchildren, and tell each parent at its
 *   next input which of its children stopped.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { getWorkbenchAutoResumeCause, type WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";

export type SubagentHaltCause = "userStopped" | "parentStopped" | "outOfUsage" | "ancestorStopped";
/** Who stopped a thread, so the notice its own halt leaves names why. */
export type SubagentStopCause = Exclude<SubagentHaltCause, "outOfUsage">;

const CAUSE_TEXT: Record<SubagentHaltCause, string> = {
  userStopped: "The user stopped this thread",
  parentStopped: "Your parent stopped this thread",
  outOfUsage: "This thread ran out of usage",
  ancestorStopped: "A thread above this one stopped",
};

export interface WorkbenchSubagentHaltPorts {
  /** The thread's direct children in this daemon's records, settled or not. */
  children(parentThreadId: WorkbenchThreadId): Promise<readonly WorkbenchSubagentRelationship[]>;
  entry(threadId: WorkbenchThreadId): Promise<WorkbenchThreadSidebarEntry | null>;
  /** Whether the thread holds MCP event subscriptions, so events would start its turns. */
  listening(threadId: WorkbenchThreadId): boolean;
  /** Stop a thread on this daemon; its own stop halts its children in turn. */
  stop(threadId: WorkbenchThreadId): Promise<void>;
  /** Halt children recorded in other folders or on other daemons; resolves the ones their daemons stopped. */
  haltRemote(parentThreadId: WorkbenchThreadId, children: readonly WorkbenchSubagentRelationship[]): Promise<readonly WorkbenchThreadId[]>;
  /** Tell a thread something at its next input, without starting a turn. */
  notify(threadId: WorkbenchThreadId, text: string): Promise<void>;
  log: ProcessLogPort;
}

/** Working, armed to auto resume, or listening: left alone, it would run again without its parent. */
function wouldRun({ lifecycle }: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>, listening: boolean) {
  if (lifecycle.kind === "working" || getWorkbenchAutoResumeCause(lifecycle)) return true;
  // A question waiting on the parent costs nothing, and stopping would dismiss it.
  const waitsOnParent = lifecycle.kind === "needsAttention" && lifecycle.reason === "pendingInput";
  return listening && lifecycle.kind !== "stopped" && !waitsOnParent;
}

function notice(cause: SubagentHaltCause, names: readonly string[]) {
  return `Notice: ${CAUSE_TEXT[cause]}, so Workbench stopped these subagents of this thread: ${names.join(", ")}. `
    + "They stay stopped until you message them; message them to get them moving again if required.";
}

export default class WorkbenchSubagentHalt {
  constructor(private readonly ports: WorkbenchSubagentHaltPorts) {}

  /** Halts the thread's unsettled children wherever they live, then notes the ones that stopped for its next input. Never throws. */
  async haltChildren(parentThreadId: WorkbenchThreadId, cause: SubagentHaltCause) {
    const failed = (error: unknown) => this.ports.log({ source: "SUBAGENT", subject: `${parentThreadId} subagent halt`, status: "failed", error });
    try {
      const children = await this.ports.children(parentThreadId);
      const stopped = new Set(await this.haltThreads(children.filter(child => !child.location).map(child => child.threadId)));
      const remote = children.filter(child => child.location && child.location.settledAt === null);
      if (remote.length) {
        // Children elsewhere failing to halt must not hide the ones here that already stopped.
        for (const threadId of await this.ports.haltRemote(parentThreadId, remote).catch((error: unknown) => { failed(error); return []; })) {
          stopped.add(threadId);
        }
      }
      const names = children.filter(child => stopped.has(child.threadId)).map(child => child.name);
      if (names.length) await this.ports.notify(parentThreadId, notice(cause, names));
    } catch (error) {
      failed(error);
    }
  }

  /**
   * Stops each of these subagents on this daemon that would run again, which halts its own children; an idle one stays as it is
   * while its children are halted. Resolves the ones it stopped; one failing never keeps the rest running.
   */
  async haltThreads(threadIds: readonly WorkbenchThreadId[]) {
    const stopped: WorkbenchThreadId[] = [];
    for (const threadId of threadIds) {
      try {
        const entry = await this.ports.entry(threadId);
        // Settled children are done, and forwarded ones work for the user.
        if (entry?.entryKind !== "subagent" || entry.lifecycle.settled || entry.forwarded) continue;
        if (wouldRun(entry, this.ports.listening(threadId))) {
          await this.ports.stop(threadId);
          stopped.push(threadId);
        } else {
          await this.haltChildren(threadId, "ancestorStopped");
        }
      } catch (error) {
        this.ports.log({ source: "SUBAGENT", subject: `${threadId} subagent halt`, status: "failed", error });
      }
    }
    return stopped;
  }
}
