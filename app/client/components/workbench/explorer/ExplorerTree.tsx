/*
 * Exports:
 * - default ExplorerTree: the selected folder's recursive file tree with current, modified (named on the row's hover), change-count
 *   and new-draft state; folders and files carry their context menus, and files opening inside Workbench are links that open
 *   in the shown view's dock (a middle click: as a main tab) and drag into a dock. Folders
 *   opening and closing, and entries arriving, leaving or moving, animate.
 */
"use client";

import { useMemo, type MouseEvent, type ReactNode } from "react";

import type { ChangeSummary, TreeNode } from "workbench-shared/types";
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import type { FileOpenPlacement } from "../../../workbench/file/use-file";
import { WORKBENCH_DOCK_DROP_TARGET_ID } from "../../../workbench/layout/workbench-drag";
import Draggable, { type DraggableSourceProps } from "../drag/Draggable";
import { isPlainLinkClick } from "../../../workbench/navigation/browser-navigation";
import IconButton from "../../ui/IconButton";
import RouteLink from "../../ui/RouteLink";
import StateTooltip, { type TooltipState } from "../../ui/StateTooltip";
import { tooltip } from "../../ui/tooltip-attributes";
import ChevronIcon from "../ChevronIcon";
import ContextMenuCapability from "../ContextMenuCapability";
import FileKindIcon from "../file-kind-icon";
import { useWorkbenchClientController } from "../workbench-client-context";
import {
  workbenchNewEntryButtonClassName,
  workbenchOptionHoverClassName,
  workbenchOptionRowClassName,
  workbenchOptionSelectedClassName,
} from "../workbench-class-names";
import { FilePlusIcon } from "../workbench-icons";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import { useWorkbenchExplorer } from "./workbench-explorer-context";
import TickText from "../../ui/TickText";
import {
  presenceHiddenClassName, presenceMotionClassName, presenceShownClassName, swapMotionClassName,
} from "../../../tailwind/enter-motion-classes";
import useSidebarMotion from "../sidebar/use-sidebar-motion";

interface ExplorerTreeDerivedState {
  changeSummariesByPath: ReadonlyMap<string, ChangeSummary>;
  modifiedPathsWithDescendants: ReadonlySet<string>;
}

/** Folders sum their files' change counts and show the modified dot when any descendant has a draft. */
function deriveTreeState(
  nodes: readonly TreeNode[],
  changes: Record<string, ChangeSummary>,
  modifiedPaths: ReadonlySet<string>,
): ExplorerTreeDerivedState {
  const changeSummariesByPath = new Map<string, ChangeSummary>();
  const modifiedPathsWithDescendants = new Set<string>();

  const visit = (node: TreeNode): ChangeSummary | null => {
    if (node.type === "file") {
      const summary = changes[node.path] ?? null;
      if (summary) changeSummariesByPath.set(node.path, summary);
      if (modifiedPaths.has(node.path)) modifiedPathsWithDescendants.add(node.path);
      return summary;
    }

    let additions = 0;
    let deletions = 0;
    let isModified = modifiedPaths.has(node.path);
    for (const child of node.children) {
      const summary = visit(child);
      if (summary) {
        additions += summary.additions;
        deletions += summary.deletions;
      }
      if (modifiedPathsWithDescendants.has(child.path)) isModified = true;
    }
    if (isModified) modifiedPathsWithDescendants.add(node.path);
    if (!additions && !deletions) return null;
    const summary = { additions, deletions };
    changeSummariesByPath.set(node.path, summary);
    return summary;
  };

  for (const node of nodes) visit(node);
  return { changeSummariesByPath, modifiedPathsWithDescendants };
}

function ExplorerModifiedDot({ hidden }: { hidden: boolean }) {
  return (
    <span
      data-role="tree-modified"
      className={`
        h-2 w-2 shrink-0 rounded-full bg-attention ${presenceMotionClassName}
        ${hidden ? presenceHiddenClassName : `inline-block ${presenceShownClassName}`}
      `}
      aria-hidden="true"
    />
  );
}

