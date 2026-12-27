/*
 * Exports:
 * - default AppWorkspaceNode: own cross-daemon connections, queries, draft launch, attachment delivery, thread pins and snoozes, peer Git sync, the agent
 *   relay (telling daemons whenever the user's availability changes, and showing its own daemon's agents this app's view of their
 *   threads), presentation import, and this app's reload ownership for its daemon's `wb dirt`.
 */
import ReloadableNode from "workbench-shared/reload/ReloadableNode";
import WorkbenchDaemonSources from "../workspace/WorkbenchDaemonSources";
import WebSocketTrafficBuffer from "workbench-shared/process/WebSocketTrafficBuffer";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { ReloadOwnershipAnswer } from "workbench-shared/process/reload-ownership-exchange";
import WorkbenchWorkspaceController from "../workspace/WorkbenchWorkspaceController";
import WorkbenchWorkspaceThreads from "../workspace/WorkbenchWorkspaceThreads";
import WorkbenchWorkspaceDrafts from "../workspace/WorkbenchWorkspaceDrafts";
import WorkbenchAttachmentTransfers from "../workspace/WorkbenchAttachmentTransfers";
import WorkbenchGitPeerSync from "../workspace/WorkbenchGitPeerSync";
import WorkbenchGitPeerRelay from "../workspace/WorkbenchGitPeerRelay";
import WorkbenchAgentRelay from "../workspace/WorkbenchAgentRelay";
import WorkbenchAgentAppView from "../workspace/WorkbenchAgentAppView";
import WorkbenchPresentationImportController from "../state/WorkbenchPresentationImportController";
import WorkbenchThreadPlacementController from "../state/WorkbenchThreadPlacementController";
import type { AppProcessContext } from "./app-process-context";
import type { AppRuntimeObjects } from "./app-runtime-objects";
import AppHttpNode from "./AppHttpNode";

export default ReloadableNode.define<AppProcessContext, AppRuntimeObjects, never>()({
  access: "operator",
  children: [AppHttpNode],
  create: (context, build) => {
    let admitting = true;
    const canAdmit = () => admitting;
    const presentation = build.get("presentation");
    const log: ProcessLogPort = entry => build.get("logger").log("app", entry);
    // Browser frames for `wb socket spy`: recorded by the HTTP node's sockets, read through the attached daemon.
    const socketTraffic = new WebSocketTrafficBuffer();
    // The relay answers through the sources it is built from, so their requests reach it once it exists.
    let agentRelay: WorkbenchAgentRelay | null = null;
    const relayStarting = (): never => { throw new Error("The app relay is starting."); };
    const database = build.get("database");
    const availability = build.get("userAvailability");
    let stopObservingAvailability: (() => void) | null = null;
    const sources = new WorkbenchDaemonSources({
      network: build.get("network"), log, traffic: socketTraffic,
      knownDaemons: { read: () => database.readKnownDaemons(), remember: daemon => database.rememberDaemon(daemon) },
      reloadOwnership: query => context.runRuntimeObject("reloadDirt", (dirt): ReloadOwnershipAnswer => {
        if (query.action === "paths") return { kind: "owners", ...dirt.owners(query.paths) };
        const owned = dirt.ownedSources(query.scope);
        return owned ? { kind: "owns", ...owned } : { kind: "unknown" };
      }),
      relay: {
        answer: async (source, request, accept) => await (agentRelay ?? relayStarting()).answer(source, request, accept),
        presence: (source, standby) => (agentRelay ?? relayStarting()).presence(source, standby),
      },
    });
    const workspaceThreads = new WorkbenchWorkspaceThreads({ sources, presentation, log, canProject: canAdmit });
    const threadPlacements = new WorkbenchThreadPlacementController({
      sources, presentation, threads: workspaceThreads, log, canProject: canAdmit,
    });
    const workspace = new WorkbenchWorkspaceController({
      sources, presentation, placements: threadPlacements, log, canProject: canAdmit,
    });
    const attachmentTransfers = new WorkbenchAttachmentTransfers({ sources, state: build.get("state") });
    const workspaceDrafts = new WorkbenchWorkspaceDrafts({
      sources, presentation, transfers: attachmentTransfers, log, canAdmit,
      origin: () => context.appPort.current?.()?.appOrigin ?? null,
    });
    const presentationImport = new WorkbenchPresentationImportController({
      sources, presentation, logger: build.get("logger"), canAdmit,
    });
    const gitPeerRelay = new WorkbenchGitPeerRelay({ sources });
    const peerSync = new WorkbenchGitPeerSync({ sources, workspace, relay: gitPeerRelay, log });
    const relayLifetime = new AbortController();
    const appView = new WorkbenchAgentAppView({
      presentation, state: build.get("state"),
      deliver: (daemonId, upload) => attachmentTransfers.deliver(daemonId, upload, relayLifetime.signal),
    });
    const relay = agentRelay = new WorkbenchAgentRelay({
      sources, threads: workspaceThreads, workspace, appView,
      fetchPeer: (daemonId, question) => peerSync.fetchForAgent(daemonId, question),
      cloneInto: (daemonId, request) => peerSync.cloneIntoForAgent(daemonId, request),
      sendArc: (daemonId, request) => peerSync.sendArcForAgent(daemonId, request),
      mirror: (daemonId, request, cloneTo) => peerSync.mirrorForAgent(daemonId, request, cloneTo),
      userAvailable: () => availability.available(),
      signal: relayLifetime.signal,
    });
    const dispose = async () => {
      stopObservingAvailability?.();
      stopObservingAvailability = null;
      relayLifetime.abort(new Error("The app relay is reloading."));
      peerSync.dispose();
      gitPeerRelay.dispose();
      const importing = presentationImport.close();
      const launching = workspaceDrafts.dispose();
      threadPlacements.dispose();
      workspaceThreads.dispose();
      workspace.dispose();
      // Retire transport before draining accepted work. Uncertain launches retain
      // their durable launch ID for the replacement owner to reconcile.
      attachmentTransfers.dispose();
      sources.dispose();
      await Promise.all([importing, launching]);
    };
    return {
      beginHandoff: () => ({
        waitForIdle: async () => {
          admitting = false;
          await Promise.all([presentationImport.drain(), workspaceDrafts.drain()]);
        },
        expire: () => undefined,
        detach: () => undefined,
        resume: () => {
          admitting = true;
          workspace.resumeProjection();
          workspaceThreads.resumeProjection();
          threadPlacements.resumeProjection();
          presentationImport.resumeAdmission();
        },
        commit: dispose,
      }),
      registrations: {
        sources, socketTraffic, workspace, workspaceThreads, threadPlacements, workspaceDrafts, attachmentTransfers,
        gitPeers: peerSync, presentationImport, agentRelay: relay,
      },
      start: () => {
        workspace.start();
        workspaceThreads.start();
        threadPlacements.start();
        void presentationImport.start();
        workspaceDrafts.start();
        sources.start();
        stopObservingAvailability = availability.subscribe(() => sources.resendPresence());
      },
      dispose,
    };
  },
  description: "Reload app-owned daemon connections, workspace queries and semantic operations.",
  lifecycle: "handoff",
  provides: [
    "sources", "socketTraffic", "workspace", "workspaceThreads", "threadPlacements", "workspaceDrafts", "attachmentTransfers",
    "gitPeers", "presentationImport", "agentRelay",
  ],
  requires: ["database", "network", "presentation", "logger", "userAvailability", "state"],
  safeAll: false,
  scope: "client:workspace",
});
