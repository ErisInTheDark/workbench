/*
 * Exports:
 * - WorkbenchSubagentForwardingPorts: thread state changes, the thread's recorded workflows, the workflow switch and a next-input
 *   notice.
 * - forwardingWorkflow: the workflow a subagent runs forwarded or not, and the one it switches from.
 * - renderForwardingNotice: what a subagent is told when it is forwarded or taken back.
 * - default WorkbenchSubagentForwarding: switch a subagent's workflow when it is forwarded (the user's default workflow) or taken
 *   back (the subagent workflow), and tell it at its next input with the new workflow's full text, since its prompt only changes at
 *   its next fresh session; a child whose parent lives elsewhere keeps the default workflow and is only told.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";

type SubagentEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>;

export interface WorkbenchSubagentForwardingPorts {
  subscribe(listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void): () => void;
  readWorkflowIds(threadId: WorkbenchThreadId): Promise<readonly string[]>;
  /** Records the thread's kind default as its workflow. */
  resetWorkflow(threadId: WorkbenchThreadId): Promise<void>;
  /** Pins the new workflow's gates and returns its text as the thread reads it; null when the thread has no delivered prompt yet. */
  switchWorkflow(threadId: WorkbenchThreadId, workflowId: string, subagentName: string | null): Promise<string | null>;
  notify(threadId: WorkbenchThreadId, text: string): Promise<void>;
  log: ProcessLogPort;
}

export function forwardingWorkflow(forwarded: boolean) {
  return forwarded ? { to: "default", from: "subagent" } : { to: "subagent", from: "default" };
}

export function renderForwardingNotice(forwarded: boolean, workflowText: string | null) {
  const intro = forwarded
    ? "Notice: you're now forwarded. The user follows you in the sidebar, approves your plans and answers your questions directly; your parent may still message you. You have top-level agents' tools; any missing from your tool list run through mcp_call (server wb)."
    : "Notice: you're no longer forwarded. Your parent manages you again and is your approver; report to it by message.";
  if (!workflowText) return intro;
  return `${intro}\n\nYou now use the ${forwarded ? "default" : "subagent"} workflow:\n\n${workflowText}`;
}

export default class WorkbenchSubagentForwarding {
  /** The forwarded fact each child was last seen with; a child seen first is checked against its recorded workflow instead. */
  readonly #seen = new Map<WorkbenchThreadId, boolean>();
  readonly #stop: () => void;

  constructor(private readonly ports: WorkbenchSubagentForwardingPorts) {
    this.#stop = ports.subscribe((_projectId, entry) => {
      if (entry.entryKind !== "subagent") return;
      const previous = this.#seen.get(entry.threadId);
      if (entry.lifecycle.settled) { this.#seen.delete(entry.threadId); return; }
      this.#seen.set(entry.threadId, entry.forwarded);
      if (previous === entry.forwarded) return;
      void this.#reconcile(entry, previous === undefined).catch(error => ports.log({
        source: "SUBAGENT", subject: `${entry.name} forwarding workflow`, status: "failed", error,
      }));
    });
  }

  /**
   * A first sighting switches only when the recorded workflow is still the other side's default. A child whose parent is in
   * another folder or on another daemon keeps the default workflow either way, since handover never crosses folders; it is only told.
   */
  async #reconcile(entry: SubagentEntry, firstSeen: boolean) {
    if (entry.parentDaemonId) {
      if (!firstSeen) await this.ports.notify(entry.threadId, renderForwardingNotice(entry.forwarded, null));
      return;
    }
    const { to, from } = forwardingWorkflow(entry.forwarded);
    const workflows = await this.ports.readWorkflowIds(entry.threadId);
    if (firstSeen ? !workflows.includes(from) : workflows.includes(to)) return;
    await this.ports.resetWorkflow(entry.threadId);
    const text = await this.ports.switchWorkflow(entry.threadId, to, entry.forwarded ? null : entry.name);
    await this.ports.notify(entry.threadId, renderForwardingNotice(entry.forwarded, text));
  }

  dispose() {
    this.#stop();
    this.#seen.clear();
  }
}
