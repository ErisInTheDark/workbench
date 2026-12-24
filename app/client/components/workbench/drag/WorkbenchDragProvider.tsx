/*
 * Exports:
 * - default WorkbenchDragProvider: own the app's drag controller (tests may supply one), follow OS file drags, and render its ghost
 *   (a chip, plus a copy of the held element above the finger for touch drags).
 */
"use client";

import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";

import WorkbenchDragController from "../../../workbench/layout/WorkbenchDragController";
import type { WorkbenchThreadDragAction } from "../../../workbench/layout/workbench-drag";
import {
  BugIcon, ClipboardListIcon, FolderInputIcon, MegaphoneIcon, OpenThreadIcon, PaperclipIcon, PinIcon, SnoozedThreadIcon, SparkleIcon,
  TextCursorInputIcon,
} from "../workbench-icons";
import { GitArcWaitIcon } from "../thread-view/GitArcIcon";
import LiftedElement from "../../ui/LiftedElement";
import { WorkbenchDragContext } from "./workbench-drag-context";

const ACTION_ICONS = {
  attach: PaperclipIcon,
  feedback: MegaphoneIcon,
  folder: FolderInputIcon,
  issue: BugIcon,
  main: OpenThreadIcon,
  mention: TextCursorInputIcon,
  newThread: SparkleIcon,
  pinned: PinIcon,
  snoozed: SnoozedThreadIcon,
  todo: ClipboardListIcon,
  wait: GitArcWaitIcon,
} satisfies Record<WorkbenchThreadDragAction, typeof PinIcon>;

const TOUCH_GHOST_GAP_PX = 28;
const TOUCH_GHOST_MAX_HEIGHT_PX = 120;
const TOUCH_GHOST_MAX_WIDTH_PX = 260;

export default function WorkbenchDragProvider ({ children, controller: suppliedController }: { children: ReactNode; controller?: WorkbenchDragController }) {
  const ownedController = useMemo(() => suppliedController ?? new WorkbenchDragController(), [suppliedController]);
  const snapshot = useSyncExternalStore(ownedController.subscribe, ownedController.getSnapshot, ownedController.getSnapshot);
  const preview = snapshot.targetPreview;
  const PreviewIcon = preview ? ACTION_ICONS[preview.action] : null;
  useEffect(() => () => { if (!suppliedController) ownedController.dispose(); }, [ownedController, suppliedController]);
  useEffect(() => ownedController.observeFileDrags(), [ownedController]);
  // One chip: what is dragged, swapped for what the drop would do while over a target.
  const chip = (
    <div className={`
      inline-flex max-w-[20rem] items-center whitespace-nowrap rounded-[0.7rem] px-2.5 py-1.5
      text-[0.78rem] shadow-float backdrop-blur bg-[color-mix(in_srgb,var(--bg)_90%,transparent)]
    `}>
      {preview && PreviewIcon ? <span className={`inline-flex max-w-full items-center gap-1.5 ${preview.action === "wait" ? "text-thread-attention-secondary" : "text-accent"}`}>
        <PreviewIcon className="shrink-0" size={14} />
        <span className="truncate font-medium first-letter:capitalize">{preview.label}</span>
      </span> : <span className="max-w-full truncate font-medium text-text">{snapshot.label}</span>}
    </div>
  );
  return (
    <WorkbenchDragContext.Provider value={ownedController}>
      {children}
      {snapshot.active && snapshot.lift ? (
        // A touch drag carries what was held above the finger, where the thumb doesn't cover it.
        <div aria-hidden="true" className="pointer-events-none fixed left-0 top-0 z-50"
          style={{ transform: `translate3d(${snapshot.x}px, ${snapshot.y - TOUCH_GHOST_GAP_PX}px, 0)` }}>
          <div className="flex -translate-x-1/2 -translate-y-full flex-col items-center gap-1.5">
            {chip}
            <LiftedElement
              element={snapshot.lift}
              maxHeightPx={TOUCH_GHOST_MAX_HEIGHT_PX}
              maxWidthPx={TOUCH_GHOST_MAX_WIDTH_PX}
              className="rounded-[0.8rem] bg-(--app-bg-solid) opacity-90 shadow-float"
            />
          </div>
        </div>
      ) : snapshot.active ? (
        <div aria-hidden="true" className="pointer-events-none fixed left-0 top-0 z-50"
          style={{ transform: `translate3d(${snapshot.x + 12}px, ${snapshot.y + 12}px, 0)` }}>
          {chip}
        </div>
      ) : null}
    </WorkbenchDragContext.Provider>
  );
}
