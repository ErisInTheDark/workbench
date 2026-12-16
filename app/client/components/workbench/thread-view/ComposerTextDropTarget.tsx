/*
 * Exports:
 * - default ComposerTextDropTarget: while something text can take is dragged (a thread, or a vis story or question title),
 *   accept it over the text field it covers, mark the insertion point with a caret as a text drag does, and insert that
 *   thing's text where it is dropped.
 */
"use client";

import { workbenchDragText, WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID } from "../../../workbench/layout/workbench-drag";
import DropTarget from "../drag/DropTarget";
import { useWorkbenchDrag } from "../drag/workbench-drag-context";

/** Covers its nearest positioned ancestor, the field. */
export default function ComposerTextDropTarget({ caretAt, onDrop }: {
  /** The viewport box of the caret a drop at this point would insert at, or null off the field's text. */
  caretAt: (point: { x: number; y: number }) => DOMRect | null;
  onDrop: (text: string, point: { x: number; y: number }) => void;
}) {
  const activePayload = useWorkbenchDrag.activePayload();
  if (workbenchDragText(activePayload) === null) return null;
  return (
    <DropTarget
      className="pointer-events-none absolute -inset-1 z-30"
      dropTargetId={WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID}
      enabled={payload => workbenchDragText(payload) !== null}
      onDrop={(payload, point) => {
        const text = workbenchDragText(payload);
        if (text !== null) onDrop(text, point);
      }}
      selectionPriority={200}
    >
      {({ selected, x, y }) => {
        const caret = selected ? caretAt({ x, y }) : null;
        return caret ? (
          <span
            aria-hidden="true"
            className="pointer-events-none fixed z-50 w-0.5 -translate-x-1/2 rounded-full bg-accent"
            style={{ left: caret.left, top: caret.top, height: caret.height }}
          />
        ) : null;
      }}
    </DropTarget>
  );
}
