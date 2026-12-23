/*
 * Exports:
 * - WorkbenchTabKindProps: the destination of one tab and the strip's frame facts.
 * - workbenchTabKinds: per-view tab renderers naming the destination with its icon, live state, project row and extra
 *   actions; thread and unsent draft tabs rename in place; draft tabs name their rename or prompt and folder like their
 *   sidebar row, reading as working while they launch; git tabs
 *   name their changes, commit or stash under their own folder.
 */
"use client";

import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import type { IconProps } from "../SvgIcon";

import type { DraftId } from "workbench-shared/workbench/identity";
import type { WorkbenchRoute, WorkbenchRouteView } from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { createDraftTitle } from "workbench-shared/workbench/thread/thread-state";
import { describeThreadEntry } from "../thread-entry-presentation";
import { getWorkbenchThreadStatusClassName } from "../workbench-thread-status-colors";
import ThreadTitleInput from "../ThreadTitleInput";
import { useProject } from "../use-projects";
import { useThread } from "../use-thread";
import WorkbenchProjectLabel from "../WorkbenchProjectLabel";
import WorkbenchClientContext from "../workbench-client-context";
import {
  BookBookmarkIcon, DraftThreadIcon, FolderClosedIcon, GearIcon, StatsIcon, WorkingThreadIcon,
} from "../workbench-icons";
import FileKindIcon from "../file-kind-icon";
import { folderOf } from "../../../workbench/file/use-folder-entries";
import { threadHoverTooltip } from "../thread-hover-tooltip";
import { tooltip } from "../../ui/tooltip-attributes";
import WorkbenchGitTabLabel from "../git/WorkbenchGitTabLabel";
import { WorkbenchGitTarget } from "workbench-shared/workbench/navigation/git-route-target";
import WorkbenchShellTab, { type WorkbenchShellTabFrameProps } from "./WorkbenchShellTab";
import { ThreadAgentNamedTitle, useLeadingAgentName } from "../thread-view/ThreadAgentName";

export interface WorkbenchTabKindProps {
  frame: WorkbenchShellTabFrameProps;
  route: WorkbenchRoute;
}

const ICON_SIZE = 14;
const noSubscription = () => () => {};

