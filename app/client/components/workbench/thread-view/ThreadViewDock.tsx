/*
 * Exports:
 * - default ThreadViewDock: a thread view's dock, wired to the app: its tabs and focus live in the url (put back from the
 *   thread's saved dock when the url names none), its layout in app client state; the thread's live vis pages open as
 *   tabs (closing one ends it), the file the agent is editing opens as the preview tab, and dropped files and threads
 *   open as kept tabs. Tabs show the app's own file, git and thread views.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import {
  createFileRoute, createHomeThreadRoute, formatVisDockTab, formatWorkbenchRouteDock, parseVisDockTab, type WorkbenchRouteDock,
} from "workbench-shared/workbench/navigation/workbench-route";
import { WorkbenchTabStrip } from "workbench-shared/workbench/navigation/workbench-tabs";
import { getWorkbenchFileKind } from "workbench-shared/workbench/project/tree-utils";
import type { WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";
import useWorkspaceObservation from "../../../workbench/app/use-workspace-observation";
import { toProjectRelativeFilePath } from "../../../workbench/markdown/markdown-links";
import { useWorkbenchNavigate, useWorkbenchNavigationState } from "../../../workbench/navigation/use-workbench-project-navigation";
import useThreadDockState, { type ThreadDockLayout } from "../../../workbench/thread/thread-dock-state";
import WorkbenchCodeFileView from "../code/WorkbenchCodeFileView";
import WorkbenchImageFileView from "../image/WorkbenchImageFileView";
import WorkbenchFilePanel from "../layout/WorkbenchFilePanel";
import WorkbenchSvgEditorView from "../svg/WorkbenchSvgEditorView";
import { useThread } from "../use-thread";
import { useTranscript } from "../use-transcript";
import WorkbenchWorkspaceContext, { useWorkbenchDaemonClient } from "../WorkbenchWorkspaceContext";
import WorkbenchLoadingSpinner from "../WorkbenchLoadingSpinner";
import ThreadDock, { type ThreadDockFileView, type ThreadDockItem, type ThreadDockView } from "./ThreadDock";
import ThreadScrollViewport from "./ThreadScrollViewport";
import ThreadView from "./ThreadView";
import ThreadVisPage from "./ThreadVisPage";

type DockProps = ComponentProps<typeof ThreadDock>;

/** A project path from a file change, which agents may name absolutely. */
function projectPath(path: string, rootPath: string) {
  return /^(?:[a-z]:)?[\\/]/iu.test(path) ? toProjectRelativeFilePath(path, rootPath) : path.replace(/\\/gu, "/");
}

