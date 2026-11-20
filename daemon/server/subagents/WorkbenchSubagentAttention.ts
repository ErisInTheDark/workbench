/*
 * Exports:
 * - WorkbenchSubagentAttentionPorts: thread state changes, the request a child waits on, its latest turn, and a message to its parent.
 * - default WorkbenchSubagentAttention: tell a parent, once per request, that its child waits on input only the parent can unblock
 *   (a question to answer, or a user decision to forward or deny), so no child waits unseen.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchUserInputRequest } from "workbench-shared/types";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { renderSubagentQuestionnaireOutput } from "../lib/workbench/subagent/subagent-output";

type SubagentEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>;

export interface WorkbenchSubagentAttentionPorts {
  subscribe(listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void): () => void;
  /** The request a waiting child shows, or null once it is gone. */
  pendingRequest(entry: SubagentEntry): Promise<WorkbenchUserInputRequest | null>;
  readLatest(threadId: WorkbenchThreadId): Promise<{ turns: Turn[] }>;
  /** Message the child's parent as the child, wherever the parent lives. */
  tellParent(input: { childThreadId: WorkbenchThreadId; message: string; userVisibleSimpleVersion: string }): Promise<void>;
  log: ProcessLogPort;
}

export default class WorkbenchSubagentAttention {
  /** The request each child was last reported waiting on; a reload forgets it, so a still-pending request may be reported again. */
  readonly #reported = new Map<WorkbenchThreadId, string>();
  readonly #stop: () => void;

  constructor(private readonly ports: WorkbenchSubagentAttentionPorts) {
    this.#stop = ports.subscribe((_projectId, entry) => {
      if (entry.entryKind !== "subagent") return;
      const { lifecycle } = entry;
      const requestKey = lifecycle.kind === "needsAttention" && lifecycle.reason === "pendingInput" && !lifecycle.settled && !entry.pinned
        ? lifecycle.requestKey : null;
      if (!requestKey) { this.#reported.delete(entry.threadId); return; }
      if (this.#reported.get(entry.threadId) === requestKey) return;
      this.#reported.set(entry.threadId, requestKey);
      void this.#tell(entry).catch(error => ports.log({
        source: "SUBAGENT", subject: `${entry.name} waiting notice`, status: "failed", error,
      }));
    });
  }

  async #tell(entry: SubagentEntry) {
    const request = await this.ports.pendingRequest(entry);
    if (!request) return;
    const thread = await this.ports.readLatest(entry.threadId);
    await this.ports.tellParent({
      childThreadId: entry.threadId,
      message: `${entry.name} is waiting on you.\n\n${renderSubagentQuestionnaireOutput(thread, request)}`,
      userVisibleSimpleVersion: `${entry.name} is waiting on its parent's answer.`,
    });
  }

  dispose() {
    this.#stop();
    this.#reported.clear();
  }
}
