/*
 * Exports:
 * - default WorkbenchThreadComposerDropTarget: highlight one writable sidebar thread or draft and land a dropped reference on it;
 *   never offered to the thread the reference came from.
 */
"use client";

import {
  isWorkbenchReferenceDragPayload,
  WORKBENCH_THREAD_REFERENCE_DROP_TARGET_ID,
  type WorkbenchDraggedReference,
  type WorkbenchDragPayload,
} from "../../workbench/layout/workbench-drag";
import { ReferenceLanding, type ReferenceLandingTarget } from "../../workbench/thread/reference-landings";
import DropTarget from "./drag/DropTarget";

export default function WorkbenchThreadComposerDropTarget({
  activePayload,
  canLand,
  onDrop,
  target,
  title,
}: {
  activePayload: WorkbenchDragPayload | null;
  canLand: (reference: WorkbenchDraggedReference, target: ReferenceLandingTarget) => boolean;
  onDrop: (reference: WorkbenchDraggedReference) => void;
  target: ReferenceLandingTarget;
  title: string;
}) {
  if (!isWorkbenchReferenceDragPayload(activePayload)) return null;
  const targetId = target.kind === "draft" ? target.draftId : target.threadId;
  if (activePayload.sourceThreadId === targetId || !canLand(activePayload.reference, target)) return null;
  return (
    <DropTarget
      className="pointer-events-none absolute inset-0 z-30 rounded-[0.8rem]"
      dropTargetId={WORKBENCH_THREAD_REFERENCE_DROP_TARGET_ID}
      enabled={isWorkbenchReferenceDragPayload}
      onDrop={(payload) => { if (isWorkbenchReferenceDragPayload(payload)) onDrop(payload.reference); }}
      preview={(payload) => isWorkbenchReferenceDragPayload(payload) ? ReferenceLanding.preview(payload.reference, target, title) : null}
      selectionPriority={200}
    >
      {({ selected }) => (
        <div
          aria-hidden="true"
          className={`
            absolute inset-0 rounded-[0.8rem] ring-2 ring-inset transition
            ${selected ? "bg-accent-soft/50 ring-accent opacity-100" : "ring-transparent opacity-0"}
          `}
          data-thread-reference-drop-target="true"
        />
      )}
    </DropTarget>
  );
}
