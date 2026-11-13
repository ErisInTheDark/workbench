/*
 * Exports:
 * - default resolveThreadComposerProfileSlot: map route identity and the active thread to its daemon profile target.
 */
import type { WorkbenchComposerProfileSlot } from "workbench-shared/types";
import type { DraftId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";

export default function resolveThreadComposerProfileSlot(
  projectId: ProjectId,
  target: WorkbenchThreadRouteTarget | null,
  thread:
    | { id: DraftId; isDraft: true }
    | { id: WorkbenchThreadId; isDraft: false },
): WorkbenchComposerProfileSlot {
  if (target?.kind === "new") return { kind: "new-thread", projectId };
  if (target?.kind === "draft") return { draftId: target.draftId, kind: "draft", projectId };
  if (!target && thread.isDraft) return { draftId: thread.id, kind: "draft", projectId };
  if (thread.isDraft) throw new Error("A provider profile target requires a materialized thread.");
  return { kind: "thread", projectId, threadId: thread.id };
}
