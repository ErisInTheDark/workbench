/*
 * Exports:
 * - ThreadReferenceDragSource/ThreadReferenceDragSourceContext: the thread a view's references are dragged out of, and where its
 *   addressed feedback reports live.
 * - default ThreadReferenceDraggable: make one composer reference draggable onto sidebar threads and create-new-thread, when it can
 *   leave its thread.
 */
"use client";

import { createContext, useContext, type ReactNode } from "react";

import type { ComposerReference } from "workbench-shared/workbench/thread/composer-reference";
import { WORKBENCH_REFERENCE_DROP_TARGET_IDS } from "../../../workbench/layout/workbench-drag";
import { draggedReference, ReferenceLanding } from "../../../workbench/thread/reference-landings";
import Draggable, { type DraggableSourceProps } from "../drag/Draggable";

export interface ThreadReferenceDragSource {
  /** The thread or draft whose references these are; it is not offered as a destination. */
  sourceThreadId: string | null;
  /** Sent messages carry feedback without its daemon; the thread's addressed reports still know it. */
  feedbackDaemonId: (id: number) => string | null;
}

export const ThreadReferenceDragSourceContext = createContext<ThreadReferenceDragSource | null>(null);

const UNKNOWN_DAEMON = () => null;
const INERT_SOURCE: DraggableSourceProps = { draggable: false, onDragStart: () => undefined, onPointerDown: () => undefined };

export default function ThreadReferenceDraggable({ children, reference }: {
  children: ReactNode | ((props: DraggableSourceProps) => ReactNode);
  reference: ComposerReference;
}) {
  const source = useContext(ThreadReferenceDragSourceContext);
  const dragged = draggedReference(reference, source?.feedbackDaemonId ?? UNKNOWN_DAEMON);
  if (!dragged) return <>{typeof children === "function" ? children(INERT_SOURCE) : children}</>;
  return (
    <Draggable
      dropTargetIds={WORKBENCH_REFERENCE_DROP_TARGET_IDS}
      label={ReferenceLanding.label(dragged)}
      payload={{ reference: dragged, sourceThreadId: source?.sourceThreadId ?? undefined, type: "reference" }}
    >
      {children}
    </Draggable>
  );
}
