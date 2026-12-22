/*
 * Exports:
 * - default WorkbenchThreadDragTargets: turn one sidebar thread row or folder header into an action surface while a
 *   compatible row is dragged over it: a veil over the row, split into a coloured part per action (folder, wait).
 */
"use client";

import { useCallback, useEffect, useState } from "react";

import {
  isWorkbenchThreadRowDragPayload,
  WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID,
  type WorkbenchDragPayload,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import { FolderInputIcon } from "./workbench-icons";
import { GitArcWaitIcon } from "./thread-view/GitArcIcon";
import DropTarget from "./drag/DropTarget";

interface ThreadIdentity {
  threadId: string;
}

function sourceIdentity(payload: WorkbenchThreadRowDragPayload): ThreadIdentity | null {
  const { target } = payload;
  return target.kind === "provider" ? { threadId: target.threadId } : null;
}

function DropSelectionEffect({ onChange, selected }: { onChange: (selected: boolean) => void; selected: boolean }) {
  useEffect(() => {
    onChange(selected);
    return () => onChange(false);
  }, [onChange, selected]);
  return null;
}

type SegmentTone = "folder" | "wait" | "off";
type SegmentTarget = "dependent-snooze" | "folder";

/** Each action's colour, idle (another part of the row is lit) and lit; Tailwind needs whole class names. */
const SEGMENT_TONES: Record<SegmentTone, { idle: string; lit: string }> = {
  folder: { idle: "bg-accent/8 text-accent/70", lit: "bg-accent/20 ring-2 ring-inset ring-accent text-accent" },
  // Waiting snoozes the thread, so it takes the snoozed attention purple.
  wait: {
    idle: "bg-thread-attention-secondary/8 text-thread-attention-secondary/70",
    lit: "bg-thread-attention-secondary/20 ring-2 ring-inset ring-thread-attention-secondary text-thread-attention-secondary",
  },
  off: { idle: "bg-fg/5 text-fg/45", lit: "bg-fg/5 text-fg/45" },
};

/**
 * One part of a row turned action surface: shown while any part is lit, strong while a drop would land on it. The veil
 * is the app background let partly through: heaviest behind the label on the top line, thinning so the row's lower
 * lines stay readable. A one-line target has no lower lines, so it takes a flat veil with its label centred.
 */
function ActionSegment({ Icon, label, flat, scope, shown, selected, side, target, targetProjectId, tone }: {
  Icon: typeof FolderInputIcon;
  label: string;
  flat: boolean;
  scope: "folder" | "row";
  shown: boolean;
  selected: boolean;
  side: "whole" | "left" | "right";
  target?: SegmentTarget;
  targetProjectId?: string;
  tone: SegmentTone;
}) {
  const colours = SEGMENT_TONES[tone];
  const corners = side === "whole" ? "rounded-[0.8rem]" : side === "left" ? "rounded-l-[0.8rem]" : "rounded-r-[0.8rem]";
  const data = target ? {
    "data-thread-drag-target": target,
    "data-thread-drag-target-project": targetProjectId || undefined,
    "data-thread-drag-target-scope": scope,
  } : {};
  return (
    <div aria-hidden="true" className={`
      pointer-events-none absolute inset-0 transition-[opacity,transform] duration-surface-exit ease-surface motion-reduce:transition-none
      ${shown ? "scale-100 opacity-100" : "scale-[0.97] opacity-0"}
    `} data-thread-drag-zone={selected ? "selected" : shown ? "hint" : "idle"} {...data}>
      {flat
        ? <div className={`absolute inset-0 ${corners} bg-[color-mix(in_srgb,var(--bg)_70%,transparent)]`} />
        : <div className={`
          absolute inset-0 ${corners}
          bg-[linear-gradient(to_bottom,color-mix(in_srgb,var(--bg)_94%,transparent)_40%,color-mix(in_srgb,var(--bg)_35%,transparent))]
        `} />}
      <div className={`
        absolute inset-0.5 flex justify-center overflow-hidden rounded-[0.7rem] px-2
        transition-[background-color,box-shadow,color] duration-surface-exit ease-surface motion-reduce:transition-none
        ${flat ? "items-center gap-1.5" : "items-start pt-1.5"}
        ${selected ? colours.lit : colours.idle}
      `}>
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[0.78rem] font-medium">
          <Icon className="shrink-0" size={flat ? 16 : 14} />
          <span className="truncate">{label}</span>
        </span>
      </div>
    </div>
  );
}

function SelectionReport({ onChange, selected }: { onChange: (selected: boolean) => void; selected: boolean }) {
  useEffect(() => { onChange(selected); }, [onChange, selected]);
  return null;
}

export default function WorkbenchThreadDragTargets({
  activePayload,
  folderAction,
  folderLabel,
  folderTargetClassName,
  hoverScope = "row",
  onFolderDrop,
  onFolderSelectedChange,
  onSnoozeUntilDrop,
  singleLine = false,
  targetIdentity,
  targetKey,
  targetProjectId,
  targetReady = false,
  targetTitle,
}: {
  activePayload: WorkbenchDragPayload | null;
  /** The folder action in a few words, named on the row itself. */
  folderAction?: string;
  folderLabel?: string;
  folderTargetClassName?: string;
  hoverScope?: "folder" | "row";
  onFolderDrop?: (payload: WorkbenchThreadRowDragPayload) => void;
  onFolderSelectedChange?: (selected: boolean) => void;
  onSnoozeUntilDrop?: (payload: WorkbenchThreadRowDragPayload) => void;
  /** A one-line target (a heading folder) has no lower lines to show through, so it draws the flat veil. */
  singleLine?: boolean;
  targetIdentity: ThreadIdentity | null;
  /** The row's own placement key, so a row (a draft too) never offers itself. */
  targetKey?: string;
  targetProjectId?: string;
  targetReady?: boolean;
  targetTitle: string;
}) {
  const [lit, setLit] = useState<"folder" | "wait" | null>(null);
  const reportFolder = useCallback((selected: boolean) => setLit(current => selected ? "folder" : current === "folder" ? null : current), []);
  const reportWait = useCallback((selected: boolean) => setLit(current => selected ? "wait" : current === "wait" ? null : current), []);
  if (!activePayload || !isWorkbenchThreadRowDragPayload(activePayload)) return null;
  const draggedIdentity = sourceIdentity(activePayload);
  const sameTarget = Boolean(targetKey && activePayload.sourceKey === targetKey) || Boolean(
    draggedIdentity
    && targetIdentity
    && draggedIdentity.threadId === targetIdentity.threadId,
  );
  if (sameTarget) return null;
  const showFolder = Boolean(onFolderDrop);
  const alreadyWaiting = Boolean(targetIdentity && activePayload.waitingOnThreadIds?.includes(targetIdentity.threadId));
  const showSnooze = Boolean(onSnoozeUntilDrop && activePayload.canWait && draggedIdentity && targetIdentity
    && (alreadyWaiting || !targetReady));
  const waitLabel = `${alreadyWaiting ? "stop waiting for" : "wait for"} ${targetTitle}`;
  if (!showFolder && !showSnooze) return null;
  const folderWords = folderAction ?? "Add to folder";

  // A folder header takes one action, so it lights whole.
  if (hoverScope === "folder") {
    return (
      <DropTarget
        className={folderTargetClassName ?? "absolute inset-0 z-40"}
        dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
        enabled={isWorkbenchThreadRowDragPayload}
        onDrop={(payload) => { if (isWorkbenchThreadRowDragPayload(payload)) onFolderDrop?.(payload); }}
        preview={() => ({ action: "folder", label: folderLabel ?? "add to folder" })}
        selectionPriority={20}
      >
        {({ selected }) => <>
          {onFolderSelectedChange ? <DropSelectionEffect onChange={onFolderSelectedChange} selected={selected} /> : null}
          <ActionSegment Icon={FolderInputIcon} flat={singleLine} label={folderWords} scope="folder" selected={selected} shown={selected}
            side="whole" target="folder" targetProjectId={targetProjectId} tone="folder" />
        </>}
      </DropTarget>
    );
  }

  // A wait this drag cannot make still shows its half, greyed with why, so the surface always reads the same.
  const waitBlocked = !showSnooze && Boolean(onSnoozeUntilDrop && targetIdentity && draggedIdentity)
    ? !activePayload.canWait ? "Can't wait while working" : "Already done" : null;
  const split = showFolder && (showSnooze || Boolean(waitBlocked));
  const waitWords = alreadyWaiting ? "Stop waiting" : "Wait for this";
  return (
    <>
      {waitBlocked && showFolder ? (
        <div className="pointer-events-none absolute inset-y-0 left-1/2 right-0 z-40">
          <ActionSegment Icon={GitArcWaitIcon} flat={singleLine} label={waitBlocked} scope="row" selected={false} shown={lit !== null} side="right" tone="off" />
        </div>
      ) : null}
      {showFolder ? (
        <DropTarget
          className={`absolute inset-y-0 left-0 z-40 ${split ? "right-1/2" : "right-0"}`}
          dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
          enabled={isWorkbenchThreadRowDragPayload}
          onDrop={(payload) => { if (isWorkbenchThreadRowDragPayload(payload)) onFolderDrop?.(payload); }}
          preview={() => ({ action: "folder", label: folderLabel ?? "add to folder" })}
          selectionPriority={100}
        >
          {({ selected }) => <>
            <SelectionReport onChange={reportFolder} selected={selected} />
            <ActionSegment Icon={FolderInputIcon} flat={singleLine} label={folderWords} scope="row" selected={selected} shown={selected || lit !== null}
              side={split ? "left" : "whole"} target="folder" targetProjectId={targetProjectId} tone="folder" />
          </>}
        </DropTarget>
      ) : null}
      {showSnooze ? (
        <DropTarget
          className={`absolute inset-y-0 right-0 z-40 ${split ? "left-1/2" : "left-0"}`}
          dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
          enabled={(payload) => isWorkbenchThreadRowDragPayload(payload) && payload.canWait && Boolean(sourceIdentity(payload))}
          onDrop={(payload) => { if (isWorkbenchThreadRowDragPayload(payload)) onSnoozeUntilDrop?.(payload); }}
          preview={() => ({ action: "wait", label: waitLabel })}
          selectionPriority={100}
        >
          {({ selected }) => <>
            <SelectionReport onChange={reportWait} selected={selected} />
            <ActionSegment Icon={GitArcWaitIcon} flat={singleLine} label={waitWords} scope="row" selected={selected} shown={selected || lit !== null}
              side={split ? "right" : "whole"} target="dependent-snooze" targetProjectId={targetProjectId} tone="wait" />
          </>}
        </DropTarget>
      ) : null}
    </>
  );
}
