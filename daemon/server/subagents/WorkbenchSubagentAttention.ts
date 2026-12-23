/*
 * Exports:
 * - WorkbenchSubagentAttentionPorts: thread state changes, the request a child waits on, its latest turn, and the two ways to
 *   reach its parent.
 * - default WorkbenchSubagentAttention: tell a parent, once per request, that its child waits on input only the parent can
 *   unblock (a question to answer, or a user decision to forward or deny), so no child waits unseen; a forwarded child waits on
 *   the user instead, so its parent only hears quietly, once per block, at its next input.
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
  /** Tell the child's parent at its next input, without waking it. */
  noticeParent(entry: SubagentEntry, text: string): void;
  /** A forwarded child running the user's task slice, which its parent cannot reach. */
  sealed(entry: SubagentEntry): Promise<boolean>;
  log: ProcessLogPort;
}

/** What a child waits on, once per question or block; null while it waits on nothing. */
function attentionKey(entry: SubagentEntry) {
  const { lifecycle } = entry;
  if (lifecycle.settled || lifecycle.kind !== "needsAttention") return null;
  if (lifecycle.reason === "pendingInput") return lifecycle.requestKey;
  return entry.forwarded ? `${lifecycle.reason}:${entry.activityAt}` : null;
}

export default class WorkbenchSubagentAttention {
  /** The request each child was last reported waiting on; a reload forgets it, so a still-pending request may be reported again. */
  readonly #reported = new Map<WorkbenchThreadId, string>();
  readonly #stop: () => void;

  constructor(private readonly ports: WorkbenchSubagentAttentionPorts) {
    this.#stop = ports.subscribe((_projectId, entry) => {
      if (entry.entryKind !== "subagent") return;
      const key = attentionKey(entry);
      if (!key) { this.#reported.delete(entry.threadId); return; }
      // Forwarding changes who answers, so the same request is worth one report either way.
      const reported = `${entry.forwarded}:${key}`;
      if (this.#reported.get(entry.threadId) === reported) return;
      this.#reported.set(entry.threadId, reported);
      void (entry.forwarded ? this.#notice(entry) : this.#tell(entry)).catch(error => ports.log({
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

  async #notice(entry: SubagentEntry) {
    if (await this.ports.sealed(entry)) return;
    const request = entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
      ? await this.ports.pendingRequest(entry) : null;
    const asks = request ? ` (asks: ${JSON.stringify(firstLine(questionText(request)))})` : "";
    this.ports.noticeParent(entry, `Notice: forwarded subagent ${entry.name} is blocked${asks}. Read it with thread_recall --thread ${entry.threadId}; message ${entry.name} if you can unblock it.`);
  }

  dispose() {
    this.#stop();
    this.#reported.clear();
  }
}

function questionText(request: WorkbenchUserInputRequest) {
  return request.questions?.[0]?.question ?? request.permission?.kind ?? "a decision";
}

function firstLine(text: string) {
  const line = text.split(/\r?\n/u)[0]?.trim() ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
