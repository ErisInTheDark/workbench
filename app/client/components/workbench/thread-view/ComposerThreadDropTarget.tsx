/*
 * Exports:
 * - default ComposerThreadDropTarget: while an existing thread is dragged (a sidebar row or agent tab), outline the composer text and
 *   insert the thread's id where it is dropped.
 */
"use client";

import {
  workbenchDragThreadId, WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID,
} from "../../../workbench/layout/workbench-drag";
import DropTarget from "../drag/DropTarget";
import { useWorkbenchDrag } from "../drag/workbench-drag-context";

export default function ComposerThreadDropTarget({ onDrop }: { onDrop: (threadId: string, point: { x: number; y: number }) => void }) {
  const activePayload = useWorkbenchDrag.activePayload();
  if (!workbenchDragThreadId(activePayload)) return null;
  return (
    <DropTarget
      className="pointer-events-none absolute -inset-1 z-30 rounded-[0.8rem]"
      dropTargetId={WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID}
      enabled={payload => Boolean(workbenchDragThreadId(payload))}
      onDrop={(payload, point) => {
        const threadId = workbenchDragThreadId(payload);
        if (threadId) onDrop(threadId, point);
      }}
      preview={() => ({ action: "mention", label: "insert thread id" })}
      selectionPriority={200}
    >
      {({ selected }) => (
        <div
          aria-hidden="true"
          className={`
            absolute inset-0 rounded-[0.8rem] ring-2 ring-inset transition
            ${selected ? "ring-accent opacity-100" : "ring-transparent opacity-0"}
          `}
        />
      )}
    </DropTarget>
  );
}
