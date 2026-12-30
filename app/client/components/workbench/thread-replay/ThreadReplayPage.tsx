/*
 * Exports:
 * - default ThreadReplayPage: `/agent/thread-replay/<threadId>`: replay one stored thread through the real thread view,
 *   status row and composer on a second app connection, with play, speed, turn and restart controls. Everything but
 *   the replayed transcript and status is live; nothing the replay shows can write to the thread or app state.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  workbenchTranscriptOperations,
  type WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { DaemonIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { WorkbenchClient, type MountedWorkbenchClient } from "../../../WorkbenchClient";
import { useAppliedAppearance } from "../../../workbench/app/document-appearance";
import WorkbenchAppRpcClient from "../../../workbench/app/WorkbenchAppRpcClient";
import WorkbenchAppRpcContext from "../../../workbench/app/WorkbenchAppRpcContext";
import { WorkbenchNetworkClientContext } from "../../../workbench/app/WorkbenchNetworkClient";
import WorkbenchWorkspaceClient from "../../../workbench/app/WorkbenchWorkspaceClient";
import WorkbenchClientStateController from "../../../workbench/state/WorkbenchClientStateController";
import { createComposerProfilePersistence, createComposerProfileTargetPersistence } from "../../../workbench/state/composer-profile-api";
import ThreadReplayHistory from "../../../workbench/thread/thread-replay/ThreadReplayHistory";
import ThreadReplaySocket from "../../../workbench/thread/thread-replay/ThreadReplaySocket";
import ThreadReplaySource, { type ThreadReplaySpeed } from "../../../workbench/thread/thread-replay/ThreadReplaySource";
import WorkbenchDragProvider from "../drag/WorkbenchDragProvider";
import WorkbenchSearchProvider from "../search/WorkbenchSearchProvider";
import ThreadScrollViewport from "../thread-view/ThreadScrollViewport";
import ThreadView from "../thread-view/ThreadView";
import { useSettings } from "../use-settings";
import { useThread } from "../use-thread";
import WorkbenchClientProvider from "../WorkbenchClientProvider";
import WorkbenchClientStateProvider from "../WorkbenchClientStateProvider";
import { useWorkbenchClientStateController } from "../workbench-client-state-context";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import WorkbenchComposerProfileProvider from "../WorkbenchComposerProfileProvider";
import WorkbenchComposerProfileRegistryProvider from "../WorkbenchComposerProfileRegistryProvider";
import WorkbenchContextMenuProvider from "../WorkbenchContextMenuProvider";
import WorkbenchLoadingSpinner from "../WorkbenchLoadingSpinner";
import WorkbenchSidebarPreferencesProvider from "../WorkbenchSidebarPreferencesProvider";
import WorkbenchWorkspaceContext, {
  WorkbenchDaemonAssetOriginContext, WorkbenchOperationsContext,
} from "../WorkbenchWorkspaceContext";

const SPEEDS: readonly ThreadReplaySpeed[] = [1, 4, 16, "max"];
const SETTINGS_RECORDS = new Set(["globalPreference", "logicalProjectPreference"]);

/** Stored turns of the thread through the live connection: the newest one, or the named ones. */
async function readTurns(workspace: WorkbenchWorkspaceClient, threadId: string, turnIds?: string[]): Promise<WorkbenchTranscriptSnapshot | null> {
  const result = workbenchTranscriptOperations.read.conformResult(await workspace.rpc.requestRaw({
    method: "workspace/transcript",
    params: { kind: "read", params: { threadId, turnLimit: Math.max(1, turnIds?.length ?? 1), protocolVersion: 4, ...turnIds ? { turnIds } : {} } },
  }));
  return "data" in result ? result.data.snapshot : null;
}

/** The thread's turn list with its newest turn; every read lists all turns, and the replay loads the rest as it goes. */
async function readHistory(workspace: WorkbenchWorkspaceClient, threadId: string) {
  const catalog = await readTurns(workspace, threadId);
  if (!catalog?.turns.length) throw new Error("This thread has no stored transcript.");
  return new ThreadReplayHistory(catalog, turnIds => readTurns(workspace, threadId, turnIds));
}

interface ReplayMount {
  client: MountedWorkbenchClient;
  rpc: WorkbenchAppRpcClient;
  source: ThreadReplaySource;
  state: WorkbenchClientStateController;
  workspace: WorkbenchWorkspaceClient;
}