/** A tree row's hover: each state the row shows, the modified dot drawn beside its name. */
function ExplorerRowStates({ folder, modified, newDraft }: { folder: boolean; modified: boolean; newDraft: boolean }) {
  const states: TooltipState[] = [
    ...newDraft ? [{ label: "Not saved yet" }] : [],
    ...modified ? [{ icon: <span className="size-2 rounded-full bg-attention" />, label: folder ? "Holds unsaved drafts" : "Unsaved draft" }] : [],
  ];
  return <StateTooltip states={states} />;
}

/** A file row with a Workbench destination drags into a dock; one without renders as it is. */
function draggable(route: WorkbenchRoute | null, label: string, render: (source: DraggableSourceProps | Record<string, never>) => ReactNode) {
  return route ? (
    <Draggable dropTargetIds={[WORKBENCH_DOCK_DROP_TARGET_ID]} label={label} payload={{ route, type: "view" }}>{render}</Draggable>
  ) : render({});
}

function ExplorerChangeSummary({ summary }: { summary: ChangeSummary | null }) {
  if (!summary || (!summary.additions && !summary.deletions)) return null;
  return (
    <span data-role="tree-change" className={`inline-flex shrink-0 items-center gap-1.5 text-[0.8rem] ${swapMotionClassName}`}>
      {summary.additions ? <TickText className="text-[var(--explorer-change-add)]" text={`+${summary.additions}`} /> : null}
      {summary.deletions ? <TickText className="text-[var(--explorer-change-del)]" text={`-${summary.deletions}`} /> : null}
    </span>
  );
}

