/*
 * Exports:
 * - default ThreadFileDropTarget: while files are dragged in from outside the app, highlight one thread surface and hand it the
 *   dropped files.
 * - ThreadFileSinkContext/useThreadFileSinkOwner: a thread view's slot for whichever composer it shows to take dropped files.
 * - useThreadFileSink: register the calling composer as its view's file sink.
 */
"use client";

import { createContext, useContext, useEffect, useMemo, useRef } from "react";

import {
  isWorkbenchFilesDragPayload, WORKBENCH_FILE_DROP_TARGET_ID, type WorkbenchDragPayload,
} from "../../workbench/layout/workbench-drag";
import DropTarget from "./drag/DropTarget";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";

type FileSink = (files: readonly File[]) => void;

interface ThreadFileSinkSlot {
  current: FileSink | null;
}

export const ThreadFileSinkContext = createContext<ThreadFileSinkSlot | null>(null);

export function useThreadFileSinkOwner() {
  return useMemo<ThreadFileSinkSlot>(() => ({ current: null }), []);
}

export function useThreadFileSink(sink: FileSink) {
  const slot = useContext(ThreadFileSinkContext);
  const latest = useRef(sink);
  latest.current = sink;
  useEffect(() => {
    if (!slot) return;
    const registered: FileSink = files => latest.current(files);
    slot.current = registered;
    return () => { if (slot.current === registered) slot.current = null; };
  }, [slot]);
}

const preview = (payload: WorkbenchDragPayload) => ({
  action: "attach" as const,
  label: isWorkbenchFilesDragPayload(payload) && payload.count > 1 ? "Add attachments" : "Add attachment",
});

export default function ThreadFileDropTarget({ className = "rounded-[0.8rem]", onDrop, selectionPriority = 200 }: {
  className?: string;
  onDrop: FileSink;
  /** Smaller surfaces inside a larger one (a tab inside its thread view) take a higher priority. */
  selectionPriority?: number;
}) {
  const activePayload = useWorkbenchDrag.activePayload();
  if (!isWorkbenchFilesDragPayload(activePayload)) return null;
  return (
    <DropTarget
      className={`pointer-events-none absolute inset-0 z-30 ${className}`}
      dropTargetId={WORKBENCH_FILE_DROP_TARGET_ID}
      enabled={isWorkbenchFilesDragPayload}
      onDrop={payload => { if (isWorkbenchFilesDragPayload(payload) && payload.files.length) onDrop(payload.files); }}
      preview={preview}
      selectionPriority={selectionPriority}
    >
      {({ selected }) => (
        <div
          aria-hidden="true"
          className={`
            absolute inset-0 ring-2 ring-inset transition ${className}
            ${selected ? "bg-accent-soft/50 ring-accent opacity-100" : "ring-transparent opacity-0"}
          `}
        />
      )}
    </DropTarget>
  );
}
