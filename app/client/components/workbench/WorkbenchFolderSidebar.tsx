/*
 * Exports:
 * - default WorkbenchFolderSidebar: folder-scoped sidebar panel content with its folder picker above the children, which
 *   ease in when another folder is picked.
 */
"use client";

import type { ReactNode } from "react";

import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { ProjectFolderOption } from "workbench-shared/workbench/project/project-folder-address";
import WorkbenchProjectLocationMenu from "./WorkbenchProjectLocationMenu";
import { textSwapMotionClassName } from "../../tailwind/enter-motion-classes";

export default function WorkbenchFolderSidebar({
  children,
  folders,
  label,
  onSelect,
  selected,
}: {
  children: ReactNode;
  folders: readonly ProjectFolderOption[];
  label: string;
  onSelect: (location: ProjectLocationReference) => void;
  selected: ProjectLocationReference | null;
}) {
  return (
    <section className="shrink-0 pb-3">
      <div className="px-1 pb-2">
        <WorkbenchProjectLocationMenu
          folders={folders}
          label={label}
          onSelect={onSelect}
          selected={selected}
        />
      </div>
      <div className={textSwapMotionClassName} key={selected ? `${selected.daemonId}/${selected.projectId}` : ""}>{children}</div>
    </section>
  );
}
