/*
 * Exports: default WorkbenchGitStashRows: a folder's stashes as sidebar rows that open each one in a git tab, with a hover
 * card and a right-click or hold menu; older ones fold behind a count. Stashes being restored or dropped leave at once, and
 * rows animate in, out and between places.
 */
"use client";
import { memo, useEffect, useMemo, useState } from "react";
import type { GitStashEntry } from "workbench-shared/workbench/git/git-object-contracts";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useGitStashes } from "../../../workbench/git/use-git-refs";
import RouteLink from "../../ui/RouteLink";
import TickText from "../../ui/TickText";
import { tooltip } from "../../ui/tooltip-attributes";
import ContextMenuCapability from "../ContextMenuCapability";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import { sidebarMotionKey } from "../sidebar/SidebarMotionController";
import useSidebarMotion from "../sidebar/use-sidebar-motion";
import { formatThreadRelativeTimestamp } from "../thread-view/thread-view-formatters";
import { ChevronDownIcon, GitStashIcon } from "../workbench-icons";
import type { GitMenuObject } from "./use-git-object-menu";
import WorkbenchGitObjectTooltip from "./WorkbenchGitObjectTooltip";

const SHOWN = 2;

const StashRow = memo(function StashRow({ location, stash, active, href, menuFor }: {
  location: ProjectLocationReference;
  stash: GitStashEntry;
  active: boolean;
  href: string | undefined;
  menuFor: (object: GitMenuObject) => WorkbenchContextMenuDefinition;
}) {
  const object = useMemo<GitMenuObject>(() => ({ kind: "stash", sha: stash.sha, named: Boolean(stash.message) }),
    [stash.message, stash.sha]);
  return <li {...sidebarMotionKey(`stash:${stash.sha}`)}><ContextMenuCapability menu={() => menuFor(object)}>
    <RouteLink href={href} aria-current={active ? "page" : undefined} className={`
      flex min-h-8 items-center gap-2 rounded-lg px-2 text-[0.84rem] transition-colors duration-150
      ${active ? "bg-fg/5 text-text" : "text-fg/muted hover:bg-fg/3 hover:text-text"}
    `} {...tooltip(<WorkbenchGitObjectTooltip location={location} object={object} subject={stash.message} at={stash.createdAt} />, { placement: "right" })}>
      <GitStashIcon size={14} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{stash.message || <em>unnamed stash</em>}</span>
      <TickText className="shrink-0 text-[0.72rem] text-fg/muted" text={formatThreadRelativeTimestamp(stash.createdAt / 1000, Date.now(), "short")} />
    </RouteLink>
  </ContextMenuCapability></li>;
});

export default function WorkbenchGitStashRows({ location, href, activeSha, leaving, onListed, menuFor }: {
  location: ProjectLocationReference;
  href: (sha: string) => string | undefined;
  /** The stash the focused git tab shows. */
  activeSha: string | null;
  /** Stashes the user is restoring or dropping; they leave before the folder confirms it. */
  leaving: ReadonlySet<string>;
  /** The folder listed its stashes anew, so finished removals can trust the list. */
  onListed: () => void;
  menuFor: (object: GitMenuObject) => WorkbenchContextMenuDefinition;
}) {
  const listed = useGitStashes(location);
  useEffect(() => { onListed(); }, [listed, onListed]);
  const [open, setOpen] = useState(false);
  const motion = useSidebarMotion();
  const stashes = listed?.stashes.filter(stash => !leaving.has(stash.sha)) ?? [];
  const active = stashes.findIndex(stash => stash.sha === activeSha);
  // An open stash stays visible even while the older ones are folded.
  const shown = open ? stashes : stashes.filter((_, index) => index < SHOWN || index === active);
  const hidden = stashes.length - shown.length;
  return <ol ref={motion.container} aria-label="Stashes" className={`relative m-0 list-none p-0 ${stashes.length ? "mb-1" : ""}`}>
    <li ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
    {shown.map(stash => <StashRow key={stash.sha} location={location} stash={stash} active={stash.sha === activeSha}
      href={href(stash.sha)} menuFor={menuFor} />)}
    {hidden > 0 || open && stashes.length > SHOWN ? <li {...motion.motionKey("stash:fold")}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-7 w-full items-center gap-2 rounded-lg px-2 text-[0.76rem] text-fg/muted hover:bg-fg/3 hover:text-text">
        <ChevronDownIcon size={12} className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
        {open ? null : <TickText text={`+${hidden}`} />}
      </button>
    </li> : null}
  </ol>;
}