export default function ExplorerTree({
  currentPath,
  fileHref,
  fileRoute,
  getNodeContextMenu,
  newFileDraftPaths,
  nodes,
  onCreateIn,
  onOpenFile,
}: {
  currentPath: string;
  /** Where a file opens inside Workbench, if it does. */
  fileHref: (path: string) => string | undefined;
  /** The Workbench destination a dragged file carries into a dock, if it opens inside Workbench. */
  fileRoute: (path: string) => WorkbenchRoute | null;
  getNodeContextMenu: (node: TreeNode) => WorkbenchContextMenuDefinition | null;
  /** Unsaved new files, shown in their folders until they are saved under a name or discarded. */
  newFileDraftPaths: ReadonlySet<string>;
  nodes: readonly TreeNode[];
  /** A folder's create button was pressed; the event's button anchors the menu. */
  onCreateIn: (event: MouseEvent<HTMLElement>, node: TreeNode & { type: "directory" }) => void;
  onOpenFile: (path: string, placement: FileOpenPlacement) => void;
}) {
  const explorer = useWorkbenchExplorer();
  const controls = useWorkbenchClientController().controls;
  const motion = useSidebarMotion();
  const expandedDirectories = useMemo(() => new Set(explorer.expandedDirectories), [explorer.expandedDirectories]);
  const derived = useMemo(() => deriveTreeState(nodes, explorer.changes, new Set(explorer.locallyModifiedPaths)),
    [explorer.changes, explorer.locallyModifiedPaths, nodes]);

  function renderNodes(level: readonly TreeNode[], nested: boolean) {
    return (
      <ul className={`m-0 p-0 ${nested ? "ml-4" : ""}`} data-role={nested ? "tree-group-nested" : "tree-group-root"}>
        {level.map((node) => {
          const changeSummary = derived.changeSummariesByPath.get(node.path) ?? null;
          const isModified = derived.modifiedPathsWithDescendants.has(node.path);
          const item = {
            "data-path": node.path, "data-tree-key": `${node.type}:${node.path}`, "data-tree-type": node.type,
            ...motion.motionKey(`${node.type}:${node.path}`),
          };

          if (node.type === "directory") {
            const isExpanded = expandedDirectories.has(node.path);
            return (
              <li key={`${node.type}:${node.path}`} className="m-0 list-none" {...item}>
                <ContextMenuCapability menu={getNodeContextMenu(node)}>
                  <div className="group/entry-row flex min-w-0 items-center justify-between gap-2">
                    <button
                      data-role="tree-button"
                      type="button"
                      aria-expanded={isExpanded}
                      className={`${workbenchOptionRowClassName} ${workbenchOptionHoverClassName} max-w-full border-transparent text-fg/muted hover:text-text`}
                      onClick={() => controls?.toggleDirectory(node.path)}
                      {...tooltip(isModified ? <ExplorerRowStates folder modified newDraft={false} /> : null, { placement: "right" })}
                    >
                      <ChevronIcon
                        data-role="tree-chevron"
                        className="mt-0.5 transition-transform"
                        size={18}
                        style={{ transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)" }}
                      />
                      <span data-role="tree-label" className="min-w-0 truncate" {...tooltip(node.name, { whenClipped: true })}>{node.name}</span>
                      <ExplorerModifiedDot hidden={!isModified} />
                      <ExplorerChangeSummary summary={changeSummary} />
                    </button>
                    <IconButton
                      type="button"
                      label={`Create in ${node.name}`}
                      display="hover-border"
                      size="small"
                      className={workbenchNewEntryButtonClassName}
                      onClick={(event) => onCreateIn(event, node)}
                    >
                      <FilePlusIcon size={16} />
                    </IconButton>
                  </div>
                </ContextMenuCapability>
                {isExpanded ? renderNodes(node.children, true) : null}
              </li>
            );
          }

          const isNewDraft = newFileDraftPaths.has(node.path);
          const isCurrent = node.path === currentPath;
          // Files are links, so modified clicks still open them in a new browser tab.
          const href = isNewDraft ? undefined : fileHref(node.path);
          const route = isNewDraft ? null : fileRoute(node.path);
          const rowProps = {
            "data-role": "tree-button",
            ...tooltip(isNewDraft || isModified
              ? <ExplorerRowStates folder={false} modified={isModified} newDraft={isNewDraft} /> : null,
              { placement: "right" }),
            "aria-current": isCurrent ? "page" as const : undefined,
            className: `
              ${workbenchOptionRowClassName} max-w-full
              ${isCurrent ? `${workbenchOptionSelectedClassName} font-semibold text-text`
                : `border-transparent text-fg/muted ${workbenchOptionHoverClassName} hover:text-text`}
            `,
          };
          const rowContent = <>
            <span data-role="tree-spacer" aria-hidden="true" className="flex size-[1.1rem] shrink-0 items-center justify-center">
              <FileKindIcon path={node.path} size={16} />
            </span>
            <span data-role="tree-label" className={`min-w-0 truncate ${isNewDraft ? "italic" : ""}`} {...tooltip(node.name, { whenClipped: true })}>{node.name}</span>
            <ExplorerModifiedDot hidden={!isModified} />
            <ExplorerChangeSummary summary={changeSummary} />
          </>;
          return (
            <li key={`${node.type}:${node.path}`} className="m-0 list-none" {...item}>
              <ContextMenuCapability menu={getNodeContextMenu(node)}>
                <div className="flex min-w-0 items-center gap-2">
                  {href ? draggable(route, node.name, source => (
                    <RouteLink
                      {...rowProps}
                      draggable={false}
                      {...source}
                      href={href}
                      // A click opens the file in the shown view's dock, a middle click as the main pane's own tab.
                      onAuxClick={(event) => {
                        if (event.button !== 1) return;
                        event.preventDefault();
                        onOpenFile(node.path, "main");
                      }}
                      onClick={(event) => {
                        if (!isPlainLinkClick(event)) return;
                        event.preventDefault();
                        onOpenFile(node.path, "dock");
                      }}
                      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                    >
                      {rowContent}
                    </RouteLink>
                  )) : (
                    <button
                      {...rowProps}
                      type="button"
                      onClick={() => onOpenFile(node.path, "dock")}
                    >
                      {rowContent}
                    </button>
                  )}
                </div>
              </ContextMenuCapability>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div ref={motion.container} className="relative">
      <div ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
      {renderNodes(nodes, false)}
    </div>
  );
}
