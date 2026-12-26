/*
 * Exports:
 * - default Draggable: declare a payload (or how to build it at drag start), ghost label, and accepted drop-target ids around arbitrary children, or hand its
 *   handlers to a source element (which may itself be a button or link) through a render function. Touch drags by holding, then moving.
 * - DraggableSourceProps: the handlers a render function spreads onto its source element.
 */
"use client";

import type { DragEvent, DragEventHandler, PointerEvent, PointerEventHandler, ReactNode } from "react";

import type { WorkbenchDragPayload } from "../../../workbench/layout/workbench-drag";
import { contributeTouchPress, liftedElementIn } from "../../ui/touch-press";
import { useWorkbenchDrag } from "./workbench-drag-context";

export interface DraggableSourceProps {
  draggable: false;
  onDragStart: DragEventHandler<HTMLElement>;
  onPointerDown: PointerEventHandler<HTMLElement>;
}

export default function Draggable({ children, disabled = false, dropTargetIds, label, payload: given }: {
  children: ReactNode | ((props: DraggableSourceProps) => ReactNode);
  disabled?: boolean;
  dropTargetIds: readonly string[];
  label: string;
  /** Or built when a drag starts, for sources in long lists that should not build one per row. */
  payload: WorkbenchDragPayload | (() => WorkbenchDragPayload);
}) {
  const controller = useWorkbenchDrag.optional();
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (disabled || event.button !== 0) return;
    const payload = typeof given === "function" ? given() : given;
    // A control nested inside the source keeps its own press; the source itself may be a button or link.
    const control = event.target instanceof HTMLElement
      ? event.target.closest("button,input,textarea,select,[contenteditable='true']") : null;
    if (control && control !== event.currentTarget && event.currentTarget.contains(control)) return;
    const source = event.currentTarget;
    if (event.pointerType !== "touch") {
      controller?.begin(event, { dropTargetIds, label, payload, source });
      return;
    }
    // On touch a drag starts by holding, then moving; until then the finger scrolls.
    contributeTouchPress(event.nativeEvent, {
      drag: lift => controller?.beginForwarded({ dropTargetIds, label, lift, payload, source }) ?? null,
      lift: liftedElementIn(source, event.target),
    });
  };
  const onDragStart = (event: DragEvent<HTMLElement>) => { event.preventDefault(); };
  if (typeof children === "function") return children({ draggable: false, onDragStart, onPointerDown });
  return <div className="contents" draggable={false} onDragStart={onDragStart} onPointerDown={onPointerDown}>{children}</div>;
}