/** Another thread in a dock tab: its own transcript and composer in its own scroller. */
function DockThread({ threadId }: { threadId: NonNullable<Extract<ThreadDockItem, { kind: "thread" }>["threadId"]> }) {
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

export default function ThreadViewDock({ header, projectId, projectRootPath, target, thread, threadViewportRef }: {
  header: DockProps["header"];
  threadViewportRef: DockProps["threadViewportRef"];
  projectId: string;
  projectRootPath: string;
  /** The shown root thread; drafts and new threads have no dock to save. */
  target: WorkbenchThreadRouteTarget | null;
  thread: DockProps["thread"];
}) {
  const threadId = target?.kind === "provider" ? target.threadId : null;
  const { current, navigation, strip: shellStrip } = useWorkbenchNavigationState();
  const navigate = useWorkbenchNavigate();
  const saved = useThreadDockState(threadId);
  const urlDock = current.view === "thread" ? current.dock ?? null : null;
  const urlDockText = urlDock ? formatWorkbenchRouteDock(urlDock) : "";

  // The shell's strip stays exactly as it is; only the dock part of the url changes.
  const showDock = useCallback((dock: WorkbenchRouteDock | null, replace: boolean) => {
    navigate({ ...current, dock: dock ?? undefined }, { replace, tab: { strip: shellStrip } });
  }, [current, navigate, shellStrip]);
  // Arriving at a thread whose url names no dock puts its saved dock back into the url; after that the url owns the
  // tabs and every change to them is saved.
  const restoredFor = useRef<string | null>(null);
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (!threadId) return;
    if (restoredFor.current !== threadId) {
      restoredFor.current = threadId;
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
  }, [threadId, urlDockText]);

  // A resize drags through many sizes; the dock follows each, and only where it comes to rest is saved.
  const [resizing, setResizing] = useState<Partial<ThreadDockLayout>>({});
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (settle.current) clearTimeout(settle.current); }, []);
  const [picked, setPicked] = useState<{ threadId: string | null; value: ThreadDockView["picked"] }>({ threadId, value: {} });
  const layout = { ...saved.layout, ...resizing };
  const view: ThreadDockView = {
    ...layout,
    strip: urlDock?.strip ?? WorkbenchTabStrip.empty,
    focus: urlDock?.focus ?? null,
    picked: picked.threadId === threadId ? picked.value : {},
  };
  const onView: DockProps["onView"] = next => {
    const { strip, focus, picked: nextPicked, width, height, ...rest } = next;
    if (strip !== undefined || focus !== undefined) {
      const nextStrip = strip ?? view.strip;
      // Choosing a tab is a step back can return from; reshaping the strip replaces the step.
      showDock(nextStrip.tabs.length ? { strip: nextStrip, focus: focus === undefined ? view.focus : focus } : null, strip !== undefined);
    }
    if (nextPicked) setPicked({ threadId, value: nextPicked });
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
  const sessionByTab = new Map(sessions.map(session => [formatVisDockTab(session.path), session]));

  // Each vis the agent starts opens as a kept tab once; closing it ends it.
  const opened = useRef<{ threadId: string | null; sessions: Set<string> }>({ threadId, sessions: new Set() });
  if (opened.current.threadId !== threadId) opened.current = { threadId, sessions: new Set() };
  const unopened = sessions.filter(session => !opened.current.sessions.has(session.sessionId));
  const unopenedKey = unopened.map(session => session.sessionId).join("\0");
  useEffect(() => {
    // Waits for the saved dock to be back in the url, so the new tabs join it.
    const restoring = !urlDock && Boolean(saved.dock?.strip.tabs.length);
    if (!unopened.length || restoredFor.current !== threadId || restoring) return;
    let strip = view.strip;
    for (const session of unopened) {
      opened.current.sessions.add(session.sessionId);
      strip = WorkbenchTabStrip.open(strip, formatVisDockTab(session.path), { durable: true, focused: view.focus });
    }
    if (strip !== view.strip) showDock({ strip, focus: formatVisDockTab(unopened.at(-1)!.path) }, true);
  }, [unopenedKey, threadId, urlDockText]);

  // The file the agent is editing in its live turn opens as the preview tab and follows the agent.
  // Only these two facts re-render the dock (and the thread column it draws), never each transcript event.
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
  const agentPath = agentChange ? projectPath(agentChange, projectRootPath) : null;
  const fileTab = (path: string) => navigation.tabFor(createFileRoute(projectId, path), current) ?? null;
  const agentFocus = agentPath ? fileTab(agentPath) : null;

  const itemFor = (tab: string): ThreadDockItem | null => {
    const visPath = parseVisDockTab(tab);
    if (visPath !== null) return { kind: "vis", id: tab, path: visPath, ended: !sessionByTab.has(tab) };
    const route = navigation.routeForTab(tab);
    if (route.view === "file") return { kind: "view", id: tab, path: route.filePath };
    if (route.view === "git") return { kind: "git", id: tab, route, location: navigation.gitLocationFor(route) };
    if (route.view === "thread") {
      const routeTarget = route.threadTarget;
      return { kind: "thread", id: tab, route, threadId: routeTarget?.kind === "provider" || routeTarget?.kind === "subagent" ? routeTarget.threadId : null };
    }
    return null;
  };
  const items = [...new Set([...view.strip.tabs, ...agentFocus ? [agentFocus] : []])].flatMap(tab => itemFor(tab) ?? []);

  const fileView = (path: string, { picking }: ThreadDockFileView): ReactNode => {
    const route = createFileRoute(projectId, path);
    const location = navigation.fileLocationFor(route);
    switch (getWorkbenchFileKind(path)) {
      case "svg": return <WorkbenchSvgEditorView key={path} location={location} path={path} picking={picking} showChanges />;
      case "markdown": return <WorkbenchFilePanel location={location} path={path} picking={picking} reviewHeadChanges route={route} />;
      case "image": return <WorkbenchImageFileView location={location} path={path} />;
      case "code": return <WorkbenchCodeFileView location={location} path={path} picking={picking} />;
    }
  };
  const visView: DockProps["visView"] = (item, reload) => {
    const session = sessionByTab.get(item.id);
    if (!session || !threadId) return null;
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
    <ThreadDock
      agentFocus={agentFocus}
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
      onOpenFile={fileTab}
      onOpenThread={(dropped, ownerProjectId) => navigation.tabFor(createHomeThreadRoute(ownerProjectId, dropped), current) ?? null}
      onView={onView}
      status={working ? "working" : "completed"}
      thread={thread}
      threadViewportRef={threadViewportRef}
      threadView={item => item.threadId ? <DockThread threadId={item.threadId} /> : null}
      view={view}
      visView={visView}
    />
  );
}
