/*
 * Exports:
 * - default WorkbenchProjectListItem: canonical compact project row with status counts or a ticking relative time (easing
 *   between them) and an optional context menu, or a non-navigating preview of the same row that keeps its project tooltip.
 */
"use client";

import { useContext, type MouseEvent } from "react";
import { createLogicalProjectRoute, createProjectRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { isDaemonProject } from "workbench-shared/workbench/project/workbench-project-projection";
import { useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import type { DisplaySidebarProject, LogicalSidebarProject, ProjectSidebarProject } from "./project-sidebar-groups";
import WorkbenchProjectLabel from "./WorkbenchProjectLabel";
import WorkbenchRelativeTime from "./WorkbenchRelativeTime";
import { textSwapMotionClassName } from "../../tailwind/enter-motion-classes";
import { getWorkbenchThreadStatusClassName } from "./workbench-thread-status-colors";
import WorkbenchThreadStatusCounts from "./WorkbenchThreadStatusCounts";
import ContextMenuCapability from "./ContextMenuCapability";
import WorkbenchContextMenuContext, { type WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import { MoreVerticalIcon } from "./workbench-icons";
import { tooltip } from "../ui/tooltip-attributes";

function ProjectTooltipContent({ entry }: { entry: DisplaySidebarProject }) {
  const { project, summary } = entry;
  const logical = "matchKey" in project;
  const unsettledThreads = logical
    ? (summary as LogicalSidebarProject["summary"])?.unsettledThreads.map(item => ({
      entry: item.entry, source: item.location,
    })) ?? []
    : (summary as ProjectSidebarProject["summary"])?.unsettledThreads.map(item => ({
      entry: item, source: null,
    })) ?? [];
  return (
    <div className="flex max-h-full min-w-0 max-w-[min(30rem,calc(100vw-2rem))] flex-col gap-2">
      <div className="min-w-0">
        <p className="m-0 break-words text-[0.9rem] font-medium leading-[1.45] text-text">{logical ? project.displayName ?? project.label : project.name || project.id}</p>
        {logical && isDaemonProject(project.matchKey) ? (
          <p className="m-0 text-[0.72rem] text-fg/muted">{project.label}&apos;s own workspace for threads outside any repository.</p>
        ) : null}
        <p className="m-0 whitespace-pre-wrap break-all font-mono text-[0.72rem] leading-[1.45] text-fg/muted">
          {logical ? project.locations.map(location => `${location.hostname}: ${location.rootPath}`).join("\n")
            : WorkbenchProjectLabel.getFullPath(project)}
        </p>
        {entry.activityAt === null ? null : (
          <p className="m-0 text-[0.72rem] text-fg/muted">
            Active <WorkbenchRelativeTime label="Last activity" timestampMs={entry.activityAt} />
          </p>
        )}
      </div>
      <div className="scrollbar-hover-reveal flex max-h-64 min-h-0 flex-col gap-1 overflow-y-auto">
        {unsettledThreads.map(({ entry: thread, source }) => {
          const status = WorkbenchThreadStatusCounts.itemsByKey.get(thread.status) ?? WorkbenchThreadStatusCounts.items.at(-1)!;
          return (
            <div className="flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-[0.76rem]" key={`${source ? `${source.daemonId}:${source.projectId}:` : ""}${thread.provider}:${thread.threadId}`}>
              <span aria-label={status.label} className="inline-flex shrink-0" {...tooltip(status.label)}>
                <status.Icon className={`size-3.5 ${getWorkbenchThreadStatusClassName(status.tone)}`} />
              </span>
              <span className="min-w-0 flex-1 truncate text-text">{thread.title}</span>
              <WorkbenchRelativeTime className="shrink-0 text-fg/muted" timestampMs={thread.activityAt} />
            </div>
          );
        })}
        {!unsettledThreads.length ? <p className="m-0 px-1.5 text-[0.76rem] text-fg/muted">No unsettled threads.</p> : null}
      </div>
    </div>
  );
}

function ProjectRowContent({ active, entry }: { active: boolean; entry: DisplaySidebarProject }) {
  const { activityAt, project, summary } = entry;
  const counts = summary?.counts ?? WorkbenchThreadStatusCounts.emptyCounts;
  return (
    <div className="pointer-events-none relative z-10 grid min-h-11 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center py-1 pr-2 pl-2 md:min-h-0">
      <span className="min-w-0 overflow-hidden"><WorkbenchProjectLabel active={active} project={project} /></span>
      <span className="ml-2 text-[0.72rem] text-fg/muted">
        {/* Pointer-transparent row text; the project tooltip carries the full time. */}
        {WorkbenchThreadStatusCounts.hasCounts(counts) ? <WorkbenchThreadStatusCounts counts={counts} key="counts" />
          : activityAt === null ? null : (
            <span className={`inline-block ${textSwapMotionClassName}`} key="time">
              <WorkbenchRelativeTime tick timestampMs={activityAt} tooltip={false} />
            </span>
          )}
      </span>
    </div>
  );
}

type ProjectRowProps = {
  active?: boolean;
  /** Right-click / long-press menu; coarse pointers also get a trailing more button. */
  contextMenu?: WorkbenchContextMenuDefinition | null;
  entry: DisplaySidebarProject;
  href?: string;
  id?: string;
  /** Hosts that act on the row themselves (search results) handle the click; others follow the href. */
  onProjectLinkClick?(event: MouseEvent<HTMLAnchorElement>, projectId: string, logical?: boolean): void;
  presentation?: "row";
  role?: "option";
  selected?: boolean;
  showTooltip?: boolean;
  tabIndex?: number;
};

/** A hover preview lists the project without its surface, link or menu, keeping its own tooltip. */
type ProjectPreviewProps = {
  entry: DisplaySidebarProject;
  presentation: "preview";
};

export default function WorkbenchProjectListItem(props: ProjectRowProps | ProjectPreviewProps) {
  if (props.presentation !== "preview") return <ProjectRow {...props} />;
  return (
    <div className="min-w-0" {...tooltip(<ProjectTooltipContent entry={props.entry} />, { interactive: true, placement: "right" })}>
      <ProjectRowContent active={false} entry={props.entry} />
    </div>
  );
}

function ProjectRow({
  active = false,
  contextMenu = null,
  entry,
  href,
  id,
  onProjectLinkClick,
  role,
  selected = false,
  showTooltip = true,
  tabIndex,
}: ProjectRowProps) {
  const projectHref = useWorkbenchProjectNavigation();
  // Rows without a menu (search results, mockups) may render outside the menu provider.
  const menus = useContext(WorkbenchContextMenuContext);
  const { project } = entry;
  const logical = "matchKey" in project;
  const contextMenuButton = contextMenu ? (
    <button
      type="button"
      aria-label={`More actions for ${logical ? project.label : project.name || project.id}`}
      className="pointer-events-auto absolute right-0 top-1/2 z-30 hidden size-11 -translate-y-1/2 items-center justify-center rounded-lg text-fg/muted transition coarse-touch:inline-flex hover:bg-accent-soft hover:text-accent focus-visible:bg-accent-soft focus-visible:text-accent focus-visible:outline-none"
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        menus?.openContextMenu({ menu: contextMenu, x: rect.right, y: rect.bottom });
      }}
    >
      <MoreVerticalIcon size={20} />
    </button>
  ) : null;
  const row = (
      <div
        className="group/project-row relative isolate m-0 min-h-11 rounded-[0.8rem] md:min-h-0"
        {...tooltip(showTooltip ? <ProjectTooltipContent entry={entry} /> : null, { interactive: true, placement: "right" })}
      >
        <svg
          aria-hidden="true"
          className={`
            pointer-events-none absolute inset-0 z-0 size-full text-fg/muted transition-opacity duration-75 ease-out
            ${active || selected ? "opacity-100" : "opacity-0 group-hover/project-row:opacity-100 group-has-[:focus-visible]/project-row:opacity-100"}
          `}
        >
          <rect
            fill="color-mix(in srgb, var(--text) 4%, transparent)"
            height="calc(100% - 1px)"
            rx="12.8"
            stroke="currentColor"
            strokeOpacity={0.24}
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            width="calc(100% - 1px)"
            x="0.5"
            y="0.5"
          />
        </svg>
        <a
          aria-label={`${role === "option" ? "Open" : selected ? "Deselect" : "Select"} ${logical ? project.label : project.name || project.id}`}
          aria-selected={role === "option" ? selected : undefined}
          className="absolute inset-0 z-20 cursor-pointer rounded-[0.8rem] border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
          href={href ?? projectHref(logical ? createLogicalProjectRoute(project.id) : createProjectRoute(project.id))}
          id={id}
          onClick={onProjectLinkClick ? (event) => onProjectLinkClick(event, project.id, logical) : undefined}
          role={role}
          tabIndex={tabIndex}
        />
        <ProjectRowContent active={active} entry={entry} />
        {contextMenuButton}
      </div>
  );
  return contextMenu ? <ContextMenuCapability menu={contextMenu}>{row}</ContextMenuCapability> : row;
}
