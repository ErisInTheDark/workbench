/*
 * Exports:
 * - default Draggable: declare a payload, ghost label, and accepted drop-target ids around arbitrary children, or hand its
 *   handlers to a source element (which may itself be a button or link) through a render function.
 * - DraggableSourceProps: the handlers a render function spreads onto its source element.
 */
"use client";

import type { DragEvent, DragEventHandler, PointerEvent, PointerEventHandler, ReactNode } from "react";

import type { WorkbenchDragPayload } from "../../../workbench/layout/workbench-drag";
import { useWorkbenchDrag } from "./workbench-drag-context";

export interface DraggableSourceProps {
  draggable: false;
  onDragStart: DragEventHandler<HTMLElement>;
  onPointerDown: PointerEventHandler<HTMLElement>;
}

export default function Draggable({ children, disabled = false, dropTargetIds, label, payload }: {
  children: ReactNode | ((props: DraggableSourceProps) => ReactNode);
  disabled?: boolean;
  dropTargetIds: readonly string[];
  label: string;
  payload: WorkbenchDragPayload;
}) {
  const controller = useWorkbenchDrag.optional();
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (disabled || event.button !== 0) return;
    // A control nested inside the source keeps its own press; the source itself may be a button or link.
    const control = event.target instanceof HTMLElement
      ? event.target.closest("button,input,textarea,select,[contenteditable='true']") : null;
    if (control && control !== event.currentTarget && event.currentTarget.contains(control)) return;
    controller?.begin(event, { dropTargetIds, label, payload });
  };
  const onDragStart = (event: DragEvent<HTMLElement>) => { event.preventDefault(); };
  if (typeof children === "function") return children({ draggable: false, onDragStart, onPointerDown });
  return <div className="contents" draggable={false} onDragStart={onDragStart} onPointerDown={onPointerDown}>{children}</div>;
}
