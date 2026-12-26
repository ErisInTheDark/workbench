/*
 * Exports:
 * - default WorkbenchViewDock: any view's dock, wired to the app: its tabs and focus live in the url (put back from the
 *   view's saved dock when the url names none), its layout in app client state. A thread's vis pages open as tabs
 *   (closing one ends it; an ended one shows its last page) and the file its agent is editing opens as the preview tab.
 *   Dropped destinations and threads open as kept tabs, shown in the app's own file, git, thread and other views.
 *   A thread's file views pick lines into its composer's chips.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import {
  createFileRoute, createHomeThreadRoute, formatVisDockTab, formatWorkbenchRouteDock, parseVisDockTab, type WorkbenchRoute,
  type WorkbenchRouteDock,
} from "workbench-shared/workbench/navigation/workbench-route";
import { WorkbenchTabStrip } from "workbench-shared/workbench/navigation/workbench-tabs";
import { getWorkbenchFileKind } from "workbench-shared/workbench/project/tree-utils";
import type { WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";
import useWorkspaceObservation from "../../../workbench/app/use-workspace-observation";
import useDockLinePicks, { DockLinePicks } from "../../../workbench/dock/dock-line-picks";
import useViewDockState, { viewDockOwner, type ViewDockLayout } from "../../../workbench/dock/view-dock-state";
import { workbenchViewDragLabel } from "../../../workbench/layout/workbench-drag";
import { toProjectRelativeFilePath } from "../../../workbench/markdown/markdown-links";
import { useWorkbenchNavigate, useWorkbenchNavigationState } from "../../../workbench/navigation/use-workbench-project-navigation";
import WorkbenchCodeFileView from "../code/WorkbenchCodeFileView";
import FileKindIcon from "../file-kind-icon";
import WorkbenchImageFileView from "../image/WorkbenchImageFileView";
import WorkbenchFilePanel from "../layout/WorkbenchFilePanel";
import WorkbenchSvgEditorView from "../svg/WorkbenchSvgEditorView";
import ThreadScrollViewport from "../thread-view/ThreadScrollViewport";
import ThreadView from "../thread-view/ThreadView";
import { ThreadVisSnapshot } from "../thread-view/ThreadVisCommandItem";
import ThreadVisPage from "../thread-view/ThreadVisPage";
import { useThread } from "../use-thread";
import { useTranscript } from "../use-transcript";
import { FolderClosedIcon, GearIcon, GitBranchIcon, StatsIcon } from "../workbench-icons";
import WorkbenchWorkspaceContext, { useWorkbenchDaemonClient } from "../WorkbenchWorkspaceContext";
import WorkbenchLoadingSpinner from "../WorkbenchLoadingSpinner";
import WorkbenchDock, { type DockFileView, type DockItem, type DockView } from "./WorkbenchDock";

type DockProps = ComponentProps<typeof WorkbenchDock>;

const ICON_SIZE = 14;

/** A project path from a file change, which agents may name absolutely. */
function projectPath(path: string, rootPath: string) {
  return /^(?:[a-z]:)?[\\/]/iu.test(path) ? toProjectRelativeFilePath(path, rootPath) : path.replace(/\\/gu, "/");
}

/** A view's icon where it is a tab: its own column's on phones, or a dock tab of a view with no richer tab. */
function viewIcon(route: WorkbenchRoute): ReactNode {
  if (route.view === "file") return <FileKindIcon path={route.filePath} size={ICON_SIZE} />;
  if (route.view === "settings") return <GearIcon size={ICON_SIZE} />;
  if (route.view === "stats") return <StatsIcon size={ICON_SIZE} />;
  if (route.view === "git") return <GitBranchIcon size={ICON_SIZE} />;
  return <FolderClosedIcon size={ICON_SIZE} />;
}

