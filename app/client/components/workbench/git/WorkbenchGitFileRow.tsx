/*
 * Exports:
 * - default WorkbenchGitFileRow: one changed file (name, folder, change kind and line counts) as a focusable row, with an
 *   optional leading control and right-click or hold menu; arrow keys, Home and End walk the rows of its list. A file
 *   still on disk drags into a dock as its file view.
 * - WorkbenchGitFileTotals: summed added and removed lines for a set of files.
 */
"use client";
import { useContext, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { FileActionContext, FileScopeContext } from "../../../workbench/file/use-file";
import type { GitChangesetFile } from "../../../workbench/git/git-changeset";
import { WORKBENCH_DOCK_DROP_TARGET_ID } from "../../../workbench/layout/workbench-drag";
import Draggable, { type DraggableSourceProps } from "../drag/Draggable";
import ContextMenuCapability, { type ContextMenuCapabilityMenuFactory } from "../ContextMenuCapability";
import StateTooltip from "../../ui/StateTooltip";
import { tooltip } from "../../ui/tooltip-attributes";
import { FileAddIcon, FileDeleteIcon, FileMoveIcon, FileUpdateIcon } from "../workbench-icons";

const STATUS = {
  A: { Icon: FileAddIcon, label: "Added" },
  D: { Icon: FileDeleteIcon, label: "Deleted" },
  R: { Icon: FileMoveIcon, label: "Renamed" },
  M: { Icon: FileUpdateIcon, label: "Modified" },
  T: { Icon: FileUpdateIcon, label: "Type changed" },
} as const;

export function WorkbenchGitFileTotals({ files }: { files: readonly Pick<GitChangesetFile, "additions" | "deletions">[] }) {
  const added = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const removed = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  return <span className="inline-flex gap-2 text-xs tabular-nums">
    <span className="text-emerald-700 dark:text-emerald-300">+{added}</span>
    <span className="text-red-700 dark:text-red-300">−{removed}</span>
  </span>;
}

/** Moves focus between rows sharing the nearest `[data-git-file-list]`, selecting as it goes. */
function walk(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const rows = [...event.currentTarget.closest("[data-git-file-list]")?.querySelectorAll<HTMLButtonElement>("button[data-git-file]") ?? []]
    .filter(row => row.getClientRects().length);
  const index = rows.indexOf(event.currentTarget);
  const next = rows[event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
    : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
  next?.focus();
  next?.scrollIntoView({ block: "nearest" });
  next?.click();
}

export default function WorkbenchGitFileRow({ file, active, highlighted = false, leading, onSelect, menu = null }: {
  file: GitChangesetFile;
  active: boolean;
  /** Part of a multi-row pick for a context action. */
  highlighted?: boolean;
  leading?: ReactNode;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Opened by right-click or touch hold. */
  menu?: ContextMenuCapabilityMenuFactory | null;
}) {
  const { Icon, label } = STATUS[file.status];
  const slash = file.path.lastIndexOf("/");
  const actions = useContext(FileActionContext);
  const scope = useContext(FileScopeContext);
  // A file still on disk drags into a dock as its own file view, showing its changes.
  const route = file.status === "D" ? null : actions?.route({ path: file.path, projectId: scope?.projectId ?? null }, scope) ?? null;
  const button = (source: DraggableSourceProps | Record<string, never>) => (
    <button type="button" data-git-file={file.path} aria-current={active ? "true" : undefined} {...source}
      className="flex min-w-0 flex-1 items-start gap-2 rounded-lg py-1.5 text-left focus-visible:outline-2 focus-visible:outline-accent"
      onClick={onSelect} onKeyDown={walk}>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm" {...tooltip(file.path.slice(slash + 1), { whenClipped: true })}>{file.path.slice(slash + 1)}</span>
        {slash >= 0 || file.oldPath ? <span className="block truncate text-xs text-fg/muted"
          {...tooltip(`${file.oldPath ? `${file.oldPath} → ` : ""}${slash >= 0 ? file.path.slice(0, slash) : ""}`, { whenClipped: true })}>
          {file.oldPath ? `${file.oldPath} → ` : ""}{slash >= 0 ? file.path.slice(0, slash) : ""}
        </span> : null}
      </span>
      <span className="flex shrink-0 items-center gap-2 pt-0.5 text-xs tabular-nums">
        {file.binary ? null : <>
          {file.additions ? <span className="text-emerald-700 dark:text-emerald-300">+{file.additions}</span> : null}
          {file.deletions ? <span className="text-red-700 dark:text-red-300">−{file.deletions}</span> : null}
        </>}
        <span className="inline-flex text-fg/muted" {...tooltip(<StateTooltip states={[{
          icon: <Icon className="text-fg/muted" size={14} />, label, detail: file.binary ? "Binary file" : undefined,
        }]} />)}><Icon size={12} /></span>
      </span>
    </button>
  );
  return <ContextMenuCapability menu={menu}><div className={`
    flex min-w-0 items-center gap-1 rounded-lg px-1
    ${active || highlighted ? "bg-accent-soft" : "hover:bg-accent-soft/40"}
  `}>
    {leading}
    {route ? (
      <Draggable dropTargetIds={[WORKBENCH_DOCK_DROP_TARGET_ID]} label={file.path.slice(slash + 1)} payload={{ route, type: "view" }}>
        {button}
      </Draggable>
    ) : button({})}
  </div></ContextMenuCapability>;
}