function mountReplay(threadId: string, history: ThreadReplayHistory, settings: WorkbenchClientStateController): ReplayMount {
  const sockets = new Set<ThreadReplaySocket>();
  const source = new ThreadReplaySource(history, (subscriptionId, update) => {
    for (const socket of sockets) socket.publish(subscriptionId, update);
  });
  const rpc = new WorkbenchAppRpcClient({
    socket: url => {
      const socket = new ThreadReplaySocket(url, { threadId, source });
      sockets.add(socket);
      socket.addEventListener("close", () => sockets.delete(socket));
      return socket as unknown as WebSocket;
    },
  });
  const workspace = new WorkbenchWorkspaceClient(rpc);
  // The user's own settings apply; the replay keeps any change it makes to itself.
  const state = new WorkbenchClientStateController({ mode: "memory" });
  for (const record of settings.getSnapshot().records) if (SETTINGS_RECORDS.has(record.kind)) void state.put(record);
  const client = WorkbenchClient({ workspace, appRpc: rpc, clientStateController: state });
  rpc.start();
  void workspace.connect();
  return { client, rpc, source, state, workspace };
}

function disposeReplay(mount: ReplayMount) {
  mount.source.dispose();
  mount.client.dispose();
  mount.state.dispose();
  mount.workspace.dispose();
  mount.rpc.dispose();
}

