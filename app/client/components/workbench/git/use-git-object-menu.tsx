/*
 * Exports:
 * - GitObjectOpen: opens a commit, stash or the changes in a git tab, replacing the preview tab or as a kept one.
 * - GitMenuObject: the commit or stash a sidebar row was right-clicked on.
 * - StashLeaving: hears a stash the user restores or drops, from the request to its answer.
 * - default useGitObjectMenu: build the menus history and stash rows open on right-click or hold: open (here or kept), restore
 *   and hold-drop for stashes, copy sha and message. A restore that leaves conflicts opens the changes; a failed move opens
 *   the stash itself.
 */
"use client";
import { useCallback } from "react";
import type { WorkbenchGitObject } from "workbench-shared/workbench/navigation/git-route-target";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { readGitObjectDetail } from "../../../workbench/git/git-object-details";
import { HOLD_CONFIRM_MS } from "../../ui/hold-confirm-mode";
import type { WorkbenchContextMenuDefinition, WorkbenchContextMenuItem } from "../WorkbenchContextMenuContext";
import { useWorkbenchDaemonClient } from "../WorkbenchWorkspaceContext";
import { AppWindowIcon, CopyIcon, EyeIcon, GitStashIcon, TextQuoteIcon, Trash2Icon } from "../workbench-icons";

export type GitObjectOpen = (object: WorkbenchGitObject, tab: "preview" | "durable") => void;
export type GitMenuObject = { kind: "commit" | "stash"; sha: string; named: boolean };

/** A stash the user moved away: it leaves the list at once, `done` once the folder answered, `failed` to bring it back. */
export type StashLeaving = (sha: string, phase: "pending" | "done" | "failed") => void;

export default function useGitObjectMenu(location: ProjectLocationReference, open: GitObjectOpen, onStashLeaving: StashLeaving) {
  const daemon = useWorkbenchDaemonClient();
  return useCallback((object: GitMenuObject): WorkbenchContextMenuDefinition => {
    const target = { kind: object.kind, sha: object.sha };
    const copy = (text: string) => { void navigator.clipboard.writeText(text); };
    const move = async (action: "restoreStash" | "dropStash") => {
      onStashLeaving(object.sha, "pending");
      try {
        const result = await daemon.git.mutateRef({ projectId: location.projectId, action, sha: object.sha });
        onStashLeaving(object.sha, "done");
        if (result.status === "complete" && result.conflicts.length) open({ kind: "changes" }, "preview");
      } catch {
        onStashLeaving(object.sha, "failed");
        open(target, "preview");
      }
    };
    const stashItems: WorkbenchContextMenuItem[] = object.kind === "stash" ? [
      { id: "restore", icon: <GitStashIcon size={16} />, label: "Restore", onSelect: () => { void move("restoreStash"); } },
      { id: "drop", icon: <Trash2Icon size={16} />, label: "Drop", tone: "danger", holdToConfirmMs: HOLD_CONFIRM_MS.standard,
        onSelect: () => { void move("dropStash"); } },
      { id: "stash-separator", kind: "separator" },
    ] : [];
    const items: WorkbenchContextMenuItem[] = [
      { id: "open", icon: <EyeIcon size={16} />, label: "Open", onSelect: () => open(target, "preview") },
      { id: "open-kept", icon: <AppWindowIcon size={16} />, label: "Open in new tab", onSelect: () => open(target, "durable") },
      { id: "open-separator", kind: "separator" },
      ...stashItems,
      { id: "copy-sha", icon: <CopyIcon size={16} />, label: "Copy SHA", onSelect: () => copy(object.sha) },
      { id: "copy-message", icon: <TextQuoteIcon size={16} />, label: "Copy message", disabled: !object.named, onSelect: () => {
        void readGitObjectDetail(daemon, location, target)
          .then(detail => copy(detail.body ? `${detail.subject}\n\n${detail.body}` : detail.subject), () => undefined);
      } },
    ];
    return { id: `git-${object.kind}:${object.sha}`, label: object.kind === "stash" ? "Stash" : "Commit", items };
  }, [daemon, location, onStashLeaving, open]);
}
