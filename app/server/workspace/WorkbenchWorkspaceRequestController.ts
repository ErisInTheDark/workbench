/*
 * Exports:
 * - default WorkbenchWorkspaceRequestController: own one app caller's named query interests (incl. retargetable thread summary batches each daemon answers whole, projected once per burst of answers, project selections and rows, and folder peer sync) and publication fences; a new sidebar listing waits briefly for every reachable daemon's rows; thread rows carry the app's pins and snoozes; promoted threads join their parent's home folder once; parents' observations gain their children from other daemons; threads networked beyond this app's reach open only as summaries.
 */
import {
  RETARGETABLE_QUERY_KINDS, WorkspaceObserveSchema, WorkspaceReleaseSchema, WorkspaceRetargetSchema, applyThreadSummariesPatch,
  workspaceObservationShape,
  type WorkspaceArchivedThreads, type WorkspaceObservationDelta, type WorkspaceObserve, type WorkspaceObservation,
  type WorkspaceQuery, type WorkspaceRetarget, type WorkspaceThreadRows, type WorkspaceThreadSummaries,
} from "workbench-shared/workbench/workspace/workspace-observation";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import { diffObservationValue } from "workbench-shared/workbench/workspace/observation-patch";
import {
  projectSidebarRow, projectSidebarRowSnapshot, type WorkbenchThreadSidebarRowSnapshot,
} from "workbench-shared/workbench/thread/thread-sidebar-row";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { DaemonId, ProjectId } from "workbench-shared/workbench/identity";
import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchProjectThreadSidebars, WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type { LocatedThreadSummary } from "workbench-shared/workbench/thread/thread-summary";
import type { WorkbenchDraftLaunchStage } from "workbench-shared/workbench/thread/thread-launch";
import { ThreadNetworkAccess } from "workbench-shared/workbench/network/network-access";
import {
  projectLogicalThreadRows, projectWorkbenchThreadMembership, projectWorkspaceThreadMember, type WorkbenchProjectedThreadRow,
} from "workbench-shared/workbench/project/workbench-project-projection";
import type WorkbenchPresentationController from "../state/WorkbenchPresentationController";
import type WorkbenchDaemonSources from "./WorkbenchDaemonSources";
import type WorkbenchDaemonSource from "./WorkbenchDaemonSource";
import type { WorkbenchDaemonTranscriptEvent } from "./WorkbenchDaemonSource";
import type WorkbenchWorkspaceController from "./WorkbenchWorkspaceController";
import type WorkbenchWorkspaceThreads from "./WorkbenchWorkspaceThreads";
import type WorkbenchThreadPlacementController from "../state/WorkbenchThreadPlacementController";
import ThreadPlacement from "workbench-shared/workbench/thread/thread-placement";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type WorkbenchGitPeerSync from "./WorkbenchGitPeerSync";
import type WorkbenchWorkspaceDrafts from "./WorkbenchWorkspaceDrafts";
import { z } from "workbench-shared/schema";
import { WorkspaceCommandSchema, WorkspaceThreadMutationSchema, WorkspaceThreadActionSchema, workspaceCommandRoutes, type WorkspaceThreadActionResult, type WorkspaceThreadMutation } from "workbench-shared/workbench/workspace/workspace-commands";
import { VoiceStartSchema, type VoiceSessionEvent } from "workbench-shared/workbench/voice/voice-session-contract";
import { WorkbenchRpcRequestInterruptedError } from "workbench-shared/workbench/WorkbenchRpcSocketClient";
import { randomUUID } from "node:crypto";
import type { WorkbenchClientNotification } from "workbench-shared/workbench/WorkbenchSocketClient";
import type { WorkbenchHarness, WorkbenchLogicalThreadRow } from "workbench-shared/types";
import {
  WorkspaceLayoutRequestSchema, type WorkspaceLayoutRequest,
} from "workbench-shared/workbench/workspace/workspace-commands";
import {
  createPresentationLayoutMutation, editPresentationHomeOrder, editPresentationProjectOrder,
} from "../state/workbench-presentation-layout";
import {
  getWorkbenchThreadDisplayKey, getWorkbenchThreadDisplaySection,
} from "workbench-shared/workbench/thread/thread-display-order";
import { getProjectQualifiedThreadDisplayKey, parseProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import {
  isWorkbenchThreadPriorityAvailable, WorkbenchThreadStateMutationResultSchema, WorkbenchComposerProfileSlotInputSchema,
} from "workbench-shared/workbench/thread/thread-state";
import {
  WorkspaceTranscriptRequestSchema,
  type WorkspaceTranscriptDemandResult, type WorkspaceTranscriptDemandTarget,
} from "workbench-shared/workbench/workspace/workspace-commands";
import {
  workbenchTranscriptOperations, conformWorkbenchTranscriptUpdated, conformWorkbenchTranscriptStreamed,
  type WorkbenchTranscriptItemSpan, type WorkbenchTranscriptUpdatedParams, type WorkbenchTranscriptStreamedParams,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";

/** One island read: as much as one reservoir refill, so a place fills in a single step. */
const DIRECT_TRANSCRIPT_READ_BYTES = 2 * 1024 * 1024;
import type { TranscriptStreamUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import type { WorkbenchTranscriptReservoirLease } from "./WorkbenchTranscriptReservoir";
import WorkbenchDeliveredTranscriptWindow from "./WorkbenchDeliveredTranscriptWindow";
import type WorkbenchAppReloadOrchestrator from "../runtime/WorkbenchAppReloadOrchestrator";
import { IDLE_DEVICE_RELOAD_OPERATION } from "workbench-shared/reload/device-reload-operation";
import { mergeStatsSections } from "workbench-shared/workbench/stats/workbench-stats-merge";
import { EMPTY_WORKBENCH_STATS_SECTIONS } from "workbench-shared/workbench/stats/workbench-stats-conformance";

type Payload = {
  [Kind in WorkspaceObservation["kind"]]: Omit<
    Extract<WorkspaceObservation, { kind: Kind }>, "subscriptionId" | "generation" | "revision"
  >;
}[WorkspaceObservation["kind"]];
type Observation = ReturnType<WorkbenchDaemonSource["observe"]>;
/** How long a networked-thread check waits for the thread's summary before refusing. */
const SUMMARY_TIMEOUT_MS = 10_000;
/**
 * How long a new sidebar listing waits for daemons still answering, so rows land in their sections at once instead of
 * reshuffling as each daemon answers; a slow daemon's rows then join as they arrive.
 */
const FIRST_ROWS_WAIT_MS = 300;
type Json = z.infer<ReturnType<typeof z.json>>;
interface Interest {
  request: WorkspaceObserve;
  value: WorkspaceObservation;
  /** True while `observe` runs: its return value already carries these changes, so nothing is published. */
  opening: boolean;
  stop: Array<() => void>;
  /** Per-daemon fan-out; stats may read every project on a daemon (null). */
  sources: Map<DaemonId, { projectIds: ProjectId[] | null; observation: Observation }>;
  owner: ReturnType<WorkbenchWorkspaceThreads["observe"]> | null;
  thread: { key: string; observation: Observation } | null;
  /** `threadSummaries`: one retargeted batch per daemon, each carrying every requested thread. */
  summaryBatches: Map<DaemonId, Observation>;
  /** `projectThreads`: the full rows behind the published membership; layout edits resolve against them. */
  threadRows: readonly WorkbenchProjectedThreadRow[];
  /** `projectThreads`: its first rows still wait for every reachable daemon, up to `FIRST_ROWS_WAIT_MS`. */
  holdingFirstRows: boolean;
  gitPeers: ReturnType<WorkbenchGitPeerSync["observe"]> | null;
}
interface TranscriptSubscription {
  source: WorkbenchDaemonSource | null;
  projectId: ProjectId | null;
  threadId: string;
  read: { release(): void } | null;
  lease: WorkbenchTranscriptReservoirLease | null;
  leaseGeneration: number | null;
  pendingDemand: Promise<void> | null;
  requestedCredit: number;
  /**
   * History was read at a place of the browser's choosing, so the delivered window no longer grows only from the
   * reservoir's cursor: every later read goes straight to the daemon, bounded by what the window holds.
   */
  direct: boolean;
  /** Turn extents were asked of this delivery's daemon. */
  sizing: boolean;
  /** Item delivery starts on the lease's first live baseline, once that baseline has refreshed the reservoir. */
  deliveryStarted: boolean;
  /** Live events after that baseline but before the first delivery, replayed onto it rather than dropped. */
  earlyLive: WorkbenchDaemonTranscriptEvent[];
  /** The browser drops stream updates until its baseline, which trails the daemon's by one item delivery. */
  browserBaselined: boolean;
  /** Moments the daemon listed before that baseline, sent right after it. */
  heldMoments: TranscriptStreamUpdate[];
  delivered: WorkbenchDeliveredTranscriptWindow;
  stop: Array<() => void>;
}

function isLiveBaseline(event: WorkbenchDaemonTranscriptEvent) {
  if (event.kind === "transcriptSnapshot") return true;
  if (event.kind !== "transcriptStream") return false;
  const { update } = event.data;
  return update.kind === "absent" || update.kind === "structure" && update.reset;
}

export default class WorkbenchWorkspaceRequestController {
  private readonly interests = new Map<string, Interest>();
  private readonly pendingRefresh = new Set<Interest>();
  private readonly sentPromotions = new Set<string>();
  /** Summary batches whose daemon answers changed since the last projection this turn. */
  private readonly deferredRefresh = new Set<Interest>();
  private refreshing = false;
  private closed = false;
  private readonly cancellation = new AbortController();
  private readonly transcripts = new Map<string, TranscriptSubscription>();
  private readonly providerListeners = new Map<DaemonId, () => void>();
  private readonly voice = new Map<string, {
    source: WorkbenchDaemonSource;
    upstreamId: string;
    release: () => void;
    stop: Array<() => void>;
  }>();

  constructor(private readonly options: {
    workspace: WorkbenchWorkspaceController;
    sources: WorkbenchDaemonSources;
    threads: WorkbenchWorkspaceThreads;
    placements: Pick<WorkbenchThreadPlacementController, "read" | "subscribe" | "pin" | "snooze" | "toggleTarget">;
    presentation: Pick<WorkbenchPresentationController, "read" | "subscribe" | "mutate">;
    /** Draft launches in flight, whose reservations stand in for their thread rows. */
    launches?: Pick<WorkbenchWorkspaceDrafts, "inFlight" | "subscribe">;
    network: {
      read(): Extract<Payload, { kind: "network" }>;
      subscribe(listener: () => void): () => void;
    };
    runtime: {
      read(): Extract<WorkspaceObservation, { kind: "runtime" }>["data"];
      subscribe(listener: () => void): () => void;
    };
    reloadOperation?: Pick<WorkbenchAppReloadOrchestrator, "read" | "subscribe">;
    userAvailability: {
      read(): Extract<WorkspaceObservation, { kind: "userAvailability" }>["data"];
      subscribe(listener: () => void): () => void;
    };
    gitPeers?: Pick<WorkbenchGitPeerSync, "observe">;
    /** Daemons this app reaches; threads networked beyond them show only their summaries. */
    reach?: () => ReadonlySet<DaemonId>;
    appState: {
      read(browserStateId: string | null): Promise<Extract<WorkspaceObservation, { kind: "appState" }>["data"]>;
      subscribe(browserStateId: string | null, listener: () => void): () => void;
    };
    /** `thread` names the thread a single-thread observation is about, for traffic logs. */
    publishDelta(delta: WorkspaceObservationDelta, thread: string | null): void;
    publishVoice(event: VoiceSessionEvent): void;
    publishThreadEvent(notification: WorkbenchClientNotification, harness: WorkbenchHarness, daemonId: DaemonId): void;
    publishTranscript(event: WorkbenchDaemonTranscriptEvent): void;
    log: ProcessLogPort;
    /** Runs deferred batch projections once per event-loop turn; defaults to `setImmediate`. */
    schedule?: (run: () => void) => void;
    /** Runs `run` after `ms`, returning its cancel; defaults to `setTimeout`. */
    delay?: (ms: number, run: () => void) => () => void;
  }) {}

  async layout(input: WorkspaceLayoutRequest) {
    const request = WorkspaceLayoutRequestSchema.parse(input);
    let snapshot = this.options.presentation.read();
    if (snapshot.revision !== request.expectedRevision) throw new Error("Layout changed in another browser.");
    const byIdentity = new Map<string, WorkbenchLogicalThreadRow>();
    for (const interest of this.interests.values()) {
      for (const row of interest.threadRows) {
        if (!row.logicalProjectId) continue;
        const identity = row.entry.entryKind === "draft" ? `draft:${row.entry.draft.draftId}`
          : `${row.location.daemonId}/${row.location.projectId}/${row.entry.threadId}`;
        byIdentity.set(identity, { ...row, logicalProjectId: row.logicalProjectId });
      }
    }
    let rows = [...byIdentity.values()];
    let changePriority: (() => Promise<number>) | null = null;
    // Home moves only start outside folders, so a moved thread leaves the folder it sat in.
    let leaveHomeFolder: string | undefined;
    if ((request.action === "homeEdit" || request.action === "projectEdit") && "sourceKey" in request.intent) {
      const sourceKey = request.intent.sourceKey;
      const source = rows.find(row => request.action === "projectEdit"
        ? row.logicalProjectId === request.logicalProjectId && getWorkbenchThreadDisplayKey(row.entry) === sourceKey
        : getProjectQualifiedThreadDisplayKey(row.logicalProjectId, getWorkbenchThreadDisplayKey(row.entry)) === sourceKey);
      const folderKey = request.action === "homeEdit"
        ? parseProjectQualifiedThreadDisplayKey(sourceKey)?.threadKey : sourceKey;
      if (!source && !folderKey?.startsWith("folder:")) throw new Error("The layout's source row is no longer observed.");
      if (source && request.action === "homeEdit") {
        const stored = HomeFolders.storedEdit({ kind: "leave", sourceKey });
        if (stored.kind === "leave") leaveHomeFolder = stored.sourceKey;
      }
      const section = request.intent.section;
      if (source && getWorkbenchThreadDisplaySection(source.entry) !== section) {
        if (section === "settled" || !isWorkbenchThreadPriorityAvailable(source.entry, section)) {
          throw new Error("This thread cannot move to that section.");
        }
        if (source.entry.entryKind === "draft") {
          const draftId = source.entry.draft.draftId;
          const draft = snapshot.drafts.find(draft => draft.id === draftId);
          if (!draft || draft.phase !== "unsent") throw new Error("The unsent draft is unavailable.");
          changePriority = async () => this.options.presentation.mutate({ kind: "setDraftPriority", draftId,
            expectedRevision: draft.revision, pinned: section === "pinned", snoozed: section === "snoozed" }).revision;
        } else {
          const threadId = source.entry.threadId;
          changePriority = async () => {
            if (!await this.setThreadPriority(threadId, section)) throw new Error("The thread rejected the priority change.");
            return this.options.presentation.read().revision;
          };
        }
        rows = rows.map(row => row !== source || row.entry.entryKind === "subagent" ? row : {
          ...row, entry: { ...row.entry, metadata: { archived: false, pinned: section === "pinned", snoozed: section === "snoozed" } },
        });
      }
    }
    const layouts: Array<ReturnType<typeof createPresentationLayoutMutation>> = [];
    switch (request.action) {
      case "homeFolderEdit":
        return this.options.presentation.mutate({
          kind: "editHomeFolders", expectedRevision: snapshot.revision, edit: HomeFolders.storedEdit(request.intent),
        });
      case "homeEdit":
        layouts.push(...editPresentationHomeOrder(snapshot, rows, request.intent)
          .map(selection => createPresentationLayoutMutation(snapshot, rows, selection)));
        break;
      case "projectSave":
      case "projectAndHomeSave":
        layouts.push(createPresentationLayoutMutation(snapshot, rows, {
          scope: "project", logicalProjectId: request.logicalProjectId, order: request.order,
        }));
        if (request.action === "projectAndHomeSave") layouts.push(createPresentationLayoutMutation(snapshot, rows, {
          scope: "home", logicalProjectId: null, order: request.homeOrder,
        }));
        break;
      case "homeSave":
        layouts.push(createPresentationLayoutMutation(snapshot, rows, { scope: "home", logicalProjectId: null, order: request.order }));
        break;
      case "projectEdit": {
        const order = editPresentationProjectOrder(snapshot, request.logicalProjectId, rows, request.intent);
        if (!order) throw new Error("Project layout position is no longer available.");
        layouts.push(createPresentationLayoutMutation(snapshot, rows, { scope: "project", logicalProjectId: request.logicalProjectId, order }));
        break;
      }
    }
    if (changePriority) {
      const expectedRevision = await changePriority();
      snapshot = this.options.presentation.read();
      if (snapshot.revision !== expectedRevision) throw new Error("Priority changed, but another presentation write superseded the layout move.");
    }
    return this.options.presentation.mutate({
      kind: "saveLayouts", expectedRevision: snapshot.revision,
      layouts: layouts.map(({ kind: _kind, expectedRevision: _revision, ...layout }) => layout),
      ...leaveHomeFolder ? { leaveHomeFolder } : {},
    });
  }

  async mutateThread(input: WorkspaceThreadMutation) {
    const request = WorkspaceThreadMutationSchema.parse(input);
    await this.assertOpenable(request.threadId);
    return this.options.threads.withThread(request.threadId, async (source, owner) => {
      const { method, ...params } = request;
      return source.request<Json>(method, { ...params, projectId: owner.location.projectId, threadId: owner.identity.threadId });
    }, this.cancellation.signal);
  }

  async threadAction(input: z.infer<typeof WorkspaceThreadActionSchema>): Promise<WorkspaceThreadActionResult> {
    const { threadId, intent } = WorkspaceThreadActionSchema.parse(input);
    if (intent.kind === "priority") return { accepted: await this.setThreadPriority(threadId, intent.priority) };
    if (intent.kind === "pin") return { accepted: await this.options.placements.pin(threadId, intent.pinned) };
    if (intent.kind === "snooze") return { accepted: await this.options.placements.snooze(threadId, intent.snoozed, intent.requestKey) };
    if (intent.kind === "snoozeUntil") return { accepted: await this.options.placements.toggleTarget(threadId, intent.targetThreadId) };
    return this.options.threads.withThread(threadId, async (source, owner) => {
      const projectId = owner.location.projectId;
      const threadId = owner.identity.threadId;
      if (intent.kind === "promote") {
        await source.request<Json>("thread/subagent/promote", { threadId });
        return { accepted: true };
      }
      if (intent.kind === "stop") {
        await source.daemon.threads.stop({
          threadId, intent: "stop",
          ...(intent.turnId ? { turnId: intent.turnId } : {}),
          ...(intent.requestKey ? { requestKey: intent.requestKey } : {}),
        });
        return { accepted: true };
      }
      const mutation = intent.kind === "archive" ? { method: "workbench/thread-state/archive/set", archived: intent.archived }
        : intent.kind === "status" ? { method: "workbench/thread-state/status/set", status: intent.status }
          : { method: intent.kind === "restore" ? "workbench/thread-state/restore" : "workbench/thread-state/settle" };
      const { method, ...params } = mutation;
      return WorkbenchThreadStateMutationResultSchema.parse(await source.request<Json>(method, { ...params, projectId, threadId }));
    }, this.cancellation.signal);
  }

  /** Snoozing keeps a pin, so a wake returns to it; choosing pinned or main also wakes the thread. */
  private async setThreadPriority(threadId: string, priority: "pinned" | "main" | "snoozed") {
    if (priority === "snoozed") return await this.options.placements.snooze(threadId, true);
    return await this.options.placements.pin(threadId, priority === "pinned")
      && await this.options.placements.snooze(threadId, false);
  }

  async transcript(input: z.infer<typeof WorkspaceTranscriptRequestSchema>) {
    if (this.closed) throw new Error("Workspace connection is closed.");
    const request = WorkspaceTranscriptRequestSchema.parse(input);
    if (request.kind === "report") {
      this.options.log({
        source: "CLIENT", subject: "transcript conformance", status: "repaired",
        detail: `${request.params.issues.length} invalid fields, ${request.params.repairedPaths.length} repairs`,
      });
      return { reported: true };
    }
    if (request.kind === "unsubscribe") {
      this.releaseTranscript(request.params.subscriptionId);
      return { unsubscribed: true };
    }
    if (request.kind === "demand") {
      const subscription = this.transcripts.get(request.params.subscriptionId);
      if (!subscription?.lease) throw new Error("Transcript item delivery is unavailable.");
      if (request.params.target) await this.demandTranscriptAt(request.params.subscriptionId, subscription, request.params.target);
      else await this.demandTranscript(request.params.subscriptionId, subscription, request.params.itemCredit);
      return {
        demanded: true,
        loadedTurnIds: [...subscription.delivered.loadedTurnIds],
      } satisfies WorkspaceTranscriptDemandResult;
    }
    if (request.kind === "bodies") {
      const subscription = this.transcripts.get(request.params.subscriptionId);
      if (!subscription?.delivered.published) throw new Error("Transcript bodies are unavailable for this subscription.");
      return { snapshot: await subscription.delivered.bodies(request.params.itemIds, itemIds =>
        this.options.threads.withThread(subscription.threadId, async (source, owner) => {
          const conformed = workbenchTranscriptOperations.bodies.conformResult(await source.request<Json>(
            workbenchTranscriptOperations.bodies.method, { threadId: owner.identity.threadId, itemIds },
          ));
          if (!conformed.success || !conformed.data.snapshot) throw new Error("The daemon returned invalid transcript bodies.");
          return conformed.data.snapshot;
        }, this.cancellation.signal)) };
    }
    if (request.kind === "read") {
      await this.assertOpenable(request.params.threadId);
      return this.options.threads.withThread(request.params.threadId, (source, owner) =>
        source.request<Json>(workbenchTranscriptOperations.read.method, {
          ...request.params, threadId: owner.identity.threadId, protocolVersion: 4,
        }), this.cancellation.signal);
    }

    const { subscriptionId: id, ...query } = request.params;
    await this.assertOpenable(query.threadId);
    this.releaseTranscript(id);
    const subscription: TranscriptSubscription = {
      source: null,
      projectId: null,
      threadId: query.threadId,
      read: null,
      lease: null,
      leaseGeneration: null,
      pendingDemand: null,
      requestedCredit: query.initialItemCredit ?? 0,
      direct: false,
      sizing: false,
      deliveryStarted: false,
      earlyLive: [],
      browserBaselined: false,
      heldMoments: [],
      delivered: new WorkbenchDeliveredTranscriptWindow(),
      stop: [],
    };
    const initialItemCredit = query.protocolVersion === 5 ? query.initialItemCredit : undefined;
    const closeDelivery = () => {
      subscription.lease?.release();
      subscription.lease = null;
      subscription.leaseGeneration = null;
      subscription.deliveryStarted = false;
      subscription.direct = false;
      subscription.sizing = false;
      subscription.earlyLive = [];
      subscription.browserBaselined = false;
      subscription.heldMoments = [];
      subscription.delivered.clear();
    };
    const openDelivery = (source: WorkbenchDaemonSource) => {
      closeDelivery();
      const generation = source.socket.getSnapshot().generation;
      subscription.lease = this.options.sources.transcriptReservoir.open({
        consumerId: id,
        daemonId: source.id,
        generation,
        threadId: subscription.threadId,
      });
      subscription.leaseGeneration = generation;
      subscription.requestedCredit = Math.max(subscription.requestedCredit, initialItemCredit ?? 0);
    };
    const startDelivery = () => {
      if (subscription.deliveryStarted || !subscription.lease) return;
      subscription.deliveryStarted = true;
      if (subscription.requestedCredit <= 0) return;
      void this.demandTranscript(id, subscription, subscription.requestedCredit).catch(error => {
        if (this.transcripts.get(id) !== subscription) return;
        const message = this.failure(error);
        this.options.log({ source: "TRANSCRIPT", subject: "item delivery", status: "failed", error });
        this.options.publishTranscript({ kind: "transcriptState", data: {
          subscriptionId: id, phase: "failed", failure: message,
        } });
      });
    };
    this.transcripts.set(id, subscription);
    let changed = () => {};
    const ownership = this.options.threads.observe(query.threadId, () => changed());
    subscription.stop.push(ownership.release);
    changed = () => {
      if (this.transcripts.get(id) !== subscription) return;
      const owner = ownership.getSnapshot();
      const source = owner.phase === "current" ? this.options.sources.get(owner.location.daemonId) : null;
      if (owner.phase !== "current" || !source) {
        subscription.read?.release();
        subscription.read = null;
        closeDelivery();
        subscription.source = null;
        this.options.publishTranscript({ kind: "transcriptState", data: {
          subscriptionId: id, phase: owner.phase === "pending" ? "pending" : "failed",
          failure: owner.phase === "current" ? "The transcript owner is unavailable."
            : owner.failure ?? (owner.phase === "pending" ? null : "The transcript owner is unavailable."),
        } });
        return;
      }
      if (subscription.read && subscription.source === source && subscription.projectId === owner.location.projectId) return;
      subscription.read?.release();
      closeDelivery();
      subscription.source = source;
      subscription.projectId = owner.location.projectId;
      subscription.threadId = owner.identity.threadId;
      this.observeProvider(source);
      try {
        if (initialItemCredit !== undefined) openDelivery(source);
        subscription.read = source.observeTranscript({ ...query, threadId: owner.identity.threadId }, event => {
          if (this.transcripts.get(id) !== subscription || subscription.source !== source) return;
          if (initialItemCredit === undefined) {
            this.options.publishTranscript({ ...event, data: { ...event.data, subscriptionId: id } } as WorkbenchDaemonTranscriptEvent);
            return;
          }
          try {
            if (subscription.leaseGeneration !== source.socket.getSnapshot().generation) openDelivery(source);
            if (isLiveBaseline(event)) startDelivery();
            this.receiveDeliveredTranscript(id, subscription, event);
          } catch (error) {
            const message = this.failure(error);
            this.options.log({ source: "TRANSCRIPT", subject: "item delivery", status: "failed", error });
            this.options.publishTranscript({ kind: "transcriptState", data: {
              subscriptionId: id, phase: "failed", failure: message,
            } });
          }
        });
      } catch (error) {
        closeDelivery();
        subscription.read = null;
        subscription.source = null;
        const message = this.failure(error);
        this.options.log({ source: "TRANSCRIPT", subject: "subscription", status: "failed", error });
        this.options.publishTranscript({ kind: "transcriptState", data: {
          subscriptionId: id, phase: "failed", failure: message,
        } });
      }
    };
    changed();
    return { subscribed: true };
  }

  /** Only the browser's explicit cancellation `signal` reaches the daemon; a closing connection lets dispatched commands finish. */
  async command(input: z.infer<typeof WorkspaceCommandSchema>, signal?: AbortSignal) {
    if (this.closed) throw new Error("Workspace connection is closed.");
    const command = WorkspaceCommandSchema.parse(input);
    const options = { signal };
    if (command.method === "profiles/target/read" || command.method === "profiles/target/set") {
      const slot = WorkbenchComposerProfileSlotInputSchema.parse(command.params.slot);
      if (slot.kind === "thread") return this.options.threads.withThread(slot.threadId,
        (source, owner) => source.request<Json>(command.method, {
          ...command.params, slot: { ...slot, projectId: owner.location.projectId, threadId: owner.identity.threadId },
        }, {}, options), this.cancellation.signal);
    }
    const route = workspaceCommandRoutes[command.method];
    if (route === "thread" || route === "threadCwd") {
      const threadId = command.params.threadId;
      if (typeof threadId !== "string") throw new Error("Thread identity is required.");
      await this.assertOpenable(threadId);
      return this.options.threads.withThread(threadId, (source, owner) =>
        source.request<Json>(command.method, {
          ...command.params, threadId: owner.identity.threadId,
          ...(route === "thread" ? { projectId: owner.location.projectId } : {}),
        }, {}, options), this.cancellation.signal);
    }
    if (route === "session") {
      const sessionId = command.params.sessionId;
      const session = typeof sessionId === "string" ? this.voice.get(sessionId) : null;
      if (!session) throw new Error("This caller does not own the voice session.");
      return session.source.request<Json>(command.method, { ...command.params, sessionId: session.upstreamId });
    }
    const scope = command.scope;
    if (scope?.kind === "thread") {
      await this.assertOpenable(scope.threadId);
      return this.options.threads.withThread(scope.threadId, (source, owner) =>
        this.executeSourceCommand(source, command.method, route === "folder"
          ? { ...command.params, projectId: owner.location.projectId } : command.params, options),
      this.cancellation.signal);
    }
    const source = scope?.kind === "folder" ? this.options.sources.get(scope.location.daemonId)
      : scope?.kind === "installation" && scope.daemonId ? this.options.sources.get(scope.daemonId)
      : this.options.sources.attached;
    if (!source?.available) throw new WorkbenchRpcRequestInterruptedError("The selected source is unavailable; request was not sent.", false);
    const params = { ...command.params };
    if (route === "folder") {
      if (scope?.kind !== "folder") throw new Error("Folder location is required.");
      const projects = this.options.workspace.getSnapshot();
      const target = scope.location;
      const observed = projects.projects.some(project => project.locations.some(location =>
        location.target.daemonId === target.daemonId && location.target.projectId === target.projectId && location.project)
        || project.observedLocations?.some(location => location.daemonId === target.daemonId && location.projectId === target.projectId))
        || projects.observedProjects.some(project => project.locations.some(location =>
          location.location.daemonId === target.daemonId && location.location.projectId === target.projectId));
      if (!observed) throw new Error("The selected folder is not observed on its daemon.");
      params.projectId = target.projectId;
    }
    return this.executeSourceCommand(source, command.method, params, options);
  }

  private async executeSourceCommand(
    source: WorkbenchDaemonSource, method: z.infer<typeof WorkspaceCommandSchema>["method"], params: Record<string, Json>,
    options: { signal?: AbortSignal },
  ) {
    if (method === "account/limits/read" || method === "models/list") this.observeProvider(source);
    if (method !== "voice/start") return source.request<Json>(method, params, {}, options);
    const start = VoiceStartSchema.parse(params);
    if (this.voice.has(start.sessionId)) throw new Error("Voice session is already owned.");
    const upstreamId = randomUUID();
    const session = {
      source, upstreamId, release: source.retain(), stop: [] as Array<() => void>,
    };
    this.voice.set(start.sessionId, session);
    session.stop.push(source.daemon.onVoiceEvent(event => {
        if (event.sessionId !== upstreamId || !this.voice.has(start.sessionId)) return;
        this.options.publishVoice(event.type === "transcript"
          ? { ...event, sessionId: start.sessionId, delta: { ...event.delta, sessionId: start.sessionId } }
          : { ...event, sessionId: start.sessionId });
        if (event.type === "finished" || event.type === "cancelled" || event.type === "error") this.releaseVoice(start.sessionId);
      }), source.socket.onConnectionClose(() => {
        if (!this.voice.has(start.sessionId)) return;
        this.options.publishVoice({ type: "error", sessionId: start.sessionId, message: "Voice source disconnected." });
        this.releaseVoice(start.sessionId);
      }));
    try { return await source.request<Json>(method, { ...params, sessionId: upstreamId }); }
    catch (error) {
      if (!WorkbenchRpcRequestInterruptedError.is(error) || !error.dispatched) this.releaseVoice(start.sessionId);
      throw error;
    }
  }

  observe(input: WorkspaceObserve) {
    if (this.closed) throw new Error("Workspace connection is closed.");
    const request = WorkspaceObserveSchema.parse(input);
    const existing = this.interests.get(request.subscriptionId);
    if (existing && request.generation <= existing.request.generation) {
      if (request.generation === existing.request.generation && areDeeplyEqual(request.query, existing.request.query)) {
        return existing.value;
      }
      throw new Error("Workspace observation belongs to an obsolete generation.");
    }
    if (existing) this.retire(existing);
    const interest: Interest = {
      request, opening: true, stop: [], sources: new Map(), owner: null, thread: null,
      summaryBatches: new Map(), threadRows: [], holdingFirstRows: false, gitPeers: null,
      value: { ...this.initial(request), subscriptionId: request.subscriptionId, generation: request.generation, revision: 0 },
    };
    this.interests.set(request.subscriptionId, interest);
    const refresh = () => this.refresh(interest);
    switch (request.query.kind) {
      case "search": {
        let observation: ReturnType<WorkbenchWorkspaceController["search"]["observe"]> | undefined;
        observation = this.options.workspace.search.observe(request.query.request, () => {
          if (observation) this.update(interest, observation.getSnapshot());
        });
        interest.stop.push(observation.release);
        this.update(interest, observation.getSnapshot());
        break;
      }
      case "daemonRuntime":
      case "daemonUpdate":
      case "gitRuntimes": interest.stop.push(this.options.sources.subscribe(refresh)); break;
      case "reloadOperation": {
        if (this.options.reloadOperation) interest.stop.push(this.options.reloadOperation.subscribe(refresh));
        break;
      }
      case "network": interest.stop.push(this.options.network.subscribe(refresh)); break;
      case "runtime": interest.stop.push(this.options.runtime.subscribe(refresh)); break;
      case "userAvailability": interest.stop.push(this.options.userAvailability.subscribe(refresh)); break;
      case "presentation": interest.stop.push(this.options.presentation.subscribe(refresh)); break;
      case "appState": {
        const browserStateId = request.query.browserStateId;
        let reading = false;
        let dirty = false;
        const read = () => {
          dirty = true;
          if (reading || !this.active(interest)) return;
          reading = true;
          void (async () => {
            try {
              while (dirty && this.active(interest)) {
                dirty = false;
                try {
                  const data = await this.options.appState.read(browserStateId);
                  if (this.active(interest)) this.update(interest, { kind: "appState", phase: "current", failure: null, data });
                } catch (error) {
                  if (!this.active(interest)) return;
                  const message = this.failure(error);
                  this.options.log({ source: "APP", subject: "state observation", status: "failed", error });
                  this.update(interest, { kind: "appState", phase: "failed", failure: message,
                    data: interest.value.kind === "appState" ? interest.value.data : null });
                }
              }
            } finally { reading = false; }
          })();
        };
        interest.stop.push(this.options.appState.subscribe(browserStateId, read));
        let registrations = this.options.workspace.getBindings();
        interest.stop.push(this.options.workspace.subscribe(() => {
          const next = this.options.workspace.getBindings();
          if (areDeeplyEqual(registrations, next)) return;
          registrations = next;
          read();
        }));
        read();
        break;
      }
      case "projects":
        interest.stop.push(this.options.workspace.subscribe(refresh),
          this.options.workspace.retain({ summaries: true, daemonIds: request.query.daemonIds }));
        break;
      case "projectGroups":
        interest.stop.push(this.options.workspace.subscribe(refresh),
          this.options.workspace.retain({ summaries: true, placement: true }));
        break;
      case "projectThreads": {
        interest.holdingFirstRows = true;
        const delay = this.options.delay ?? ((ms, run) => {
          const timer = setTimeout(run, ms);
          return () => clearTimeout(timer);
        });
        interest.stop.push(this.options.workspace.subscribe(refresh),
          this.options.presentation.subscribe(refresh), this.options.workspace.retain(),
          this.options.launches?.subscribe(refresh) ?? (() => {}),
          delay(FIRST_ROWS_WAIT_MS, () => {
            interest.holdingFirstRows = false;
            refresh();
          }));
        break;
      }
      case "projectSelection":
        interest.stop.push(this.options.workspace.subscribe(refresh),
          this.options.sources.subscribe(refresh), this.options.workspace.retain());
        break;
      case "archivedThreads":
        interest.stop.push(this.options.workspace.subscribe(refresh), this.options.workspace.retain());
        break;
      case "projectTree": {
        const source = this.options.sources.get(request.query.location.daemonId);
        if (source) interest.thread = {
          key: request.query.location.projectId,
          observation: source.observe({ kind: "projectTree", projectId: request.query.location.projectId }, refresh),
        };
        interest.stop.push(this.options.sources.subscribe(refresh));
        break;
      }
      case "accountLimits":
      case "gitPeerCommits":
      case "gitHistory":
      case "gitBranches":
      case "gitStashes":
      case "projectFile":
      case "projectLanguage":
        interest.stop.push(this.options.sources.subscribe(refresh));
        break;
      case "workingTreeSummary": {
        const source = this.options.sources.get(request.query.location.daemonId);
        if (source) interest.thread = {
          key: request.query.location.projectId,
          observation: source.observe({ kind: "workingTreeSummary", projectId: request.query.location.projectId }, refresh),
        };
        interest.stop.push(this.options.sources.subscribe(refresh));
        break;
      }
      case "gitPeers":
        if (this.options.gitPeers) interest.gitPeers = this.options.gitPeers.observe(request.query.location, refresh);
        break;
      case "thread":
      case "threadOwner":
        interest.owner = this.options.threads.observe(request.query.threadId, refresh);
        interest.stop.push(this.options.sources.subscribe(refresh));
        if (request.query.kind === "thread") interest.stop.push(this.options.placements.subscribe(refresh));
        break;
      case "threadVis":
      case "visSnapshot":
        interest.owner = this.options.threads.observe(request.query.threadId, refresh);
        interest.stop.push(this.options.sources.subscribe(refresh));
        break;
      case "stats":
        // Daemons connect and projects gain locations after the view asks; each change re-targets the fan-out.
        interest.stop.push(this.options.sources.subscribe(refresh), this.options.workspace.subscribe(refresh));
        break;
      case "threadSummaries":
        interest.stop.push(this.options.sources.subscribe(refresh), this.options.workspace.subscribe(refresh),
          this.options.placements.subscribe(refresh));
        break;
    }
    try { this.refresh(interest); }
    finally { interest.opening = false; }
    return interest.value;
  }

  /** Replace selection or summary-batch ids without dropping retained demand. */
  retarget(input: WorkspaceRetarget) {
    if (this.closed) throw new Error("Workspace connection is closed.");
    const request = WorkspaceRetargetSchema.parse(input);
    const interest = this.interests.get(request.subscriptionId);
    if (!interest || interest.request.generation !== request.generation) throw new Error("Workspace observation to retarget is not open.");
    const current = interest.request.query;
    const query: WorkspaceQuery | null = !("patch" in request) ? request.query
      : current.kind === "threadSummaries"
        ? { kind: "threadSummaries", threadIds: applyThreadSummariesPatch(current.threadIds, request.patch) } : null;
    if (!query || current.kind !== query.kind || !RETARGETABLE_QUERY_KINDS.has(query.kind)) {
      throw new Error("Only thread summary batches and project selections or rows can be retargeted.");
    }
    interest.request = { subscriptionId: request.subscriptionId, generation: request.generation, query };
    this.refresh(interest);
    return { revision: interest.value.revision };
  }

  release(input: { subscriptionId: string; generation: number }) {
    const request = WorkspaceReleaseSchema.parse(input);
    const interest = this.interests.get(request.subscriptionId);
    if (interest?.request.generation === request.generation) this.retire(interest);
    return { released: true };
  }

  dispose() {
    this.closed = true;
    this.cancellation.abort(new Error("Workspace caller disconnected before dispatch."));
    for (const id of this.transcripts.keys()) this.releaseTranscript(id);
    for (const stop of this.providerListeners.values()) stop();
    this.providerListeners.clear();
    for (const interest of this.interests.values()) this.retire(interest);
    for (const [sessionId, session] of this.voice) {
      void session.source.daemon.voice.cancel(session.upstreamId).catch(error => {
        if (!WorkbenchRpcRequestInterruptedError.is(error)) this.options.log({ source: "VOICE", subject: `session ${sessionId} cleanup`, status: "failed", error });
      }).finally(() => this.releaseVoice(sessionId));
    }
    this.pendingRefresh.clear();
    this.deferredRefresh.clear();
  }

  private initial(request: WorkspaceObserve): Payload {
    const base = { phase: "pending" as const, failure: null };
    switch (request.query.kind) {
      case "search": return { ...base, kind: "search", data: { results: [] }, sources: [] };
      case "daemonRuntime": return { ...base, kind: "daemonRuntime", daemonId: request.query.daemonId ?? null, data: null };
      case "daemonUpdate": return { ...base, kind: "daemonUpdate", daemonId: request.query.daemonId ?? null, data: null };
      case "gitRuntimes": return { ...base, kind: "gitRuntimes", data: [] };
      case "reloadOperation": return { ...base, kind: "reloadOperation", data: this.options.reloadOperation?.read() ?? IDLE_DEVICE_RELOAD_OPERATION };
      case "network": return this.options.network.read();
      case "runtime": return { ...base, kind: "runtime", data: this.options.runtime.read() };
      case "userAvailability": return { phase: "current", failure: null, kind: "userAvailability", data: this.options.userAvailability.read() };
      case "presentation": return { phase: "current", failure: null, kind: "presentation", data: this.options.presentation.read() };
      case "projects": return { ...base, kind: "projects", data: this.options.workspace.getSnapshot() };
      case "projectSelection": return { ...base, kind: "projectSelection" };
      case "projectGroups": return { ...base, kind: "projectGroups", data: this.options.workspace.getProjectGroups().data };
      case "projectThreads": return { ...base, kind: "projectThreads", data: {
        members: [], projects: [],
        placement: { main: [], archived: [], pinned: [], snoozed: [], settled: [] },
      } };
      case "archivedThreads": return { ...base, kind: "archivedThreads", data: { members: [], projects: [] } };
      case "threadOwner": return { ...base, kind: "threadOwner", data: { phase: "pending", failure: null } };
      case "thread": return { ...base, kind: "thread", owner: { phase: "pending", failure: null }, data: null, runtime: {} };
      case "projectTree": return { ...base, kind: "projectTree", sourceGeneration: 0, data: null };
      case "projectFile": return { ...base, kind: "projectFile", data: null };
      case "projectLanguage": return { ...base, kind: "projectLanguage", data: null };
      case "workingTreeSummary": return { ...base, kind: "workingTreeSummary", data: null };
      case "gitPeers": return { ...base, kind: "gitPeers", data: null };
      case "gitPeerCommits": return { ...base, kind: "gitPeerCommits", data: null };
      case "gitHistory": return { ...base, kind: "gitHistory", data: null };
      case "gitBranches": return { ...base, kind: "gitBranches", data: null };
      case "gitStashes": return { ...base, kind: "gitStashes", data: null };
      case "accountLimits": return { ...base, kind: "accountLimits", data: null };
      case "stats": return { ...base, kind: "stats", refinement: "pending", data: null };
      case "threadVis": return { ...base, kind: "threadVis", data: null };
      case "visSnapshot": return { ...base, kind: "visSnapshot", data: null };
      case "appState": return { ...base, kind: "appState", data: null };
      case "threadSummaries": return { ...base, kind: "threadSummaries", data: {} };
    }
  }

  private refresh(interest: Interest) {
    if (!this.active(interest)) return;
    this.pendingRefresh.add(interest);
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      while (this.pendingRefresh.size) {
        const next = this.pendingRefresh.values().next().value!;
        this.pendingRefresh.delete(next);
        if (this.active(next)) this.project(next);
      }
    } finally { this.refreshing = false; }
  }

  /**
   * Every summary batch re-projects all of its threads, and a daemon may answer one thread per message,
   * so its answers project once per event-loop turn instead of once per message.
   */
  private refreshLater(interest: Interest) {
    if (!this.active(interest)) return;
    const first = !this.deferredRefresh.size;
    this.deferredRefresh.add(interest);
    if (!first) return;
    (this.options.schedule ?? setImmediate)(() => {
      const ready = [...this.deferredRefresh];
      this.deferredRefresh.clear();
      for (const next of ready) this.refresh(next);
    });
  }

  private project(interest: Interest) {
    const query = interest.request.query;
    switch (query.kind) {
      case "search": return;
      case "daemonRuntime":
      case "daemonUpdate": {
        if (query.kind === "daemonUpdate" && query.daemonId
          && query.daemonId !== this.options.sources.attached?.id) {
          interest.thread?.observation.release();
          interest.thread = null;
          this.update(interest, { kind: "daemonUpdate", daemonId: query.daemonId,
            phase: "current", failure: null, data: null });
          return;
        }
        const source = query.daemonId ? this.options.sources.get(query.daemonId) : this.options.sources.attached;
        if (interest.thread && interest.thread.key !== source?.id) {
          const previous = interest.thread;
          interest.thread = null;
          previous.observation.release();
        }
        if (source && !interest.thread) interest.thread = {
          key: source.id, observation: source.observe({ kind: query.kind === "daemonRuntime" ? "runtime" : "update" }, () => this.refresh(interest)),
        };
        const fact = interest.thread?.observation.getSnapshot();
        if (query.kind === "daemonRuntime") this.update(interest, { kind: "daemonRuntime", daemonId: source?.id ?? null,
          phase: fact?.phase ?? "pending", failure: fact?.failure ?? null,
          data: fact?.value?.kind === "runtime" ? fact.value.data : null });
        else this.update(interest, { kind: "daemonUpdate", daemonId: source?.id ?? null,
          phase: fact?.phase ?? "pending", failure: fact?.failure ?? null,
          data: fact?.value?.kind === "update" ? fact.value.data : null });
        return;
      }
      case "gitRuntimes": this.projectGitRuntimes(interest); return;
      case "reloadOperation": this.update(interest, { kind: "reloadOperation", phase: "current",
        failure: null, data: this.options.reloadOperation?.read() ?? IDLE_DEVICE_RELOAD_OPERATION }); return;
      case "network": this.update(interest, this.options.network.read()); return;
      case "runtime": this.update(interest, { kind: "runtime", phase: "current", failure: null, data: this.options.runtime.read() }); return;
      case "userAvailability": this.update(interest, { kind: "userAvailability", phase: "current", failure: null,
        data: this.options.userAvailability.read() }); return;
      case "presentation": this.update(interest, { kind: "presentation", phase: "current", failure: null, data: this.options.presentation.read() }); return;
      case "appState": return;
      case "projects": {
        const all = this.options.workspace.getSnapshot();
        const selected = query.daemonIds;
        const data = selected ? this.options.workspace.select(selected) : all;
        const complete = data.catalogues.length > 0 && data.catalogues.every(source => source.phase === "current");
        const failure = data.catalogues.find(source => source.failure)?.failure ?? null;
        this.update(interest, { kind: "projects", phase: complete ? "current"
          : data.projects.length || data.observedProjects.length ? "stale" : failure ? "failed" : "pending", failure, data });
        return;
      }
      case "projectGroups": {
        const groups = this.options.workspace.getProjectGroups();
        this.update(interest, { kind: "projectGroups", ...groups });
        return;
      }
      case "projectThreads": this.projectRows(interest); return;
      case "projectSelection": {
        const { targets } = this.rowTargets(query.projects);
        this.observeTargets(interest, targets, projectIds => ({ kind: "projectSelection", projectIds }));
        const facts = [...interest.sources.values()].map(source => source.observation.getSnapshot());
        const failure = facts.find(fact => fact.failure)?.failure ?? null;
        const complete = interest.sources.size === targets.size && facts.every(fact => fact.phase === "current");
        this.update(interest, { kind: "projectSelection", phase: complete ? "current" : failure ? "failed" : "pending", failure });
        return;
      }
      case "archivedThreads": this.projectArchivedRows(interest); return;
      case "threadSummaries": this.projectThreadSummaries(interest); return;
      case "projectTree": {
        if (!interest.thread) {
          const source = this.options.sources.get(query.location.daemonId);
          if (source) interest.thread = {
            key: query.location.projectId,
            observation: source.observe({ kind: "projectTree", projectId: query.location.projectId }, () => this.refresh(interest)),
          };
        }
        const fact = interest.thread?.observation.getSnapshot();
        this.update(interest, { kind: "projectTree", sourceGeneration: fact?.value?.generation ?? 0,
          phase: fact?.phase ?? "pending", failure: fact?.failure ?? null,
          data: fact?.value?.kind === "projectTree" ? fact.value.project : null });
        return;
      }
      case "accountLimits": {
        // A null daemon follows the attached daemon, so the source is re-chosen whenever sources change.
        const source = query.daemonId ? this.options.sources.get(query.daemonId) : this.options.sources.attached;
        const key = source ? `${source.id}/${query.provider}` : null;
        if (interest.thread?.key !== key) {
          interest.thread?.observation.release();
          interest.thread = source && key ? {
            key, observation: source.observe({ kind: "accountLimits", provider: query.provider }, () => this.refresh(interest)),
          } : null;
        }
        const fact = interest.thread?.observation.getSnapshot();
        this.update(interest, { kind: "accountLimits", phase: fact?.phase ?? "pending", failure: fact?.failure ?? null,
          data: fact?.value?.kind === "accountLimits" ? fact.value.limits : null });
        return;
      }
      case "workingTreeSummary": {
        if (!interest.thread) {
          const source = this.options.sources.get(query.location.daemonId);
          if (source) interest.thread = {
            key: query.location.projectId,
            observation: source.observe({ kind: "workingTreeSummary", projectId: query.location.projectId }, () => this.refresh(interest)),
          };
        }
        const fact = interest.thread?.observation.getSnapshot();
        this.update(interest, { kind: "workingTreeSummary", phase: fact?.phase ?? "pending", failure: fact?.failure ?? null,
          data: fact?.value?.kind === "workingTreeSummary" ? fact.value.summary : null });
        return;
      }
      case "gitPeers":
        this.update(interest, { kind: "gitPeers", ...interest.gitPeers?.read()
          ?? { phase: "unavailable", failure: "Peer sync is unavailable.", data: null } });
        return;
      case "gitPeerCommits": {
        const source = this.options.sources.get(query.location.daemonId);
        const key = source ? JSON.stringify(query) : null;
        if (interest.thread?.key !== key) {
          interest.thread?.observation.release();
          interest.thread = source && key ? {
            key, observation: source.observe({
              kind: "branchCommits", projectId: query.location.projectId, peer: query.peer,
              branch: query.branch, action: query.action, all: query.all,
            }, () => this.refresh(interest)),
          } : null;
        }
        const fact = interest.thread?.observation.getSnapshot();
        this.update(interest, { kind: "gitPeerCommits",
          phase: fact?.phase ?? "unavailable", failure: fact?.failure ?? (source ? null : "Device unavailable."),
          data: fact?.value?.kind === "branchCommits" ? fact.value.data : null });
        return;
      }
      case "gitHistory": {
        const source = this.options.sources.get(query.location.daemonId);
        const key = source ? JSON.stringify(query) : null;
        if (interest.thread?.key !== key) {
          interest.thread?.observation.release();
          interest.thread = source && key ? {
            key, observation: source.observe({
              kind: "branchHistory", projectId: query.location.projectId, limit: query.limit, peers: query.peers,
            }, () => this.refresh(interest)),
          } : null;
        }
        const fact = interest.thread?.observation.getSnapshot();
        this.update(interest, { kind: "gitHistory",
          phase: fact?.phase ?? "unavailable", failure: fact?.failure ?? (source ? null : "Device unavailable."),
          data: fact?.value?.kind === "branchHistory" ? fact.value.data : null });
        return;
      }
      case "gitBranches":
      case "gitStashes": {
        const source = this.options.sources.get(query.location.daemonId);
        const kind = query.kind === "gitBranches" ? "branchList" as const : "stashList" as const;
        const key = source ? JSON.stringify(query) : null;
        if (interest.thread?.key !== key) {
          interest.thread?.observation.release();
          interest.thread = source && key ? {
            key, observation: source.observe({ kind, projectId: query.location.projectId }, () => this.refresh(interest)),
          } : null;
        }
        const fact = interest.thread?.observation.getSnapshot();
        const envelope = { phase: fact?.phase ?? "unavailable" as const, failure: fact?.failure ?? (source ? null : "Device unavailable.") };
        if (query.kind === "gitBranches") {
          this.update(interest, { kind: "gitBranches", ...envelope, data: fact?.value?.kind === "branchList" ? fact.value.data : null });
        } else {
          this.update(interest, { kind: "gitStashes", ...envelope, data: fact?.value?.kind === "stashList" ? fact.value.data : null });
        }
        return;
      }
      case "projectFile":
      case "projectLanguage": {
        const source = this.options.sources.get(query.location.daemonId);
        const key = source ? JSON.stringify(query) : null;
        if (interest.thread?.key !== key) {
          interest.thread?.observation.release();
          interest.thread = source && key ? {
            key, observation: source.observe({
              kind: query.kind, projectId: query.location.projectId, path: query.path,
            }, () => this.refresh(interest)),
          } : null;
        }
        const fact = interest.thread?.observation.getSnapshot();
        const envelope = { phase: fact?.phase ?? "pending", failure: fact?.failure ?? null };
        if (query.kind === "projectFile") {
          this.update(interest, { kind: "projectFile", ...envelope, data: fact?.value?.kind === "projectFile" ? fact.value.data : null });
        } else {
          this.update(interest, { kind: "projectLanguage", ...envelope,
            data: fact?.value?.kind === "projectLanguage" ? fact.value.data : null });
        }
        return;
      }
      case "stats": this.projectStats(interest); return;
      case "threadVis":
      case "visSnapshot": this.relayThreadVis(interest); return;
      case "threadOwner":
      case "thread": {
        const owner = interest.owner?.getSnapshot() ?? { phase: "pending" as const, failure: null };
        const phase = owner.phase === "conflict" ? "failed" : owner.phase;
        const failure = owner.phase === "current" ? null : owner.failure;
        if (query.kind === "threadOwner") {
          this.update(interest, { kind: "threadOwner", phase, failure, data: owner });
          return;
        }
        const { settledSince, focusThreadId } = query;
        const key = owner.phase === "current"
          ? `${owner.location.daemonId}/${owner.location.projectId}/${owner.identity.threadId}/${settledSince ?? ""}/${focusThreadId ?? ""}` : null;
        if (interest.thread?.key !== key) {
          const previous = interest.thread;
          interest.thread = null;
          previous?.observation.release();
          if (owner.phase === "current" && key) {
            const source = this.options.sources.get(owner.location.daemonId);
            if (source) {
              this.observeProvider(source);
              interest.thread = { key, observation: source.observe({
                kind: "thread", projectId: owner.location.projectId, threadId: ThreadReferenceSchema.parse(owner.identity.threadId),
                ...(settledSince !== undefined ? { settledSince } : {}), ...(focusThreadId ? { focusThreadId } : {}),
              }, () => this.refresh(interest)) };
            }
          }
        }
        const fact = interest.thread?.observation.getSnapshot();
        const value = fact?.value?.kind === "thread" ? fact.value : null;
        const placement = this.options.placements.read();
        const runtime = value?.runtime ?? {};
        // A thread networked with a daemon this app cannot reach shows only its summary; its detail stays out of this app.
        // The family's root is a top-level thread or a forwarded subagent; the observed target names it.
        const observedTarget = value?.data?.target;
        const rootId = observedTarget?.kind === "subagent" ? observedTarget.parentThreadId : observedTarget?.threadId;
        const root = value?.data?.entries.find(entry => entry.entryKind !== "draft" && entry.threadId === rootId) ?? null;
        const history = root && root.entryKind !== "draft" ? runtime[root.threadId]?.networkHistory ?? [] : [];
        if (this.options.reach) this.options.sources.recognise(history.map(entry => entry.target));
        const missing = root && this.options.reach
          ? ThreadNetworkAccess.missing(ThreadNetworkAccess.daemonIds(history), this.options.reach()) : [];
        if (missing.length) {
          this.update(interest, { kind: "thread", owner, phase: "failed", failure: this.restrictedMessage(missing), data: null, runtime: {} });
          return;
        }
        const remoteEntries = this.remoteSubagentEntries(interest, value?.data?.remoteSubagents ?? []);
        const data = value?.data ? {
          ...value.data, entries: [...value.data.entries, ...remoteEntries].map(entry => placement.apply(entry)),
        } : null;
        this.update(interest, { kind: "thread", owner, phase: fact?.phase ?? phase, failure: fact?.failure ?? failure,
          data, runtime });
      }
    }
  }

  /**
   * A parent's children in other folders or on other daemons, read from their own daemons' summaries and shown as the
   * parent's tabs; heavy Git facts stay with each child's own daemon.
   */
  private remoteSubagentEntries(interest: Interest, children: readonly { daemonId: DaemonId; threadId: string }[]) {
    const byDaemon = Map.groupBy(children, child => child.daemonId);
    for (const [daemonId, batch] of interest.summaryBatches) {
      if (byDaemon.has(daemonId)) continue;
      batch.release();
      interest.summaryBatches.delete(daemonId);
    }
    const entries: WorkbenchThreadSidebarEntry[] = [];
    for (const [daemonId, group] of byDaemon) {
      const source = this.options.sources.get(daemonId);
      if (!source) continue;
      const query = { kind: "threadSummaries" as const, threadIds: group.map(child => ThreadReferenceSchema.parse(child.threadId)) };
      let batch = interest.summaryBatches.get(daemonId);
      if (!batch) interest.summaryBatches.set(daemonId, batch = source.observe(query, () => this.refresh(interest)));
      else batch.retarget(query);
      const value = batch.getSnapshot().value;
      if (value?.kind !== "threadSummaries") continue;
      for (const located of Object.values(value.summaries)) {
        const row = located?.summary.row;
        if (row?.entryKind !== "subagent") continue;
        const { gitArc: _gitArc, gitArcPlan: _gitArcPlan, compacting: _compacting, ...entry } = row;
        entries.push(entry);
      }
    }
    return entries;
  }

  private restrictedMessage(missing: readonly DaemonId[]) {
    const hosts = missing.map(id => this.options.sources.get(id)?.getSnapshot().hostname ?? id).join(", ");
    return `This thread is networked with daemons this app cannot reach (${hosts}); open it from an app that reaches all of them.`;
  }

  /** Refuses thread detail, commands and transcripts for a thread networked beyond this app's reach; row actions stay allowed. */
  private async assertOpenable(threadId: string) {
    const reach = this.options.reach?.();
    if (!reach) return;
    await this.options.threads.withThread(threadId, async source => {
      const summary = await new Promise<LocatedThreadSummary | null>((resolve, reject) => {
        const timer = setTimeout(() => { observation.release(); reject(new Error("The thread summary did not arrive in time.")); }, SUMMARY_TIMEOUT_MS);
        const check = () => {
          const fact = observation?.getSnapshot();
          if (!fact) return;
          if (fact.failure || fact.value?.kind === "threadSummaries") {
            clearTimeout(timer);
            observation.release();
            if (fact.failure) reject(new Error(fact.failure));
            else resolve(fact.value?.kind === "threadSummaries" ? fact.value.summaries[threadId] ?? null : null);
          }
        };
        const observation = source.observe({ kind: "threadSummaries", threadIds: [ThreadReferenceSchema.parse(threadId)] }, () => check());
        check();
      });
      const missing = ThreadNetworkAccess.missing(summary?.summary.facts.networkDaemonIds, reach);
      if (missing.length) throw new Error(this.restrictedMessage(missing));
    }, this.cancellation.signal);
  }

  /** Vis lives on the daemon that owns the thread, so the relay follows the thread's owner. */
  private relayThreadVis(interest: Interest) {
    const query = interest.request.query;
    if (query.kind !== "threadVis" && query.kind !== "visSnapshot") return;
    const owner = interest.owner?.getSnapshot() ?? { phase: "pending" as const, failure: null };
    const key = owner.phase === "current" ? `${owner.location.daemonId}/${owner.identity.threadId}` : null;
    if (interest.thread?.key !== key) {
      const previous = interest.thread;
      interest.thread = null;
      previous?.observation.release();
      const source = owner.phase === "current" ? this.options.sources.get(owner.location.daemonId) : undefined;
      if (source && key && owner.phase === "current") {
        const threadId = ThreadReferenceSchema.parse(owner.identity.threadId);
        interest.thread = { key, observation: source.observe(query.kind === "threadVis"
          ? { kind: "threadVis", threadId }
          : { kind: "visSnapshot", sessionId: query.sessionId, snapshotKind: query.snapshotKind }, () => this.refresh(interest)) };
      }
    }
    const fact = interest.thread?.observation.getSnapshot();
    const phase = fact?.phase ?? (owner.phase === "conflict" ? "failed" : owner.phase);
    const failure = fact?.failure ?? (owner.phase === "current" ? null : owner.failure);
    if (query.kind === "threadVis") {
      this.update(interest, { kind: "threadVis", phase, failure, data: fact?.value?.kind === "threadVis" ? fact.value.data : null });
    } else {
      this.update(interest, { kind: "visSnapshot", phase, failure, data: fact?.value?.kind === "visSnapshot" ? fact.value.data : null });
    }
  }

  /** Every connected daemon's Git; disconnected daemons drop out, so their stale status raises no pip. */
  private projectGitRuntimes(interest: Interest) {
    const connected = new Set(this.options.sources.all()
      .filter(source => source.getSnapshot().connection === "current").map(source => source.id));
    for (const [id, existing] of interest.sources) {
      if (connected.has(id)) continue;
      interest.sources.delete(id);
      existing.observation.release();
    }
    for (const id of connected) {
      const source = interest.sources.has(id) ? null : this.options.sources.get(id);
      if (source) interest.sources.set(id, {
        projectIds: null, observation: source.observe({ kind: "gitRuntime" }, () => this.refresh(interest)),
      });
    }
    const data = [...interest.sources].flatMap(([daemonId, { observation }]) => {
      const value = observation.getSnapshot().value;
      return value?.kind === "gitRuntime" && value.data ? [{ daemonId, status: value.data }] : [];
    });
    this.update(interest, { kind: "gitRuntimes", phase: "current", failure: null, data });
  }

  /**
   * Each daemon answers for its own projects; the app merges them. Null projects read every project on every
   * connected daemon, including ones no catalogue registers.
   */
  private projectStats(interest: Interest) {
    const query = interest.request.query;
    if (query.kind !== "stats") return;
    const workspace = this.options.workspace.getSnapshot();
    const targets = new Map<DaemonId, ProjectId[] | null>();
    if (query.projects === null) for (const source of this.options.sources.all()) targets.set(source.id, null);
    else for (const [id, ids] of this.rowTargets(query.projects).targets) targets.set(id, [...ids].sort());
    for (const [id, existing] of interest.sources) {
      if (targets.has(id) && areDeeplyEqual(targets.get(id), existing.projectIds)) continue;
      interest.sources.delete(id);
      existing.observation.release();
    }
    for (const [id, projectIds] of targets) {
      if (interest.sources.has(id)) continue;
      const source = this.options.sources.get(id);
      if (!source) continue;
      interest.sources.set(id, { projectIds, observation: source.observe(
        { kind: "stats", request: { ...query.request, projectIds } }, () => this.refresh(interest)) });
    }
    const hostname = (daemonId: DaemonId) => workspace.sources.find((source) => source.daemonId === daemonId)?.hostname ?? daemonId;
    const location = (daemonId: string, projectId: string) => {
      for (const project of workspace.projects) {
        const found = project.locations.find((item) => item.daemonId === daemonId && item.target.projectId === projectId);
        if (found) return { logicalProjectId: project.id as string, project: found.project };
        const observed = project.observedLocations?.find((item) => item.daemonId === daemonId && item.projectId === projectId);
        if (observed) return { logicalProjectId: project.id as string, project: observed.project };
      }
      return null;
    };
    // A daemon the app cannot see adds nothing and is not waited on; its observation stays open to answer once it is back.
    const seen = (daemonId: DaemonId) => {
      const daemon = this.options.sources.get(daemonId)?.getSnapshot();
      if (!daemon || daemon.connection === "revoked") return false;
      return daemon.connection === "current" || daemon.failure === null;
    };
    const facts = [...interest.sources.entries()].filter(([daemonId]) => seen(daemonId)).map(([daemonId, { observation }]) => {
      const fact = observation.getSnapshot();
      return { daemonId, fact, value: fact.value?.kind === "stats" ? fact.value : null };
    });
    if (!facts.length && interest.sources.size) {
      this.update(interest, {
        kind: "stats", phase: "current", failure: null, refinement: "current",
        data: EMPTY_WORKBENCH_STATS_SECTIONS[query.request.section],
      });
      return;
    }
    // A daemon from another version may answer a different shape; only matching sections merge.
    const answered = facts.flatMap(({ daemonId, value }) => value?.data?.section === query.request.section
      ? [{ attached: daemonId === this.options.sources.attached?.id, daemonId, hostname: hostname(daemonId), data: value.data }] : []);
    let data: ReturnType<typeof mergeStatsSections> = null;
    let mergeFailure: string | null = null;
    try {
      data = mergeStatsSections(answered, {
        logicalProject: (daemonId, projectId) => location(daemonId, projectId)?.logicalProjectId ?? null,
        isWorkspace: (daemonId, projectId) => location(daemonId, projectId)?.project?.kind === "workspace",
      });
    } catch (error) {
      mergeFailure = this.failure(error);
      this.options.log({ source: "STATS", subject: "merge", status: "failed", error });
    }
    const failed = facts.find(({ fact }) => fact.failure);
    const failure = mergeFailure ?? (failed ? `${hostname(failed.daemonId)}: ${failed.fact.failure}`.slice(0, 512) : null);
    const complete = facts.length > 0 && facts.every(({ fact }) => fact.phase === "current");
    // A failed daemon will never refine, so only answering ones decide whether refinement is still running.
    const refinements = facts.flatMap(({ fact, value }) => fact.failure ? [] : [value?.refinement ?? "pending"]);
    this.update(interest, {
      kind: "stats",
      phase: complete && !mergeFailure ? "current" : data ? "stale" : failure ? "failed" : "pending",
      failure,
      refinement: refinements.includes("pending") ? "pending" : refinements.includes("stale") || refinements.includes("failed") ? "stale" : "current",
      data,
    });
  }

  /** Concrete daemon projects behind a project-reference selection (null = every known project). */
  private rowTargets(selected: Extract<WorkspaceObserve["query"], { kind: "projectThreads" | "archivedThreads" | "stats" | "projectSelection" }>["projects"]) {
    const workspace = this.options.workspace.getSnapshot();
    const targets = new Map<DaemonId, Set<ProjectId>>();
    const add = (daemonId: DaemonId, projectId: ProjectId) => {
      const ids = targets.get(daemonId) ?? new Set<ProjectId>();
      ids.add(projectId);
      targets.set(daemonId, ids);
    };
    for (const project of workspace.projects) {
      if (selected && !selected.some(ref => ref.kind === "logical" && ref.projectId === project.id)) continue;
      for (const location of project.locations) add(location.daemonId, location.target.projectId);
      for (const location of project.observedLocations ?? []) add(location.daemonId, location.projectId);
    }
    for (const ref of selected ?? []) if (ref.kind === "location") add(ref.location.daemonId, ref.location.projectId);
    if (!selected) for (const project of workspace.observedProjects) {
      for (const location of project.locations) add(location.location.daemonId, location.location.projectId);
    }
    return { workspace, targets };
  }

  /** Keep one daemon observation per source, retargeted in place when its project set changes. */
  private observeTargets(interest: Interest, targets: ReadonlyMap<DaemonId, ReadonlySet<ProjectId>>,
    query: (projectIds: ProjectId[]) => Parameters<WorkbenchDaemonSource["observe"]>[0]) {
    for (const [id, existing] of interest.sources) {
      const projectIds = [...targets.get(id) ?? []].sort();
      if (areDeeplyEqual(projectIds, existing.projectIds)) continue;
      if (projectIds.length) {
        const next = query(projectIds);
        try {
          existing.observation.retarget(next);
          existing.projectIds = projectIds;
          continue;
        } catch {
          // Another app may share the old selection; acquire new demand before releasing our share.
          const source = this.options.sources.get(id);
          if (source) {
            const replacement = source.observe(next, () => this.refresh(interest));
            interest.sources.set(id, { projectIds, observation: replacement });
            existing.observation.release();
            continue;
          }
        }
      }
      interest.sources.delete(id);
      existing.observation.release();
    }
    for (const [id, ids] of targets) {
      if (interest.sources.has(id)) continue;
      const source = this.options.sources.get(id);
      if (!source) continue;
      const projectIds = [...ids].sort();
      interest.sources.set(id, { projectIds, observation: source.observe(query(projectIds), () => this.refresh(interest)) });
    }
  }

  private projectArchivedRows(interest: Interest) {
    const query = interest.request.query;
    if (query.kind !== "archivedThreads") return;
    const { workspace, targets } = this.rowTargets(query.projects);
    this.observeTargets(interest, targets, projectIds => ({ kind: "archivedThreads", projectIds, limit: query.limit }));
    const rows: WorkbenchProjectedThreadRow[] = [];
    const projects: WorkspaceArchivedThreads["projects"] = [];
    for (const [daemonId, ids] of targets) {
      const fact = interest.sources.get(daemonId)?.observation.getSnapshot();
      const archived = fact?.value?.kind === "archivedThreads" ? fact.value.projects : [];
      for (const projectId of ids) {
        const project = archived.find(item => item.projectId === projectId);
        projects.push({ location: { daemonId, projectId },
          phase: fact?.phase === "current" ? project?.phase ?? "pending" : fact?.phase ?? "pending",
          failure: project?.failure ?? fact?.failure ?? null, total: project?.total ?? 0 });
        const logical = workspace.projects.find(item => item.locations.some(location =>
          location.daemonId === daemonId && location.target.projectId === projectId));
        const location = logical?.locations.find(item => item.daemonId === daemonId && item.target.projectId === projectId);
        for (const entry of project?.rows ?? []) {
          rows.push({ logicalProjectId: logical?.id ?? null, location: { daemonId, projectId },
            hostname: location?.hostname ?? daemonId, rootPath: location?.rootPath ?? projectId, entry });
        }
      }
    }
    rows.sort((left, right) => right.entry.activityAt - left.entry.activityAt);
    const failure = projects.find(project => project.failure)?.failure ?? null;
    this.update(interest, { kind: "archivedThreads",
      phase: projects.every(project => project.phase === "current") ? "current" : rows.length ? "stale" : failure ? "failed" : "pending",
      failure, data: { members: rows.map(projectWorkspaceThreadMember), projects } });
  }

  /**
   * Every daemon answers the whole set in one retargeted batch, saying which threads it holds and where, so no thread
   * needs its own owner lookup. A thread appears once one daemon claims it, or as null once every daemon has answered
   * without claiming it; a daemon that cannot answer leaves unclaimed threads pending.
   */
  private projectThreadSummaries(interest: Interest) {
    const query = interest.request.query;
    if (query.kind !== "threadSummaries") return;
    const requested = [...new Set(query.threadIds)];
    const batchQuery = { kind: "threadSummaries" as const, threadIds: [...requested].sort() };
    const sources = this.options.sources.all();
    for (const [daemonId, batch] of interest.summaryBatches) {
      if (sources.some(source => source.id === daemonId)) continue;
      batch.release();
      interest.summaryBatches.delete(daemonId);
    }
    for (const source of sources) {
      const existing = interest.summaryBatches.get(source.id);
      try {
        if (existing) existing.retarget(batchQuery);
        else interest.summaryBatches.set(source.id, source.observe(batchQuery, () => this.refreshLater(interest)));
      } catch {
        // Another caller shares this batch's previous ids; take a batch of our own for the new ones.
        existing?.release();
        interest.summaryBatches.set(source.id, source.observe(batchQuery, () => this.refreshLater(interest)));
      }
    }
    let failure: string | null = null;
    const answers = sources.map(source => {
      const fact = interest.summaryBatches.get(source.id)!.getSnapshot();
      failure ??= fact.failure;
      const summaries = fact.value?.kind === "threadSummaries" ? fact.value.summaries : {};
      return { daemonId: source.id, summaries, settled: fact.phase === "current" && !fact.failure };
    });
    let presentation: PresentationSnapshot | undefined;
    const logicalProjectId = (daemonId: DaemonId, projectId: ProjectId) => (presentation ??= this.options.presentation.read())
      .locations.find(item => item.target.daemonId === daemonId && item.target.projectId === projectId)?.logicalProjectId ?? null;
    const data: WorkspaceThreadSummaries = {};
    const placement = this.options.placements.read();
    for (const threadId of requested) {
      const claims = answers.flatMap(answer => {
        const located = answer.summaries[threadId];
        return located ? [{ daemonId: answer.daemonId, located }] : [];
      });
      if (claims.length > 1) {
        failure ??= "A requested thread has conflicting daemon owners.";
        data[threadId] = null;
      } else if (claims[0]) {
        const { daemonId, located: { projectId, summary } } = claims[0];
        const row = placement.apply(summary.row);
        data[threadId] = { location: { daemonId, projectId }, logicalProjectId: logicalProjectId(daemonId, projectId),
          summary: row === summary.row ? summary : { ...summary, row } };
      } else if (answers.length && answers.every(answer => answer.settled && threadId in answer.summaries)) {
        data[threadId] = null;
      }
    }
    this.update(interest, {
      kind: "threadSummaries", data, failure,
      phase: Object.keys(data).length === requested.length ? "current" : failure ? "stale" : "pending",
    });
  }

  private projectRows(interest: Interest) {
    const query = interest.request.query;
    if (query.kind !== "projectThreads") return;
    const { workspace, targets } = this.rowTargets(query.projects);
    this.observeTargets(interest, targets, projectIds => ({ kind: "projectThreads", projectIds }));
    const sidebars = new Map<DaemonId, { projects: WorkbenchThreadSidebarRowSnapshot[] }>();
    const projects: WorkspaceThreadRows["projects"] = [];
    for (const [daemonId, ids] of targets) {
      const fact = interest.sources.get(daemonId)?.observation.getSnapshot();
      const rows = fact?.value?.kind === "projectThreads" ? fact.value.projects : [];
      // Sources already hold lean rows; the projection is identity-preserving for them.
      const lean = rows.flatMap(row => row.sidebar ? [projectSidebarRowSnapshot(row.sidebar)] : []);
      sidebars.set(daemonId, { projects: lean });
      for (const projectId of ids) {
        const row = rows.find(row => row.projectId === projectId);
        const sidebar = lean.find(item => item.projectId === projectId);
        projects.push({ location: { daemonId, projectId }, phase: fact?.phase === "current" ? row?.phase ?? "pending" : fact?.phase ?? "pending",
          failure: row?.failure ?? fact?.failure ?? null, ...(sidebar?.archivedCount ? { archivedCount: sidebar.archivedCount } : {}) });
      }
    }
    const presentation = this.options.presentation.read();
    const inFlight = this.options.launches?.inFlight() ?? new Map<string, WorkbenchDraftLaunchStage>();
    const rows: WorkbenchProjectedThreadRow[] = projectLogicalThreadRows(workspace.projects, sidebars, presentation, inFlight)
      .filter(row => targets.get(row.location.daemonId)?.has(row.location.projectId));
    const placement = ThreadPlacement.from(presentation);
    for (const project of workspace.observedProjects) for (const location of project.locations) {
      if (!targets.get(location.location.daemonId)?.has(location.location.projectId)) continue;
      const sidebar = sidebars.get(location.location.daemonId)?.projects.find(item => item.projectId === location.location.projectId);
      for (const entry of sidebar?.entries ?? []) {
        if (entry.entryKind !== "draft") rows.push({
          logicalProjectId: null, location: location.location, hostname: location.hostname, rootPath: location.project.rootPath,
          entry: placement.apply(entry),
          observedOnly: true,
        });
      }
    }
    interest.threadRows = rows;
    this.groupPromotedThreads(rows);
    const discoveryPending = !projects.length && (workspace.catalogues.length === 0
      || workspace.catalogues.some(source => source.phase === "pending" || source.phase === "stale"));
    const failure = projects.find(project => project.failure)?.failure ?? null;
    if (interest.holdingFirstRows) {
      // Daemons without a source cannot answer, so only reachable ones are waited on.
      if (discoveryPending || projects.some(project => project.phase === "pending" && interest.sources.has(project.location.daemonId))) return;
      interest.holdingFirstRows = false;
    }
    this.update(interest, { kind: "projectThreads",
      phase: !discoveryPending && projects.every(project => project.phase === "current") ? "current"
        : rows.length ? "stale" : failure ? "failed" : "pending",
      failure, data: { ...projectWorkbenchThreadMembership(rows, presentation, { settledLimit: query.settledLimit }), projects } });
  }

  /**
   * A promoted thread joins its parent's home folder once, when there is one: the presentation store keeps a receipt,
   * and this caller sends each thread once.
   */
  private groupPromotedThreads(rows: readonly WorkbenchProjectedThreadRow[]) {
    const promotions = rows.flatMap(({ entry, logicalProjectId }) => {
      if (entry.entryKind !== "thread" || !entry.promotedFrom || !logicalProjectId || this.sentPromotions.has(entry.threadId)) return [];
      this.sentPromotions.add(entry.threadId);
      return [{ threadId: entry.threadId, parentThreadId: entry.promotedFrom }];
    });
    if (!promotions.length) return;
    // Projection runs inside presentation listeners; the write publishes its own revision afterwards.
    queueMicrotask(() => {
      try {
        for (let at = 0; at < promotions.length; at += 200) {
          this.options.presentation.mutate({ kind: "groupPromotedThreads", promotions: promotions.slice(at, at + 200) });
        }
      } catch (error) {
        this.options.log({ source: "APP", subject: "promoted thread grouping", status: "failed", error });
      }
    });
  }

  private update(interest: Interest, payload: Payload) {
    if (!this.active(interest)) return;
    const previous = interest.value;
    const next = { ...payload, subscriptionId: interest.request.subscriptionId,
      generation: interest.request.generation, revision: previous.revision } as WorkspaceObservation;
    // The keyed diff doubles as the change test: no delta means nothing observable changed.
    const delta = diffObservationValue(previous, next, workspaceObservationShape(next.kind));
    if (!delta) return;
    interest.value = { ...next, revision: previous.revision + 1 };
    if (interest.opening) return;
    const query = interest.request.query;
    this.options.publishDelta({
      subscriptionId: interest.value.subscriptionId, generation: interest.value.generation, kind: interest.value.kind,
      baseRevision: previous.revision, revision: interest.value.revision, delta,
    }, query.kind === "thread" || query.kind === "threadOwner" ? query.threadId : null);
  }

  private active(interest: Interest) {
    return !this.closed && this.interests.get(interest.request.subscriptionId) === interest;
  }

  private retire(interest: Interest) {
    this.interests.delete(interest.request.subscriptionId);
    for (const stop of interest.stop) stop();
    interest.owner?.release();
    interest.thread?.observation.release();
    interest.gitPeers?.release();
    for (const source of interest.sources.values()) source.observation.release();
    for (const batch of interest.summaryBatches.values()) batch.release();
    this.pendingRefresh.delete(interest);
    this.deferredRefresh.delete(interest);
  }

  private failure(error: unknown) {
    return (error instanceof Error ? error.message : "Workspace query failed.")
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 512);
  }

  private releaseVoice(sessionId: string) {
    const session = this.voice.get(sessionId);
    if (!session) return;
    this.voice.delete(sessionId);
    for (const stop of session.stop) stop();
    session.release();
  }

  private releaseTranscript(id: string) {
    const subscription = this.transcripts.get(id);
    if (!subscription) return;
    this.transcripts.delete(id);
    subscription.read?.release();
    subscription.lease?.release();
    for (const stop of subscription.stop) stop();
  }

  private async demandTranscript(id: string, subscription: TranscriptSubscription, credit: number) {
    subscription.requestedCredit = Math.max(subscription.requestedCredit, credit);
    if (!subscription.deliveryStarted) return;
    if (subscription.pendingDemand) {
      const pending = subscription.pendingDemand;
      await pending;
      if (subscription.requestedCredit > 0 && this.transcripts.get(id) === subscription && subscription.lease) {
        await this.demandTranscript(id, subscription, subscription.requestedCredit);
      }
      return;
    }
    const lease = subscription.lease;
    if (!lease) return;
    const work = (async () => {
      while (subscription.requestedCredit > 0) {
        const requested = subscription.requestedCredit;
        subscription.requestedCredit = 0;
        let result;
        try {
          const oldest = subscription.delivered.oldestCursor;
          result = subscription.direct
            ? await this.readTranscriptSpan(subscription, oldest ? { before: oldest } : {})
            : await lease.demand(requested);
        } catch (error) {
          // A replaced lease (reconnect or owner move) rejects; its successor owns delivery now.
          if (this.transcripts.get(id) !== subscription || subscription.lease !== lease) return;
          throw error;
        }
        if (this.transcripts.get(id) !== subscription || subscription.lease !== lease) return;
        const update = subscription.delivered.deliver(result);
        if (update) this.publishTranscriptUpdate(id, update);
        if (subscription.delivered.acceptsLive) {
          for (const event of subscription.earlyLive.splice(0)) this.receiveDeliveredTranscript(id, subscription, event);
        }
        if (subscription.delivered.published && !subscription.sizing) this.sizeTranscript(id, subscription, lease);
      }
    })().finally(() => {
      if (subscription.pendingDemand === work) subscription.pendingDemand = null;
      if (!subscription.delivered.acceptsLive) subscription.earlyLive = [];
    });
    subscription.pendingDemand = work;
    return work;
  }

  /** Load history where the browser asked: at a place inside one gap, or around one item it wants to reach. */
  private async demandTranscriptAt(id: string, subscription: TranscriptSubscription, target: WorkspaceTranscriptDemandTarget) {
    while (subscription.pendingDemand) await subscription.pendingDemand.catch(() => {});
    const { delivered, lease } = subscription;
    // Unsized windows belong to daemons that cannot read at a place; they keep paging older history only.
    if (this.transcripts.get(id) !== subscription || !lease || !delivered.published || !delivered.sized) return;
    const span: WorkbenchTranscriptItemSpan | null = "itemId" in target
      ? delivered.delivers(target.itemId) ? null : { around: { itemId: target.itemId } }
      : delivered.gapRead(target.gapId, target.place);
    if (!span) return;
    const work = (async () => {
      const result = await this.readTranscriptSpan(subscription, span);
      if (this.transcripts.get(id) !== subscription || subscription.lease !== lease) return;
      subscription.direct = true;
      const update = delivered.deliver(result, {
        ...(span.after ? { after: span.after } : {}), ...(span.before ? { before: span.before } : {}),
      });
      if (update) this.publishTranscriptUpdate(id, update);
    })().finally(() => {
      if (subscription.pendingDemand === work) subscription.pendingDemand = null;
    });
    subscription.pendingDemand = work;
    return work;
  }

  /** One bounded read straight from the subscription's daemon, past the reservoir. */
  private readTranscriptSpan(subscription: TranscriptSubscription, span: WorkbenchTranscriptItemSpan) {
    if (!subscription.source) throw new Error("Transcript item delivery is unavailable.");
    return subscription.source.prefetchTranscript({
      ...span, maxBytes: DIRECT_TRANSCRIPT_READ_BYTES, protocolVersion: 5, threadId: subscription.threadId,
    }, this.cancellation.signal);
  }

  /** Ask the daemon how large every turn is, once per delivery, so unread history can draw as sized gaps. */
  private sizeTranscript(id: string, subscription: TranscriptSubscription, lease: WorkbenchTranscriptReservoirLease) {
    const { source } = subscription;
    if (!source) return;
    subscription.sizing = true;
    void source.prefetchTranscript({
      extents: true, maxBytes: 1, protocolVersion: 5, threadId: subscription.threadId,
    }, this.cancellation.signal).then(result => {
      // A daemon that predates extents answers with an ordinary page; its window stays unsized.
      if (!result.turnExtents || this.transcripts.get(id) !== subscription || subscription.lease !== lease) return;
      const update = subscription.delivered.size(result.turnExtents);
      if (update) this.publishTranscriptUpdate(id, update);
    }).catch(error => {
      this.options.log({ source: "TRANSCRIPT", subject: "history sizing", status: "failed", error });
    });
  }

  /** Bounded delivery: daemon live changes are rebased onto what this browser was delivered. */
  private receiveDeliveredTranscript(id: string, subscription: TranscriptSubscription, event: WorkbenchDaemonTranscriptEvent) {
    const { delivered } = subscription;
    if (event.kind === "transcriptState") {
      this.options.publishTranscript({ ...event, data: { ...event.data, subscriptionId: id } });
      return;
    }
    const update = event.kind === "transcriptSnapshot"
      ? event.data.snapshot ? { kind: "structure" as const, snapshot: event.data.snapshot, removedItemIds: [] } : { kind: "absent" as const }
      : event.data.update;
    if (update.kind === "absent") {
      subscription.earlyLive = [];
      delivered.awaitLiveBaseline();
      this.publishTranscriptUpdate(id, update);
      return;
    }
    // Moments list the whole thread, whatever this browser was delivered.
    if (update.kind === "moments") {
      if (subscription.browserBaselined) this.publishTranscriptUpdate(id, update);
      else subscription.heldMoments.push(update);
      return;
    }
    if (!delivered.acceptsLive) {
      // Bounded by the first delivery: once no demand is in flight, nothing would ever replay the buffer.
      if (subscription.pendingDemand) subscription.earlyLive.push(event);
      return;
    }
    if (update.kind === "structure") {
      const rebased = delivered.receive(update.snapshot, update.removedItemIds);
      if (rebased) this.publishTranscriptUpdate(id, rebased);
      return;
    }
    if (update.kind === "text" ? delivered.delivers(update.itemId) : delivered.loadsTurn(update.turnId)) {
      this.publishTranscriptUpdate(id, update);
    }
  }

  private publishTranscriptUpdate(id: string, update: TranscriptStreamUpdate) {
    this.options.publishTranscript({ kind: "transcriptStream", data: { subscriptionId: id, update } });
    const subscription = this.transcripts.get(id);
    if (!subscription || subscription.browserBaselined) return;
    if (update.kind !== "absent" && !(update.kind === "structure" && update.reset)) return;
    subscription.browserBaselined = true;
    for (const held of subscription.heldMoments.splice(0)) this.publishTranscriptUpdate(id, held);
  }

  private observeProvider(source: WorkbenchDaemonSource) {
    if (this.providerListeners.has(source.id)) return;
    this.providerListeners.set(source.id, source.socket.onNotification((notification, harness) => {
      if (notification.method === "account/updated" || notification.method === "account/rateLimits/updated"
        || notification.method === "models/updated") {
        this.options.publishThreadEvent(notification, harness, source.id);
        return;
      }
      const params = notification.params;
      const threadId = "threadId" in params && typeof params.threadId === "string" ? params.threadId
        : "thread" in params && params.thread && typeof params.thread === "object" && "id" in params.thread
          && typeof params.thread.id === "string" ? params.thread.id : null;
      if (!threadId) return;
      const demanded = [...this.interests.values()].some(interest => {
        const owner = interest.owner?.getSnapshot();
        return owner?.phase === "current" && owner.location.daemonId === source.id && owner.identity.threadId === threadId;
      }) || [...this.transcripts.values()].some(subscription => subscription.source === source && subscription.threadId === threadId);
      if (demanded) this.options.publishThreadEvent(notification, harness, source.id);
    }));
  }
}