function ReplayControls({ source }: { source: ThreadReplaySource }) {
  const clock = useSyncExternalStore(source.subscribe, source.getClock, source.getClock);
  const turn = clock.turnStarts.findLastIndex(start => start <= clock.at);
  const elapsed = Math.round((clock.at - clock.start) / 1000);
  const button = "rounded px-2.5 py-1 text-sm hover:bg-fg/7 focus-visible:outline-2 focus-visible:outline-accent";
  return (
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-fg/10 px-4 py-2 text-sm">
      <button className={button} onClick={() => clock.playing ? source.pause() : source.play()}>{clock.playing ? "Pause" : "Play"}</button>
      <button className={button} onClick={() => source.seek(clock.start)}>Restart</button>
      <label className="flex items-center gap-1.5">Speed
        <select className="rounded border border-fg/15 bg-transparent px-1.5 py-0.5" value={String(clock.speed)}
          onChange={event => source.setSpeed(SPEEDS.find(speed => String(speed) === event.target.value) ?? clock.speed)}>
          {SPEEDS.map(speed => <option key={speed} value={String(speed)}>{speed === "max" ? "max" : `${speed}x`}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1.5">Gap
        <input className="w-16 rounded border border-fg/15 bg-transparent px-1.5 py-0.5 tabular-nums" type="number" min={0} step={50}
          value={clock.gapMs} onChange={event => source.setGap(event.target.valueAsNumber)} />ms
      </label>
      <label className="flex items-center gap-1.5">Turn
        <select className="rounded border border-fg/15 bg-transparent px-1.5 py-0.5" value={Math.max(0, turn)}
          onChange={event => source.seek(clock.turnStarts[Number(event.target.value)] ?? clock.start)}>
          {clock.turnStarts.map((_, index) => <option key={index} value={index}>{index + 1}</option>)}
        </select>
      </label>
      <span className="text-fg/muted tabular-nums">{`${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`}</span>
      {clock.error ? <span role="alert" className="text-danger">{clock.error}</span> : null}
    </header>
  );
}

/** The providers the app shell gives a thread view, bound to the replay's own client. */
function ReplayShell({ mount, threadId }: { mount: ReplayMount; threadId: string }) {
  const mounted = mount.client;
  // The owner lookup builds a fresh context each read; its daemon and project say when it changed.
  const readKey = useCallback(() => {
    const owner = mounted.threadContextFor(threadId);
    return owner ? `${owner.daemonId}\0${owner.project.id}` : "";
  }, [mounted, threadId]);
  const key = useSyncExternalStore(mounted.subscribeChanges, readKey, readKey);
  const context = useMemo(() => key ? mounted.threadContextFor(threadId) ?? null : null, [key, mounted, threadId]);
  const scopeKey = context?.daemonId ?? "attached";
  const profiles = useWorkbenchComposerProfiles.registry()?.(scopeKey);
  if (!profiles) throw new Error("The replay requires WorkbenchComposerProfileRegistryProvider.");
  const daemon = context?.daemon ?? null;
  useEffect(() => {
    const source = DaemonIdSchema.safeParse(scopeKey);
    const presentation = mounted.presentationClient;
    if (!daemon || !presentation || !source.success) return;
    void profiles.initializeTargetPersistence(createComposerProfileTargetPersistence(daemon, presentation, source.data));
    void profiles.initializePersistence(createComposerProfilePersistence(daemon));
    return () => { profiles.disconnectPersistence(); };
  }, [daemon, mounted, profiles, scopeKey]);
  return (
    <WorkbenchNetworkClientContext.Provider value={mounted.networkClient ?? null}>
      <WorkbenchClientProvider client={{ controls: mounted.controls, mounted }}>
        <WorkbenchOperationsContext.Provider value={mounted.controls.daemon ?? null}>
          <WorkbenchDaemonAssetOriginContext.Provider value={context?.assetSource ?? { kind: "unavailable" }}>
            <WorkbenchComposerProfileProvider controller={profiles}>
              <WorkbenchSidebarPreferencesProvider projectId={context?.project.id ?? ""}>
                <WorkbenchContextMenuProvider>
                  <ReplayThread threadId={threadId} />
                </WorkbenchContextMenuProvider>
              </WorkbenchSidebarPreferencesProvider>
            </WorkbenchComposerProfileProvider>
          </WorkbenchDaemonAssetOriginContext.Provider>
        </WorkbenchOperationsContext.Provider>
      </WorkbenchClientProvider>
    </WorkbenchNetworkClientContext.Provider>
  );
}

function ReplayThread({ threadId }: { threadId: string }) {
  const summary = useThread.summary(WorkbenchThreadIdSchema.safeParse(threadId).data ?? null);
  const viewport = useRef<HTMLDivElement>(null);
  const projectId = summary?.location.projectId ?? "";
  if (!projectId) return <WorkbenchLoadingSpinner label="Loading thread" />;
  return (
    <ThreadScrollViewport ref={viewport} className="h-full" contentClassName="flex flex-col" resetKey={`replay:${threadId}`}>
      <ThreadView
        projectFileCandidates={[]} projectFileIndexId={`${projectId}:replay`} projectFilePaths={[]} projectId={projectId}
        projectRootPath="" scrollViewportRef={viewport} threadTarget={{ kind: "provider", threadId: ThreadReferenceSchema.parse(threadId) }}
        useOwnerFileIndex viewInstanceKey={`replay:${threadId}`}
      />
    </ThreadScrollViewport>
  );
}

function ReplayProviders({ children, mount }: { children: ReactNode; mount: ReplayMount }) {
  return (
    <WorkbenchWorkspaceContext.Provider value={mount.workspace}>
      <WorkbenchAppRpcContext.Provider value={mount.rpc}>
        <WorkbenchClientStateProvider controller={mount.state}>
          <WorkbenchDragProvider>
            <WorkbenchSearchProvider>
              <WorkbenchComposerProfileRegistryProvider>{children}</WorkbenchComposerProfileRegistryProvider>
            </WorkbenchSearchProvider>
          </WorkbenchDragProvider>
        </WorkbenchClientStateProvider>
      </WorkbenchAppRpcContext.Provider>
    </WorkbenchWorkspaceContext.Provider>
  );
}

export default function ThreadReplayPage({ threadId }: { threadId: string }) {
  const live = useContext(WorkbenchWorkspaceContext);
  const settings = useWorkbenchClientStateController();
  const appSettings = useSettings();
  useAppliedAppearance({ font: appSettings.get("font"), theme: appSettings.get("theme") });
  const [mount, setMount] = useState<ReplayMount | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!live) return;
    let current: ReplayMount | null = null;
    let cancelled = false;
    void live.connect().then(() => readHistory(live, threadId)).then(history => {
      if (cancelled) return;
      current = mountReplay(threadId, history, settings);
      setMount(current);
    }).catch((failure: unknown) => {
      if (!cancelled) setError(failure instanceof Error ? failure.message.slice(0, 500) : "The thread could not be read.");
    });
    return () => {
      cancelled = true;
      if (current) disposeReplay(current);
    };
  }, [live, settings, threadId]);

  if (error) return <p role="alert" className="p-6 text-danger">{error}</p>;
  if (!mount) return <WorkbenchLoadingSpinner label="Reading thread" />;
  return (
    <main className="flex h-dvh flex-col bg-bg text-text">
      <ReplayControls source={mount.source} />
      <div className="relative min-h-0 flex-1">
        <ReplayProviders mount={mount}>
          <ReplayShell mount={mount} threadId={threadId} />
        </ReplayProviders>
      </div>
    </main>
  );
}
