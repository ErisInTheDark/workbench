/*
 * Exports:
 * - default useReferenceLanding: land dragged references on sidebar threads and drafts, or seed them into a new thread.
 */
"use client";

import { useCallback, useMemo } from "react";

import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchDraggedReference } from "../../workbench/layout/workbench-drag";
import { seedNewThread } from "../../workbench/thread/new-thread-reference-seeds";
import {
  appendPromptBlock, ReferenceLanding, type ReferenceLandingPorts, type ReferenceLandingTarget,
} from "../../workbench/thread/reference-landings";
import useComposer from "./use-composer";
import { useWorkbenchClientController } from "./workbench-client-context";

export default function useReferenceLanding() {
  const drafts = useComposer.references();
  const client = useWorkbenchClientController();
  const { appendText, attach, canAttach } = drafts;
  const portsFor = useCallback((ownerProjectId: string): ReferenceLandingPorts => ({
    addTodo: async (threadId, text, required) => {
      const workspace = client.mounted?.workspace;
      if (!workspace) throw new Error("Workbench is not connected.");
      const thread = ThreadReferenceSchema.parse(threadId);
      await workspace.daemon({ kind: "thread", threadId: thread }).threads.todo.add({ threadId: thread, text, required });
    },
    appendDraftPrompt: (target, block) => appendText(ownerProjectId, target, text => appendPromptBlock(text, block)),
    attachDraftReference: (target, reference) => attach(ownerProjectId, target, reference),
  }), [appendText, attach, client]);
  return useMemo(() => ({
    canLandOn: (reference: WorkbenchDraggedReference, target: ReferenceLandingTarget) =>
      ReferenceLanding.canLandOn(reference, target, canAttach),
    onThread: (ownerProjectId: string, target: ReferenceLandingTarget, reference: WorkbenchDraggedReference) =>
      ReferenceLanding.onThread(reference, target, portsFor(ownerProjectId)),
    /** Leaves the reference for the project's new-thread composer; the caller then opens it. */
    seedNewThread: (projectId: string, reference: WorkbenchDraggedReference) =>
      seedNewThread(projectId, ReferenceLanding.newThread(reference)),
  }), [canAttach, portsFor]);
}