/** Another thread in a dock tab: its own transcript and composer in its own scroller. */
function DockThread({ threadId }: { threadId: NonNullable<Extract<DockItem, { kind: "thread" }>["threadId"]> }) {
  const summary = useThread.summary(threadId);
  const viewport = useRef<HTMLDivElement>(null);
  const projectId = summary?.location.projectId ?? "";
  if (!projectId) return <WorkbenchLoadingSpinner label="Loading thread" />;
  return (
    <ThreadScrollViewport ref={viewport} className="h-full" contentClassName="flex flex-col" resetKey={`dock:${threadId}`}>
      <ThreadView
        projectFileCandidates={[]} projectFileIndexId={`${projectId}:dock`} projectFilePaths={[]} projectId={projectId} projectRootPath=""
        scrollViewportRef={viewport} threadTarget={{ kind: "provider", threadId }} useOwnerFileIndex viewInstanceKey={`dock:${threadId}`}
      />
    </ThreadScrollViewport>
  );
}

export default function WorkbenchViewDock({ column, columnViewportRef, header, projectId, projectRootPath, routeView, target }: {
  header: DockProps["header"];
  column: DockProps["column"];
  columnViewportRef: DockProps["columnViewportRef"];
  /** The shown view's project, whose files the dock opens. */
  projectId: string;
  projectRootPath: string;
  /** Views with no dock body of their own (settings, statistics…), as the main pane draws them. */
  routeView: (route: WorkbenchRoute) => ReactNode;
  /** The shown root thread, when the view is one; drafts and new threads keep no saved dock. */
  target: WorkbenchThreadRouteTarget | null;
}) {
  const threadId = target?.kind === "provider" ? target.threadId : null;
  const { current, navigation, strip: shellStrip } = useWorkbenchNavigationState();
  const navigate = useWorkbenchNavigate();
  const shownTab = navigation.tabFor(current, current) ?? null;
  const isThread = current.view === "thread";
  const owner = threadId ? viewDockOwner({ threadId }) : !isThread && shownTab ? viewDockOwner({ tab: shownTab }) : null;
  const saved = useViewDockState(owner);
  const urlDock = current.dock ?? null;
  const urlDockText = urlDock ? formatWorkbenchRouteDock(urlDock) : "";

  // The shell's strip stays exactly as it is; only the dock part of the url changes.
  const showDock = useCallback((dock: WorkbenchRouteDock | null, replace: boolean) => {
    navigate({ ...current, dock: dock ?? undefined }, { replace, tab: { strip: shellStrip } });
  }, [current, navigate, shellStrip]);
  // Arriving at a view whose url names no dock puts its saved dock back into the url; after that the url owns the tabs
  // and every change to them is saved.
  const restoredFor = useRef<string | null>(null);
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (!owner || !saved.loaded) return;
    if (restoredFor.current !== owner) {
      restoredFor.current = owner;
      focused.current = urlDock?.focus ?? null;
      if (!urlDock && saved.dock?.strip.tabs.length) {
        showDock(saved.dock, true);
        return;
      }
    }
    // A tab newly focused from elsewhere (a file link, a new vis) shows a hidden dock.
    const focus = urlDock?.focus ?? null;
    const reveal = focus !== null && focus !== focused.current && !saved.layout.open;
    focused.current = focus;
    saved.save({ dock: urlDock, ...reveal ? { layout: { open: true } } : {} });
  }, [owner, saved.loaded, urlDockText]);

  // A resize drags through many sizes; the dock follows each, and only where it comes to rest is saved.
  const [resizing, setResizing] = useState<Partial<ViewDockLayout>>({});
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (settle.current) clearTimeout(settle.current); }, []);
  const layout = { ...saved.layout, ...resizing };
  const view: DockView = {
    ...layout,
    strip: urlDock?.strip ?? WorkbenchTabStrip.empty,
    focus: urlDock?.focus ?? null,
  };
  const onView: DockProps["onView"] = next => {
    const { strip, focus, width, height, ...rest } = next;
    if (strip !== undefined || focus !== undefined) {
      const nextStrip = strip ?? view.strip;
      // Choosing a tab is a step back can return from; reshaping the strip replaces the step.
      showDock(nextStrip.tabs.length ? { strip: nextStrip, focus: focus === undefined ? view.focus : focus } : null, strip !== undefined);
    }
    if (Object.keys(rest).length) saved.save({ layout: rest });
    if (width !== undefined || height !== undefined) {
      const size = { ...width === undefined ? {} : { width }, ...height === undefined ? {} : { height } };
      setResizing(currentSize => ({ ...currentSize, ...size }));
      if (settle.current) clearTimeout(settle.current);
      settle.current = setTimeout(() => {
        saved.save({ layout: size });
        setResizing({});
      }, 400);
    }
  };

  const workspace = useContext(WorkbenchWorkspaceContext);
  const daemon = useWorkbenchDaemonClient();
  const visQuery = useMemo(() => threadId ? { kind: "threadVis" as const, threadId: ThreadReferenceSchema.parse(threadId) } : null, [threadId]);
  const sessions = useWorkspaceObservation(workspace, visQuery).value?.data?.sessions ?? [];
  const sessionByTab = new Map(sessions.map(session => [formatVisDockTab(session), session]));

  // Each vis the agent starts opens as a kept tab once, in place of an ended tab of the same file; closing it ends it.
  const opened = useRef<{ threadId: string | null; sessions: Set<string> }>({ threadId, sessions: new Set() });
  if (opened.current.threadId !== threadId) opened.current = { threadId, sessions: new Set() };
  const unopened = sessions.filter(session => !opened.current.sessions.has(session.sessionId));
  const unopenedKey = unopened.map(session => session.sessionId).join("\0");
  useEffect(() => {
    // Waits for the saved dock to be back in the url, so the new tabs join it.
    const restoring = !urlDock && Boolean(saved.dock?.strip.tabs.length);
    if (!unopened.length || restoredFor.current !== owner || restoring) return;
    let strip = view.strip;
    for (const session of unopened) {
      opened.current.sessions.add(session.sessionId);
      const tab = formatVisDockTab(session);
      const ended = strip.tabs.find(candidate => parseVisDockTab(candidate)?.path === session.path && !sessionByTab.has(candidate));
      strip = ended ? WorkbenchTabStrip.replace(strip, ended, tab) : WorkbenchTabStrip.open(strip, tab, { durable: true, focused: view.focus });
    }
    if (strip !== view.strip) showDock({ strip, focus: formatVisDockTab(unopened.at(-1)!) }, true);
  }, [unopenedKey, owner, urlDockText]);

  // The file a thread's agent is editing in its live turn opens as the preview tab and follows the agent.
  // Only these two facts re-render the dock (and the column it draws), never each transcript event.
  const root = useThread(projectId, target, "view");
  const working = useTranscript.turnsFact(root.store, transcript => transcript.liveTurnId !== null);
  const agentChange = useTranscript.turnsFact(root.store, transcript => {
    const liveTurn = transcript.turns.find(turn => turn.id === transcript.liveTurnId);
    for (const item of [...liveTurn?.items ?? []].reverse()) {
      const path = item.type === "fileChange" ? item.changes.at(-1)?.path : undefined;
      if (path) return path;
    }
    return null;
  });
  const agentPath = threadId && agentChange ? projectPath(agentChange, projectRootPath) : null;
  const tabFor = (route: WorkbenchRoute) => navigation.tabFor(route, current) ?? null;
  const agentFocus = agentPath ? tabFor(createFileRoute(projectId, agentPath)) : null;

  const itemFor = (tab: string): DockItem | null => {
    const vis = parseVisDockTab(tab);
    if (vis) return { kind: "vis", id: tab, ...vis, ended: !sessionByTab.has(tab) };
    const route = navigation.routeForTab(tab);
    if (route.view === "file") return { kind: "view", id: tab, path: route.filePath };
    if (route.view === "git") return { kind: "git", id: tab, route, location: navigation.gitLocationFor(route) };
    if (route.view === "thread") {
      const routeTarget = route.threadTarget;
      return { kind: "thread", id: tab, route, threadId: routeTarget?.kind === "provider" || routeTarget?.kind === "subagent" ? routeTarget.threadId : null };
    }
    if (route.view === "invalid") return null;
    return { kind: "route", id: tab, route, icon: viewIcon(route), label: workbenchViewDragLabel(route) };
  };
  const items = [...new Set([...view.strip.tabs, ...agentFocus ? [agentFocus] : []])].flatMap(tab => itemFor(tab) ?? []);

  const fileView = (path: string, { picking }: DockFileView): ReactNode => {
    const route = createFileRoute(projectId, path);
    const location = navigation.fileLocationFor(route);
    switch (getWorkbenchFileKind(path)) {
      case "svg": return <WorkbenchSvgEditorView key={path} location={location} path={path} picking={picking} showChanges />;
      case "markdown": return <WorkbenchFilePanel location={location} path={path} picking={picking} reviewHeadChanges route={route} />;
      case "image": return <WorkbenchImageFileView location={location} path={path} />;
      case "code": return <WorkbenchCodeFileView location={location} path={path} picking={picking} />;
    }
  };
  // A thread's picks feed its composer's chips; other views have no composer, so their files pick nothing.
  const linePicks = useDockLinePicks(threadId);
  const picking: DockProps["picking"] = threadId ? path => ({
    scope: "lines",
    selected: new Set((linePicks.picks.pending[path] ?? []).map(String)),
    setLines: (ids, included) => linePicks.update(current => DockLinePicks.setLines(current, path, ids.map(Number), included)),
  }) : undefined;
  const visView: DockProps["visView"] = (item, reload) => {
    if (!threadId) return null;
    const session = sessionByTab.get(item.id);
    if (!session) return <ThreadVisSnapshot key={reload} sessionId={item.sessionId} snapshotKind="end" threadId={threadId} />;
    return session.render ? (
      <ThreadVisPage
        bytes={session.render.bytes} controls={session.controls} key={reload} path={session.path} revision={session.render.renderedAt}
        sessionId={session.sessionId} threadId={threadId} title={`Live vis of ${session.path}`} variant="live"
        onControl={(id, value) => {
          void daemon?.threads.vis.control({ threadId, sessionId: session.sessionId, controlId: id, value })
            .catch((error: unknown) => console.error("Saving the vis choice failed.", error));
        }}
      />
    ) : <div aria-hidden="true" className="h-48 animate-pulse rounded-[0.65rem] bg-fg/4 motion-reduce:animate-none" />;
  };

  return (
    <WorkbenchDock
      agentFocus={agentFocus}
      column={column}
      columnTab={isThread ? { status: working ? "working" : "completed" } : { icon: viewIcon(current), label: workbenchViewDragLabel(current) }}
      columnViewportRef={columnViewportRef}
      fileView={fileView}
      header={header}
      items={items}
      onCloseItem={item => {
        const session = item.kind === "vis" ? sessionByTab.get(item.id) : undefined;
        if (!session || !threadId) return;
        void daemon?.threads.vis.end({ threadId, sessionId: session.sessionId })
          .catch((error: unknown) => console.error("Ending the vis session failed.", error));
      }}
      onOpenExternal={path => {
        void daemon?.nativeFiles.open({ absolutePath: null, columnNumber: null, lineNumber: null, path, projectId })
          .catch((error: unknown) => console.error("Unable to open the file in the external editor.", error));
      }}
      onOpenRoute={tabFor}
      onOpenThread={(dropped, ownerProjectId) => tabFor(createHomeThreadRoute(ownerProjectId, dropped))}
      onView={onView}
      picking={picking}
      routeView={item => routeView(item.route)}
      shownTab={shownTab}
      threadView={item => item.threadId ? <DockThread threadId={item.threadId} /> : null}
      view={view}
      visView={visView}
    />
  );
}
