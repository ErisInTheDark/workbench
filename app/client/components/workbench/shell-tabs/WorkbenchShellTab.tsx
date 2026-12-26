/*
 * Exports:
 * - WorkbenchShellTabFrameProps: the strip's facts for one tab: destination, focus, preview state and its actions.
 * - default WorkbenchShellTab: one shell tab pill; a link to its destination (real on pointers), italic while it is the
 *   preview tab, with a close control (an amber asterisk while unsaved), middle-click close, double-click or double-tap to
 *   keep open, a right-click or hold menu, optional hover content, and spring-loaded switching under drags.
 */
"use client";

import { useRef, type ReactNode } from "react";

import RouteLink from "../../ui/RouteLink";
import type { TooltipAttributes } from "../../ui/tooltip-attributes";
import ContextMenuCapability from "../ContextMenuCapability";
import useSpringLoadTarget from "../drag/use-spring-load-target";
import type { WorkbenchContextMenuAction } from "../WorkbenchContextMenuContext";
import { AsteriskIcon, XIcon } from "../workbench-icons";
import { isWorkbenchTabDoubleTap, type WorkbenchTabTap } from "./workbench-tab-gestures";

export interface WorkbenchShellTabFrameProps {
  tab: string;
  href: string | undefined;
  selected: boolean;
  preview: boolean;
  onClose: () => void;
  onKeepOpen: () => void;
}

export default function WorkbenchShellTab({
  actions = [], dirty = false, hover, href, icon, label, onClose, onKeepOpen, onSelectedActivate, preview, project, selected,
  tab,
}: WorkbenchShellTabFrameProps & {
  /** Extra context-menu actions, such as renaming a thread. */
  actions?: WorkbenchContextMenuAction[];
  dirty?: boolean;
  icon: ReactNode;
  label: ReactNode;
  /** A tiny row under the label naming the project (and folder) the destination belongs to. */
  project?: ReactNode;
  /** Double-activating an already kept, focused tab, such as starting a rename. */
  onSelectedActivate?: () => void;
  /** `tooltip()` props for the whole pill. */
  hover?: TooltipAttributes;
}) {
  const lastTap = useRef<WorkbenchTabTap | null>(null);
  // A drag resting on another tab switches to it, as a tap would, so it can drop there.
  const springLoad = useSpringLoadTarget<HTMLAnchorElement>({ disabled: selected });
  const activateTwice = () => {
    if (preview) onKeepOpen();
    else if (selected) onSelectedActivate?.();
  };
  const menu = {
    id: `shell-tab:${tab}`,
    label: "Tab",
    items: [
      ...(preview ? [{ id: "keep-open", label: "Keep open", onSelect: onKeepOpen }] : []),
      ...actions,
      { id: "close", label: "Close", onSelect: onClose },
    ],
  };
  return <ContextMenuCapability menu={menu}>
    <div
      {...hover}
      className={`
        group/shell-tab relative flex min-h-[2.875rem] max-w-[11rem] shrink-0 md:max-w-[15rem] items-center rounded-lg py-1 pl-2.5 pr-1
        text-[0.88rem]
        transition-[color,background-color] duration-surface ease-surface motion-reduce:transition-none
        ${selected ? "bg-fg/8 text-text duration-surface-exit" : "text-fg/muted hover:(bg-fg/5 text-text duration-surface-exit)"}
      `}
      data-selected={selected}
      data-workbench-shell-tab={tab}
      onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(); } }}
      onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
    >
      <RouteLink
        ref={springLoad}
        aria-selected={selected}
        className={`
          grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1.5 rounded-md outline-none
          focus-visible:ring-2 focus-visible:ring-accent-soft
          after:absolute after:inset-0 after:content-['']
          ${preview ? "italic" : ""}
          ${selected ? "font-medium" : ""}
        `}
        draggable={false}
        href={href}
        onDoubleClick={event => { event.preventDefault(); activateTwice(); }}
        onPointerUp={event => {
          if (event.pointerType !== "touch") return;
          const tap = { tab, atMs: event.timeStamp };
          if (isWorkbenchTabDoubleTap(lastTap.current, tap)) {
            lastTap.current = null;
            activateTwice();
          } else lastTap.current = tap;
        }}
        role="tab"
      >
        <span className="inline-flex items-center">{icon}</span>
        <span className="truncate">{label}</span>
        {project ? (
          <span className="col-start-2 flex min-w-0 font-normal not-italic text-[0.68rem] text-fg/muted opacity-60">{project}</span>
        ) : null}
      </RouteLink>
      <button
        aria-label={dirty ? "Close, unsaved changes are kept as a draft" : "Close tab"}
        className={`
          group/close relative z-10 ml-1 grid size-5 shrink-0 place-items-center rounded-md text-fg/muted
          transition-[color,background-color] duration-surface ease-surface motion-reduce:transition-none
          hover:(bg-fg/10 text-text duration-surface-exit) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
        `}
        onClick={event => { event.preventDefault(); onClose(); }}
        type="button"
      >
        {dirty ? <>
          <AsteriskIcon size={12} aria-hidden="true" className="text-attention group-hover/close:hidden" />
          <XIcon size={12} className="hidden group-hover/close:block" />
        </> : (
          <XIcon
            size={12}
            className={`transition-opacity duration-surface ease-surface motion-reduce:transition-none ${selected ? "duration-surface-exit" : `
              opacity-0 coarse-touch:opacity-100 group-hover/shell-tab:(opacity-100 duration-surface-exit)
              group-focus-within/shell-tab:(opacity-100 duration-surface-exit)
            `}`}
          />
        )}
      </button>
    </div>
  </ContextMenuCapability>;
}
