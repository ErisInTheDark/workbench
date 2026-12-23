/*
 * Exports:
 * - ForwardedSubagentIcon: the up arrow a forwarded subagent wears after its name, and its forward menu item shows.
 * - TaskSliceRunMark: the pennant a subagent running the user's task slice wears after its name, with why its parent can't reach it.
 * - subagentMenuItems: one subagent's menu items, shared by its tab and its sidebar row: copy id, forward or unforward,
 *   promote where the surface offers it, and restore or settle; a slice run only copies its id.
 */
"use client";

import { tooltip } from "../ui/tooltip-attributes";
import { copyIdMenuItem } from "./copy-id-menu-item";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import { ArrowDownIcon, ArrowUpFromLineIcon, ArrowUpIcon, PennantIcon, RestoreThreadIcon, SettleThreadIcon } from "./workbench-icons";

export const ForwardedSubagentIcon = ArrowUpIcon;

export function TaskSliceRunMark({ size = 14 }: { size?: 12 | 14 }) {
  return (
    <span aria-label="Runs your task slice" className="inline-flex shrink-0 text-fg/muted" role="img"
      {...tooltip("Runs your task slice · its parent can't reach it until the slice resolves")}>
      <PennantIcon size={size} />
    </span>
  );
}

export function subagentMenuItems({ forwarded, onForward, onPromote, onSettlement, runsTaskSlice = false, settleable, settled, threadId }: {
  forwarded: boolean;
  onForward: (forwarded: boolean) => void;
  /** Offered only for forwarded subagents, and only where the surface passes it. */
  onPromote?: () => void;
  onSettlement: (settled: boolean) => void;
  /** It runs the user's task slice, which its card's Done or Drop ends, so the menu only copies its id. */
  runsTaskSlice?: boolean;
  settleable: boolean;
  settled: boolean;
  threadId: string;
}): WorkbenchContextMenuDefinition["items"] {
  if (runsTaskSlice && !settled) return [copyIdMenuItem(threadId)];
  return [
    copyIdMenuItem(threadId),
    ...settled ? [] : [{
      icon: forwarded ? <ArrowDownIcon size={16} /> : <ForwardedSubagentIcon size={16} />,
      id: forwarded ? "unforward" : "forward",
      label: forwarded ? "Unforward subagent" : "Forward subagent",
      onSelect: () => onForward(!forwarded),
    }],
    ...forwarded && onPromote && !settled ? [{
      icon: <ArrowUpFromLineIcon size={16} />,
      id: "promote",
      label: "Promote to thread",
      onSelect: onPromote,
    }] : [],
    ...settled ? [{
      icon: <RestoreThreadIcon size={16} />,
      id: "restore",
      label: "Restore subagent",
      onSelect: () => onSettlement(false),
    }] : settleable ? [{
      icon: <SettleThreadIcon size={16} />,
      id: "settle",
      label: "Settle subagent",
      onSelect: () => onSettlement(true),
    }] : [],
  ];
}
