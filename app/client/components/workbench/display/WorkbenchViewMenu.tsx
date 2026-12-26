/*
 * Exports:
 * - default WorkbenchViewMenu: an eye button opening a pane's own display settings in the shared menu; reads on while any
 *   setting differs from its default.
 */
"use client";

import { TOGGLE_PRESSED_CLASS } from "../../ui/Toggle";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import WorkbenchMenuButton from "../WorkbenchMenuButton";
import { ChevronDownIcon, EyeIcon } from "../workbench-icons";

export default function WorkbenchViewMenu({ menu, pressed, tooltip }: { menu: WorkbenchContextMenuDefinition; pressed: boolean; tooltip: string }) {
  return (
    <WorkbenchMenuButton label="View" tooltip={tooltip} menu={menu} pressed={pressed}
      className={`inline-flex h-8 items-center gap-0.5 rounded-full border border-transparent px-2 text-fg/muted hover:bg-fg/5 hover:text-text ${TOGGLE_PRESSED_CLASS}`}>
      <EyeIcon size={16} /><ChevronDownIcon size={12} />
    </WorkbenchMenuButton>
  );
}
