/*
 * Exports:
 * - default WorkbenchMenuButton: a toolbar button that opens the document's shared menu below itself (also from a
 *   secondary click or a touch hold), kept current while open, so its controls change in place without closing it.
 */
"use client";

import { useContext, type ReactNode } from "react";
import ContextMenuCapability from "./ContextMenuCapability";
import WorkbenchContextMenuContext, { type WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import { tooltip as tooltipFor } from "../ui/tooltip-attributes";

export default function WorkbenchMenuButton({ children, className = "", disabled = false, label, menu, pressed, tooltip }: {
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  label: string;
  menu: WorkbenchContextMenuDefinition;
  /** Reads on while anything the menu sets differs from its defaults. */
  pressed?: boolean;
  /** Defaults to `label`; false when the button already shows its label. */
  tooltip?: ReactNode | false;
}) {
  const menus = useContext(WorkbenchContextMenuContext);
  return (
    <ContextMenuCapability menu={menu} disabled={disabled}>
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-pressed={pressed}
        disabled={disabled}
        {...tooltip === false ? {} : tooltipFor(tooltip ?? label, { placement: "bottom" })}
        className={className}
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          menus?.openContextMenu({ menu, x: rect.left, y: rect.bottom + 4 });
        }}
      >
        {children}
      </button>
    </ContextMenuCapability>
  );
}