function fileName(path: string) {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

/** A tab labelled by its last path segment shows the whole path only when folders lead it. */
function pathHover(path: string) {
  return tooltip(path.includes("/") ? path : null, { placement: "bottom" });
}

function staticTab(label: string, Icon: ComponentType<IconProps>) {
  return function StaticTab({ frame }: WorkbenchTabKindProps) {
    return <WorkbenchShellTab {...frame} icon={<Icon size={ICON_SIZE} />} label={label} />;
  };
}

/** The tiny project row a tab shows under its label, the same one sidebar thread rows carry. */
function TabProjectRow({ location }: { location: ProjectLocationReference | null }) {
  const project = useProject.forLocation(location);
  return project ? <WorkbenchProjectLabel project={project} source={location ?? undefined} variant="tab" /> : null;
}

/**
 * A file tab shows its draft's unsaved asterisk, and a preview tab with unsaved work keeps itself open. Turned into its
 * folder index, it names the folder instead.
 */
function FileTab({ frame, route }: WorkbenchTabKindProps) {
  const mounted = useContext(WorkbenchClientContext)?.mounted;
  const location = mounted?.projectNavigator.fileLocationFor(route) ?? null;
  const drafts = location ? mounted?.files.draftsFor(location) ?? null : null;
  const path = route.filePath;
  const dirty = useSyncExternalStore(drafts?.subscribe ?? noSubscription,
    () => drafts?.getBuffer(path)?.dirty ?? false, () => false);
  const { onKeepOpen, preview } = frame;
  useEffect(() => { if (dirty && preview) onKeepOpen(); }, [dirty, onKeepOpen, preview]);
  if (route.fileIndex) {
    const folder = folderOf(path);
    return (
      <WorkbenchShellTab
        {...frame}
        icon={<BookBookmarkIcon size={ICON_SIZE} />}
        label={folder ? fileName(folder) : "index"}
        hover={pathHover(folder)}
        project={<TabProjectRow location={location} />}
      />
    );
  }
  return (
    <WorkbenchShellTab
      {...frame}
      dirty={dirty}
      hover={pathHover(path)}
      icon={<FileKindIcon path={path} size={ICON_SIZE} />}
      label={fileName(path)}
      project={<TabProjectRow location={location} />}
    />
  );
}

/**
 * A draft tab names its rename or saved prompt like its sidebar row, renames only while unsent, and reads as working while
 * its launch connects.
 */
function useDraftTab(draftId: DraftId | null) {
  const mounted = useContext(WorkbenchClientContext)?.mounted;
  const presentation = mounted?.presentationClient ?? null;
  const read = useCallback(() => draftId ? presentation?.draft(draftId) ?? null : null, [draftId, presentation]);
  const current = useSyncExternalStore(presentation?.subscribe ?? noSubscription, read, read);
  // An accepted launch leaves the presentation a moment before its route moves on to the thread.
  const retained = useRef(current);
  if (current) retained.current = current;
  const draft = current ?? (retained.current?.id === draftId ? retained.current : null);
  const location = draft?.target ?? (draftId ? mounted?.draftLocationFor(draftId) : null) ?? null;
  // Read without a lease: the tab must not start the draft's feed, and its document stays current regardless.
  const store = draftId && location ? mounted?.getThreadStore(location.projectId, { kind: "draft", draftId }) ?? null : null;
  const subscribe = useCallback((listener: () => void) => store?.subscribe("summary", listener) ?? (() => {}), [store]);
  const readLaunching = useCallback(() => store?.getSlice("summary").head?.status === "active", [store]);
  const launching = useSyncExternalStore(subscribe, readLaunching, readLaunching);
  return draftId ? {
    draftId, title: draft ? createDraftTitle(draft) : "Draft", location, launching,
    renamable: current?.phase === "unsent" && !launching,
  } : null;
}

function ThreadTab({ frame, route }: WorkbenchTabKindProps) {
  const target = route.threadTarget;
  const threadId = target?.kind === "provider" || target?.kind === "subagent" ? target.threadId : null;
  const thread = useThread.summary(threadId);
  const draft = useDraftTab(target?.kind === "draft" ? target.draftId : null);
  const controls = useContext(WorkbenchClientContext)?.controls ?? null;
  const [renaming, setRenaming] = useState(false);
  const entry = thread?.summary.row ?? null;
  const shown = entry ? describeThreadEntry(entry, { facts: thread?.summary.facts }) : null;
  const title = entry?.title || draft?.title || (target?.kind === "new" ? "New thread" : "Thread");
  const entryThreadId = entry?.threadId ?? null;
  const rename = !controls ? null
    : entryThreadId ? async (nextTitle: string) => await controls.setThreadTitle({ threadId: entryThreadId, title: nextTitle })
      : draft?.renamable ? async (nextTitle: string) => await controls.setPresentationDraftTitle(draft.draftId, nextTitle)
        : null;
  const Icon = shown?.Icon ?? (draft?.launching ? WorkingThreadIcon : DraftThreadIcon);
  const iconClassName = shown?.statusClassName ?? (draft?.launching ? getWorkbenchThreadStatusClassName("working") : undefined);
  const projectId = thread?.location.projectId ?? null;
  const location = thread?.location ?? draft?.location ?? null;
  const name = useLeadingAgentName(entry?.entryKind === "thread" ? entry.name : undefined);
  return (
    <WorkbenchShellTab
      {...frame}
      actions={rename ? [{ id: "rename", label: "Rename", onSelect: () => setRenaming(true) }] : []}
      icon={<Icon className={iconClassName} size={ICON_SIZE} />}
      label={renaming && rename
        ? <ThreadTitleInput className="w-[12rem]" onDone={() => setRenaming(false)} onSave={rename} title={title} />
        : name ? <ThreadAgentNamedTitle name={name} title={title} /> : title}
      onSelectedActivate={rename ? () => setRenaming(true) : undefined}
      hover={threadHoverTooltip({ thread: entryThreadId && projectId && !renaming ? { projectId, threadId: entryThreadId } : null, title })}
      project={location ? <TabProjectRow location={location} /> : null}
    />
  );
}

/** A git tab names its object (changes, commit or stash, and focused file) under its own folder's project row. */
function GitTab({ frame, route }: WorkbenchTabKindProps) {
  const mounted = useContext(WorkbenchClientContext)?.mounted;
  const location = mounted?.projectNavigator.gitLocationFor(route) ?? null;
  const target = route.gitTarget;
  return <WorkbenchGitTabLabel location={location} object={target?.object ?? WorkbenchGitTarget.changes} path={target?.path ?? null}
    render={({ icon, label, tooltip: content }) => <WorkbenchShellTab {...frame} hover={tooltip(content, { placement: "bottom" })}
      icon={icon} label={label} project={<TabProjectRow location={location} />} />} />;
}

/** Views that are tabs; home and project views are the selection itself. */
export const workbenchTabKinds: Partial<Record<WorkbenchRouteView, ComponentType<WorkbenchTabKindProps>>> = {
  file: FileTab,
  git: GitTab,
  "new-project": staticTab("New project", FolderClosedIcon),
  settings: staticTab("Settings", GearIcon),
  stats: staticTab("Statistics", StatsIcon),
  thread: ThreadTab,
};
