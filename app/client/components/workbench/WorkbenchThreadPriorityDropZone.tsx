/*
 * Exports:
 * - default WorkbenchThreadPriorityDropZone: expose one sidebar priority group as a temporary row-sized drag landing, offered only to rows that may take that priority.
 * - ThreadDropPill: a row-sized dashed landing for a sidebar drag, accent while selected.
 */
"use client";

import {
  isWorkbenchThreadRowDragPayload,
  WORKBENCH_THREAD_PRIORITY_DROP_TARGET_ID,
  type WorkbenchDragPayload,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import type { WorkbenchThreadPriority } from "workbench-shared/workbench/thread/thread-state";
import DropTarget from "./drag/DropTarget";
import { OpenThreadIcon, PinIcon, SnoozedThreadIcon } from "./workbench-icons";

function isCompatible(payload: WorkbenchDragPayload, priority: WorkbenchThreadPriority): payload is WorkbenchThreadRowDragPayload {
  return isWorkbenchThreadRowDragPayload(payload)
    && payload.section !== priority
    && payload.priorities.includes(priority);
}

const PILLS: Record<WorkbenchThreadPriority, { Icon: typeof PinIcon; label: string }> = {
  pinned: { Icon: PinIcon, label: "Pin" },
  main: { Icon: OpenThreadIcon, label: "Back to the list" },
  snoozed: { Icon: SnoozedThreadIcon, label: "Snooze" },
};

/** A row-sized landing a drag can take: dashed while offered, accent while a drop would land on it. */
export function ThreadDropPill({ Icon, label, selected }: { Icon: typeof PinIcon; label: string; selected: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={`
        pointer-events-none flex min-h-8 items-center gap-2 rounded-[0.8rem] border border-dashed px-2 text-[0.8rem] font-medium
        transition-[background-color,border-color,color,opacity,transform] duration-surface-exit ease-surface
        starting:(opacity-0 scale-y-75) motion-reduce:transition-none
        ${selected ? "border-accent bg-accent-soft text-accent" : "border-fg/15 text-fg/muted"}
      `}
    >
      <Icon size={16} />
      <span className="truncate">{label}</span>
    </div>
  );
}

export default function WorkbenchThreadPriorityDropZone({
  activePayload,
  onDrop,
  priority,
}: {
  activePayload: WorkbenchDragPayload | null;
  onDrop: (payload: WorkbenchThreadRowDragPayload) => void;
  priority: WorkbenchThreadPriority;
}) {
  if (!activePayload || !isCompatible(activePayload, priority)) return null;
  const { Icon, label } = PILLS[priority];
  return (
    <DropTarget
      className="relative my-1"
      dropTargetId={WORKBENCH_THREAD_PRIORITY_DROP_TARGET_ID}
      enabled={(payload) => isCompatible(payload, priority)}
      onDrop={(payload) => { if (isCompatible(payload, priority)) onDrop(payload); }}
      preview={() => ({ action: priority, label: `move to ${priority}` })}
      selectionPriority={10}
    >
      {({ selected }) => <div data-thread-priority-drop-target={priority}><ThreadDropPill Icon={Icon} label={label} selected={selected} /></div>}
    </DropTarget>
  );
}
