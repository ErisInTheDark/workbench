/*
 * Exports:
 * - default WorkbenchShellHeader: the shell's sticky header row over every main-pane view: on phones the back button to
 *   the sidebar pane, then the tabs slot, the text size control and the slot views fill with their own actions, and any
 *   second row under them; a fade under it instead of a box, clearing the desktop sidebar and dock toggles, and sliding
 *   away with phone scrolling.
 */
"use client";

import type { ReactNode, Ref } from "react";

import IconButton from "../ui/IconButton";
import type MobileShellHeaderVisibilityController from "./MobileShellHeaderVisibilityController";
import WorkbenchMobileShellHeader from "./WorkbenchMobileShellHeader";
import { BackArrowIcon } from "./workbench-icons";

export default function WorkbenchShellHeader({
  actionsRef, below, dockToggle = false, hidden, onBack, sidebarCollapsed, tabs, textSize, visibility,
}: {
  /** Where the shown view portals its own header actions. */
  actionsRef?: Ref<HTMLSpanElement>;
  /** A second row riding with the header, sliding away and back with it, such as a phone's dock tabs. */
  below?: ReactNode;
  /** The desktop dock's hide/show button sits at the row's end, so the row stops before it. */
  dockToggle?: boolean;
  hidden: boolean;
  /** Present on phones while a view shows: back to the sidebar pane. */
  onBack: (() => void) | null;
  /** The desktop sidebar's toggle sits further in while the sidebar is hidden, so the row starts after it. */
  sidebarCollapsed: boolean;
  tabs: ReactNode;
  textSize: ReactNode;
  visibility: MobileShellHeaderVisibilityController;
}) {
  return (
    <WorkbenchMobileShellHeader
      className={`
        sticky top-0 z-10 transform-gpu pt-2 pb-3 transition-[translate,opacity] duration-200 ease-out will-change-translate motion-reduce:transition-none -mx-(--main-pad-x) pl-5 pr-5 ${dockToggle ? "md:pr-16" : "md:pr-6"} ${sidebarCollapsed ? "md:pl-20" : "md:pl-11"}
        md:translate-y-0 md:opacity-100
      `}
      hidden={hidden}
      visibility={visibility}
    >
      {/* With the sidebar hidden the row starts at the page's edge, so the fade stops short of it and the page's top-left glow shows through. */}
      <div
        aria-hidden="true"
        className={`
          pointer-events-none absolute inset-0 -z-10 md:backdrop-blur-none
          bg-[linear-gradient(to bottom, var(--app-bg-solid) calc(100% - var(--spacing) * 6), transparent)]
          ${sidebarCollapsed ? "md:[mask-image:linear-gradient(to right, transparent, black calc(var(--spacing) * 20))]" : ""}
        `}
      />
      <div className="flex items-center gap-2">
        <IconButton
          type="button"
          label="Back to file explorer"
          display="hover-border"
          hidden={!onBack}
          className="shrink-0 md:hidden"
          onClick={() => onBack?.()}
        >
          <BackArrowIcon size={20} />
          <span className="sr-only">Back to file explorer</span>
        </IconButton>
        {tabs}
        {textSize}
        <span ref={actionsRef} className="contents" />
      </div>
      {below}
    </WorkbenchMobileShellHeader>
  );
}
