/*
 * Exports:
 * - WorkbenchThreadInstructionSelectionPorts: durable store, thread kind, skill catalog, activation recording and warning ports.
 * - WorkbenchThreadInstructionKind: the thread kinds that choose a default workflow.
 * - defaultThreadInstructionSelection: the workflows a thread with no recorded selection runs, by thread kind.
 * - default WorkbenchThreadInstructionSelectionController: remember each thread's chosen instructions, supply them to messages that carry none, reset them to its kind's default, and activate the skills a message names before it is admitted.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchSkillSummary } from "workbench-shared/types";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import {
  readWorkbenchInstructionSelection, type WorkbenchInstructionSelection, type WorkbenchMessageContext, type WorkbenchUserInput,
} from "workbench-shared/workbench/provider/provider-input";
import { collectActivatedSkillPaths } from "workbench-shared/workbench/thread/thread-skill-state";
import { readWorkbenchSkillMentionPaths } from "workbench-shared/workbench/thread/thread-skill-mentions";
import type { ThreadInstructionSelectionCommand } from "../database/thread-state/WorkbenchThreadInstructionSelectionStore";

export interface WorkbenchThreadInstructionSelectionPorts {
  store(command: ThreadInstructionSelectionCommand): Promise<WorkbenchInstructionSelection | null>;
  /** Null when the thread is unknown. */
  readThreadKind(threadId: WorkbenchThreadId): Promise<WorkbenchThreadInstructionKind | null>;
  /** Skills the thread can activate. */
  readSkills(threadId: WorkbenchThreadId): Promise<readonly WorkbenchSkillSummary[]>;
  recordSkillActivations(threadId: WorkbenchThreadId, paths: readonly string[]): Promise<void>;
  now(): number;
  log: ProcessLogPort;
}

/** A subagent, a top-level thread in a daemon project, or any other top-level thread. */
export type WorkbenchThreadInstructionKind = "subagent" | "daemon" | "thread";

const DEFAULT_WORKFLOW_BY_KIND = { subagent: "subagent", daemon: "daemon", thread: "default" } as const satisfies Record<WorkbenchThreadInstructionKind, string>;

function defaultWorkflowIds(kind: WorkbenchThreadInstructionKind | null): string[] {
  return [DEFAULT_WORKFLOW_BY_KIND[kind ?? "thread"]];
}

export function defaultThreadInstructionSelection(kind: WorkbenchThreadInstructionKind | null) {
  return { workflowIds: defaultWorkflowIds(kind) } satisfies WorkbenchInstructionSelection;
}

export default class WorkbenchThreadInstructionSelectionController {
  constructor(private readonly ports: WorkbenchThreadInstructionSelectionPorts) {}

  /** The thread's recorded selection; workflows it never chose are its kind's default. */
  async readSelection(threadId: WorkbenchThreadId): Promise<WorkbenchInstructionSelection & { workflowIds: string[] }> {
    const recorded = await this.ports.store({ kind: "read", threadId });
    if (recorded?.workflowIds) return { ...recorded, workflowIds: recorded.workflowIds };
    return { ...recorded, workflowIds: defaultWorkflowIds(await this.ports.readThreadKind(threadId)) };
  }

  /**
   * A context carrying a selection launches as sent; otherwise the thread's recorded selection, or its kind's default, applies.
   * A selection naming no workflows keeps the recorded ones: senders that do not choose a workflow must not reset it.
   * User input being admitted activates the skills it names, so merged messages need no stored activations.
   */
  async resolve(
    threadId: WorkbenchThreadId, context: WorkbenchMessageContext | undefined, input?: readonly WorkbenchUserInput[],
  ): Promise<WorkbenchMessageContext> {
    const selection = await this.withRecordedWorkflows(threadId, readWorkbenchInstructionSelection(context));
    const named = input
      ? readWorkbenchSkillMentionPaths(input.flatMap(part => part.type === "text" ? [part.text] : []), await this.ports.readSkills(threadId))
      : [];
    const activatedSkillPaths = collectActivatedSkillPaths(input ?? [], { activatedSkillPaths: [...context?.activatedSkillPaths ?? [], ...named] });
    return { ...selection, ...(activatedSkillPaths.length ? { activatedSkillPaths } : {}) };
  }

  private async withRecordedWorkflows(threadId: WorkbenchThreadId, sent: WorkbenchInstructionSelection | null) {
    if (sent?.workflowIds) return sent;
    const recorded = await this.readSelection(threadId);
    return sent ? { ...sent, workflowIds: recorded.workflowIds } : recorded;
  }

  /** After a thread changes kind (a promoted subagent): its next message launches with the new kind's default; the change already landed, so a failed write only warns. */
  async resetToKindDefault(threadId: WorkbenchThreadId) {
    try {
      const selection = defaultThreadInstructionSelection(await this.ports.readThreadKind(threadId));
      await this.ports.store({ kind: "record", threadId, selection, at: this.ports.now() });
    } catch (error) {
      this.ports.log({ source: "THREAD", subject: `${threadId} instruction selection reset`, status: "failed", error });
    }
  }

  /** After admission: remember the selection the message launched with; the message already landed, so failed writes only warn. */
  async record(threadId: WorkbenchThreadId, context: WorkbenchMessageContext | undefined) {
    const sent = readWorkbenchInstructionSelection(context);
    if (!sent) return;
    try {
      const selection = await this.withRecordedWorkflows(threadId, sent);
      await this.ports.store({ kind: "record", threadId, selection, at: this.ports.now() });
    } catch (error) {
      this.ports.log({ source: "THREAD", subject: `${threadId} instruction selection record`, status: "failed", error });
    }
  }

  /** Before admission, so the message's own input boundary delivers the bodies; a failure only warns. */
  async activateSkills(threadId: WorkbenchThreadId, paths: readonly string[]) {
    if (!paths.length) return;
    try {
      await this.ports.recordSkillActivations(threadId, paths);
    } catch (error) {
      this.ports.log({ source: "SKILL", subject: `${threadId} activation record`, status: "failed", error });
    }
  }
}
