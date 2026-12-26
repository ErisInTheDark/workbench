/*
 * Exports:
 * - WorkbenchContextMenuAction: context-menu command row.
 * - WorkbenchContextMenuControl: grouped icon control.
 * - WorkbenchContextMenuControlGroup: grouped commands, checkboxes, or radio controls as icon buttons under a label.
 * - WorkbenchContextMenuSeparator: menu section divider.
 * - WorkbenchContextMenuChecklistTree/WorkbenchContextMenuChecklistItem: scrollable grouped checkbox tree.
 * - WorkbenchContextMenuItem: supported menu rows.
 * - WorkbenchContextMenuDefinition/WorkbenchContextMenuRequest: document context-menu content, placement and lifted-element contracts.
 * - WorkbenchContextMenuController: controller exposed to context-menu capabilities.
 * - useWorkbenchContextMenu: read the canonical document context-menu controller.
 * - default WorkbenchContextMenuContext: canonical React context shared by the provider and consumers.
 */
"use client";

import { createContext, useContext, type ReactNode } from "react";

import type { TouchPressLift } from "../ui/touch-press";
import type { WorkbenchThreadStatusControlTone } from "./workbench-thread-status-colors";

export interface WorkbenchContextMenuAction {
  disabled?: boolean;
  /** Selecting needs a press held this long, for actions that cannot be undone. */
  holdToConfirmMs?: number;
  icon?: ReactNode;
  id: string;
  kind?: "action";
  label: string;
  onSelect: () => void;
  tone?: "default" | "danger";
}

export interface WorkbenchContextMenuControl {
  checked: boolean;
  disabled?: boolean;
  icon: ReactNode;
  id: string;
  label: string;
  onSelect: () => void;
  tone?: WorkbenchThreadStatusControlTone | "default" | "danger";
  /** What choosing it does, shown on hover; defaults to `label`; false when the icon already reads as the label. */
  tooltip?: string | false;
}

export interface WorkbenchContextMenuControlGroup {
  closeOnSelect?: boolean;
  controls: WorkbenchContextMenuControl[];
  id: string;
  kind: "control-group";
  label: string;
  /** Drawn after the label in its line, such as counts for what the group shows. */
  labelEnd?: ReactNode;
  presentation: "connected" | "independent" | "actions";
}

export interface WorkbenchContextMenuSeparator {
  id: string;
  kind: "separator";
}

/** One checkbox leaf; `note` is muted trailing text, `tooltip` hover text (defaults to `label`). */
export interface WorkbenchContextMenuChecklistItem {
  checked: boolean;
  disabled?: boolean;
  id: string;
  label: string;
  note?: string;
  tooltip?: string;
}

/** Scrollable two-level checklist; group rows show and toggle their enabled items. The menu stays open. */
export interface WorkbenchContextMenuChecklistTree {
  groups: Array<{ id: string; items: WorkbenchContextMenuChecklistItem[]; label: string }>;
  id: string;
  kind: "checklist-tree";
  label: string;
  onToggle: (itemIds: string[], checked: boolean) => void;
}

export type WorkbenchContextMenuItem = WorkbenchContextMenuAction | WorkbenchContextMenuControlGroup
  | WorkbenchContextMenuSeparator | WorkbenchContextMenuChecklistTree;

export interface WorkbenchContextMenuDefinition {
  id: string;
  items: WorkbenchContextMenuItem[];
  label: string;
  /** An open menu over this list holds its placement, so the row it acts on stays under it. */
  placementScope?: "thread-list";
}

export interface WorkbenchContextMenuRequest {
  /** A touch hold raises the held element, and the hover content under the finger, above the menu's items. */
  lift?: TouchPressLift | null;
  menu: WorkbenchContextMenuDefinition;
  x: number;
  y: number;
}

export interface WorkbenchContextMenuController {
  closeContextMenu: () => void;
  openContextMenu: (request: WorkbenchContextMenuRequest) => void;
  refreshContextMenu: (menu: WorkbenchContextMenuDefinition) => void;
}

const WorkbenchContextMenuContext = createContext<WorkbenchContextMenuController | null>(null);

export function useWorkbenchContextMenu() {
  const controller = useContext(WorkbenchContextMenuContext);
  if (!controller) {
    throw new Error("useWorkbenchContextMenu must be used inside WorkbenchContextMenuProvider.");
  }

  return controller;
}

export default WorkbenchContextMenuContext;
