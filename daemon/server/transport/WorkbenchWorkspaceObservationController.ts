/*
 * Exports:
 * - default WorkbenchWorkspaceObservationController: own named daemon observations, the selected-project and upstream
 *   fetch demand they imply, and keyed deltas.
 * - DaemonObservationChange: first-value or revision-relative delta publication.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import {
  DaemonWorkspaceObserveSchema, DaemonWorkspaceRetargetSchema, RETARGETABLE_QUERY_KINDS, WorkspaceReleaseSchema,
  applyThreadSummariesPatch, daemonObservationShape,
  type DaemonWorkspaceObserve, type DaemonWorkspaceObservation, type DaemonWorkspaceQuery, type DaemonWorkspaceRetarget,
} from "workbench-shared/workbench/workspace/workspace-observation";
import type { LocatedThreadSummary } from "workbench-shared/workbench/thread/thread-summary";
import type WorkbenchThreadSummaryIndex from "../thread/WorkbenchThreadSummaryIndex";
import type WorkbenchForwardedAttentionElsewhere from "../subagents/WorkbenchForwardedAttentionElsewhere";
import type { ThreadRuntime, WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import { diffObservationValue, type ObservationDelta } from "workbench-shared/workbench/workspace/observation-patch";
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { ProjectIdSchema, ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import {
  hasUnarchivedSidebarWork, WorkbenchHarnessSchema, type WorkbenchProjectThreadSummary, type WorkbenchThreadSidebarSnapshot,
} from "workbench-shared/workbench/thread/thread-state";
import { coarseActivity, projectSidebarRow, projectSidebarRowSnapshot } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchThreadIdentityController from "../thread/WorkbenchThreadIdentityController";
import type WorkbenchThreadStateController from "../thread/WorkbenchThreadStateController";
import type WorkbenchProjectSnapshotController from "../project/WorkbenchProjectSnapshotController";
import type WorkbenchProjectFileController from "../project/WorkbenchProjectFileController";
import type WorkbenchProjectLanguageController from "../language/WorkbenchProjectLanguageController";
import type { WorkbenchReloadDirtSnapshot } from "workbench-shared/reload/workbench-reload";
import type WorkbenchStatsController from "../stats/WorkbenchStatsController";
import type WorkbenchWorkingTreeController from "../git/WorkbenchWorkingTreeController";
import type WorkbenchAccountLimitsController from "../providers/WorkbenchAccountLimitsController";
import type WorkbenchBranchPositionController from "../git/WorkbenchBranchPositionController";
import type { UpstreamFetchFocus } from "../git/upstream-fetch-schedule";
import type WorkbenchVisController from "../vis/WorkbenchVisController";
import type { WorkbenchProjectStateUpdate } from "workbench-shared/workbench/project/project-state";
import type { WorkbenchStatsInvalidation } from "../stats/WorkbenchStatsObservation";

type Payload = {
  [Kind in DaemonWorkspaceObservation["kind"]]: Omit<
    Extract<DaemonWorkspaceObservation, { kind: Kind }>, "subscriptionId" | "generation" | "revision"
  >;
}[DaemonWorkspaceObservation["kind"]];

/** `null` change = a full value (first value or restore); otherwise a keyed delta onto `baseRevision`. */
export type DaemonObservationChange = { baseRevision: number; delta: ObservationDelta } | null;

interface Observation<Client extends object> {
  client: Client;
  connectionId: string;
  request: DaemonWorkspaceObserve;
  value: DaemonWorkspaceObservation;
  /** True while `observe` runs: its return value already carries these changes, so nothing is published. */
  opening: boolean;
  cancellation: AbortController;
  dirty: Set<ProjectId>;
  work: Promise<void> | null;
  identityRead: Promise<void> | null;
  stopTree: (() => void) | null;
  stats: { invalidate(kind: WorkbenchStatsInvalidation): void; release(): void } | null;
  /** Last seen inputs of a working-tree summary: changed paths and claims. A summary reruns only when one moves. */
  summaryInputs: { changes: string | null; claims: string | null } | null;
  /** Summary ids changed during this task; one flush projects their latest canonical values. */
  pendingSummaries: Set<string>;
}

/** A thread or branch position keeps its folder's upstream loosely fresh; the git panel's reads keep it close. */
const UPSTREAM_FETCH_FOCUS: Partial<Record<DaemonWorkspaceQuery["kind"], UpstreamFetchFocus>> = {
  thread: "ambient", branchPosition: "ambient",
  branchCommits: "focused", branchHistory: "focused", branchList: "focused", stashList: "focused",
};

type ProjectListKind = "summaries" | "projectPlacement" | "projectThreads" | "archivedThreads";
const projectListKinds = new Set<string>(["summaries", "projectPlacement", "projectThreads", "archivedThreads"]);

function failure(error: unknown) {
  return (error instanceof Error ? error.message : "Workspace observation failed.")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 512);
}

/** Newest archived top-level threads first; subagents stay with their parent's thread observation. */
function archivedRows(sidebar: WorkbenchThreadSidebarSnapshot, limit: number) {
  const archived = sidebar.entries.filter(entry => entry.entryKind === "thread" && entry.metadata.archived)
    .sort((left, right) => right.activityAt - left.activityAt);
  return { total: archived.length, rows: archived.slice(0, limit).map(entry => projectSidebarRow(entry)) };
}

function observedThreadEntry(entry: WorkbenchThreadSidebarEntry): WorkbenchThreadSidebarEntry {
  return { ...entry, activityAt: coarseActivity(entry.activityAt) };
}

function replaceProject<Item extends { projectId: string }>(items: readonly Item[], next: Item) {
  return items.some(item => item.projectId === next.projectId)
    ? items.map(item => item.projectId === next.projectId ? next : item) : [...items, next];
}

export default class WorkbenchWorkspaceObservationController<Client extends object> {
  private readonly observations = new Map<string, Observation<Client>>();
  private readonly unsubscribe: Array<() => void>;
  private closed = false;
  private summaryFlushQueued = false;
  private readonly updateDemand: ReturnType<import("../runtime/WorkbenchInstallationUpdateController").default["trackProjectDemand"]> | undefined;
  private readonly fetchDemand: ReturnType<WorkbenchBranchPositionController["trackFetchDemand"]> | undefined;

  constructor(private readonly owners: {
    installationUpdate?: Pick<import("../runtime/WorkbenchInstallationUpdateController").default, "read" | "subscribe" | "trackProjectDemand">;
    gitRuntime?: Pick<import("../git/WorkbenchGitRuntimeController").default, "read" | "subscribe" | "recheck">;
    reload: { read(): WorkbenchReloadDirtSnapshot; subscribe(listener: () => void): () => void };
    catalogue: Pick<WorkbenchProjectCatalogController, "getFacts" | "subscribe">;
    identities: Pick<WorkbenchThreadIdentityController, "findThread" | "resolve" | "subscribe">;
    threads: Pick<WorkbenchThreadStateController,
      "peekProject" | "readProject" | "peekProjectSummary" | "getProjectThreadSummary" | "subscribeProjects"
      | "readWorkspaceThread">;
    /** Canonical per-thread summaries for `threadSummaries` batches. */
    summaries?: Pick<WorkbenchThreadSummaryIndex, "peek" | "read" | "subscribe">;
    /** Parents whose forwarded child elsewhere needs the user; their rows fold that attention. */
    forwardedAttentionElsewhere?: Pick<WorkbenchForwardedAttentionElsewhere, "parentsAsking" | "subscribe">;
    projects: Pick<WorkbenchProjectSnapshotController, "observe" | "getCurrentUpdate">;
    files?: Pick<WorkbenchProjectFileController, "observe">;
    language?: Pick<WorkbenchProjectLanguageController, "observe">;
    stats?: Pick<WorkbenchStatsController, "observe">;
    workingTree?: Pick<WorkbenchWorkingTreeController, "summary">;
    branchPositions?: Pick<WorkbenchBranchPositionController,
      "observe" | "observeCommits" | "observeHistory" | "observeBranches" | "observeStashes" | "trackFetchDemand">;
    accountLimits?: Pick<WorkbenchAccountLimitsController, "observe">;
    vis?: Pick<WorkbenchVisController, "observe" | "readSnapshot">;
    /** Live per-thread provider facts; `subscribe` names threads whose runtime changed. */
    runtime?: {
      readMany(entries: readonly Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>[]): Promise<ReadonlyMap<string, ThreadRuntime>>;
      readTokenUsage(threadId: string): Promise<ThreadRuntime["tokenUsage"]>;
      subscribe(listener: (threadId: string, change: Partial<ThreadRuntime> | null) => void): () => void;
    };
    publish(client: Client, observation: DaemonWorkspaceObservation, change: DaemonObservationChange): void;
    log: ProcessLogPort;
    cooperate?: () => Promise<void>;
  }) {
    this.updateDemand = owners.installationUpdate?.trackProjectDemand(projectId =>
      [...this.observations.values()].some(({ request: { query } }) =>
        query.kind === "projectSelection" && query.projectIds.includes(projectId)));
    this.fetchDemand = owners.branchPositions?.trackFetchDemand(() => this.upstreamFetchDemand());
    this.unsubscribe = [
      ...(owners.installationUpdate ? [owners.installationUpdate.subscribe(() => {
        for (const observation of this.observations.values()) {
          if (observation.request.query.kind === "update") this.update(observation, {
            kind: "update", phase: "current", failure: null, data: owners.installationUpdate!.read(),
          });
        }
      })] : []),
      ...(owners.gitRuntime ? [owners.gitRuntime.subscribe(() => {
        for (const observation of this.observations.values()) {
          if (observation.request.query.kind === "gitRuntime") this.update(observation, this.gitRuntimePayload());
        }
      })] : []),
      owners.reload.subscribe(() => {
        for (const observation of this.observations.values()) {
          if (observation.request.query.kind === "runtime") this.update(observation, {
            kind: "runtime", phase: "current", failure: null, data: this.readReload(),
          });
        }
      }),
      owners.catalogue.subscribe(() => this.catalogueChanged()),
      owners.identities.subscribe(threadId => this.identityChanged(threadId)),
      owners.threads.subscribeProjects(projectId => this.projectChanged(projectId)),
      ...(owners.runtime ? [owners.runtime.subscribe((threadId, change) => this.runtimeChanged(threadId, change))] : []),
      ...(owners.summaries ? [owners.summaries.subscribe(threadId => this.summaryChanged(threadId))] : []),
      ...(owners.forwardedAttentionElsewhere ? [owners.forwardedAttentionElsewhere.subscribe(projectIds => {
        for (const projectId of projectIds) this.projectChanged(projectId);
      })] : []),
    ];
  }

  observe(client: Client, connectionId: string, input: DaemonWorkspaceObserve, initialRevision = 0) {
    if (this.closed) throw new Error("Workspace observations are reloading.");
    const request = DaemonWorkspaceObserveSchema.parse(input);
    const key = this.key(connectionId, request.subscriptionId);
    const existing = this.observations.get(key);
    if (existing && request.generation <= existing.request.generation) {
      if (request.generation === existing.request.generation && areDeeplyEqual(request.query, existing.request.query)) {
        return existing.value;
      }
      throw new Error("Workspace observation arguments belong to an obsolete generation.");
    }
    if (existing) this.retire(existing);
    const initial = { ...this.initial(request), revision: initialRevision };
    const observation: Observation<Client> = {
      client, connectionId, request, value: initial, opening: true, cancellation: new AbortController(),
      dirty: new Set(), work: null, identityRead: null, stopTree: null, stats: null, summaryInputs: null,
      pendingSummaries: new Set(),
    };
    this.observations.set(key, observation);
    try { this.start(observation); }
    finally {
      observation.opening = false;
      this.demandChanged();
    }
    return observation.value;
  }

  private demandChanged() {
    this.updateDemand?.refresh();
    this.fetchDemand?.refresh();
  }

  /** Observed projects, each at the closest focus any of its observations asks for. */
  private upstreamFetchDemand() {
    const demand = new Map<string, UpstreamFetchFocus>();
    for (const { request: { query } } of this.observations.values()) {
      const focus = UPSTREAM_FETCH_FOCUS[query.kind];
      if (!focus || !("projectId" in query)) continue;
      const projectId = this.canonicalProject(query.projectId);
      if (demand.get(projectId) !== "focused") demand.set(projectId, focus);
    }
    return demand;
  }

  private start(observation: Observation<Client>) {
    const request = observation.request;
    switch (request.query.kind) {
      case "projectSelection": break;
      case "runtime": break;
      case "update": break;
      // A newly watching app may follow a Git upgrade made outside Workbench, so each one checks again.
      case "gitRuntime": void this.owners.gitRuntime?.recheck().catch((error: unknown) => {
        this.owners.log({ source: "GIT", subject: "Git version check", status: "failed", error });
      }); break;
      case "catalogue": break;
      case "threadIdentity": this.readIdentity(observation); break;
      case "thread": this.readThread(observation); break;
      case "projectFile": {
        const files = this.owners.files;
        if (!files) {
          this.update(observation, { kind: "projectFile", phase: "unavailable", failure: "File observations are unavailable.", data: null });
          break;
        }
        const handle = files.observe(request.query.projectId, request.query.path, () => {
          this.update(observation, { kind: "projectFile", ...handle.read() });
        });
        observation.stopTree = handle.release;
        this.update(observation, { kind: "projectFile", ...handle.read() });
        break;
      }
      case "projectLanguage": {
        const language = this.owners.language;
        if (!language) {
          this.update(observation, { kind: "projectLanguage", phase: "unavailable", failure: "Language sessions are unavailable.", data: null });
          break;
        }
        const handle = language.observe(request.query.projectId, request.query.path, () => {
          this.update(observation, { kind: "projectLanguage", phase: "current", failure: null, data: handle.read() });
        });
        observation.stopTree = handle.release;
        this.update(observation, { kind: "projectLanguage", phase: "current", failure: null, data: handle.read() });
        break;
      }
      case "projectTree":
        observation.stopTree = this.owners.projects.observe(request.query.projectId, project => {
          this.update(observation, { kind: "projectTree", phase: "current", failure: null, project });
        }, message => {
          const project = observation.value.kind === "projectTree" ? observation.value.project : null;
          this.update(observation, { kind: "projectTree", phase: project ? "stale" : "failed", failure: message, project });
        });
        break;
      case "accountLimits": {
        const limits = this.owners.accountLimits;
        if (!limits) {
          this.update(observation, { kind: "accountLimits", phase: "unavailable", failure: "Account limits are unavailable.", limits: null });
          break;
        }
        // Opening may answer synchronously (an unsupported provider); the value below covers that.
        let handle: ReturnType<typeof limits.observe> | null = null;
        handle = limits.observe(request.query.provider, () => {
          if (handle) this.update(observation, { kind: "accountLimits", ...handle.read() });
        });
        const opened = handle;
        observation.stopTree = () => opened.release();
        this.update(observation, { kind: "accountLimits", ...opened.read() });
        break;
      }
      case "branchPosition": {
        const positions = this.owners.branchPositions;
        if (!positions) {
          this.update(observation, { kind: "branchPosition", phase: "unavailable", failure: "Branch positions are unavailable.", position: null });
          break;
        }
        // Counting may settle synchronously; the read below covers that.
        let handle: ReturnType<typeof positions.observe> | null = null;
        handle = positions.observe(request.query.projectId, request.query.peers, () => {
          if (handle) this.update(observation, { kind: "branchPosition", ...handle.read() });
        });
        const opened = handle;
        observation.stopTree = () => opened.release();
        this.update(observation, { kind: "branchPosition", ...opened.read() });
        break;
      }
      case "branchCommits": {
        const positions = this.owners.branchPositions;
        if (!positions) {
          this.update(observation, { kind: "branchCommits", phase: "unavailable", failure: "Commit previews are unavailable.", data: null });
          break;
        }
        let handle: ReturnType<typeof positions.observeCommits> | null = null;
        handle = positions.observeCommits(request.query.projectId, request.query, () => {
          if (handle) this.update(observation, { kind: "branchCommits", ...handle.read() });
        });
        const opened = handle;
        observation.stopTree = () => opened.release();
        this.update(observation, { kind: "branchCommits", ...opened.read() });
        break;
      }
      case "branchHistory": {
        const positions = this.owners.branchPositions;
        if (!positions) {
          this.update(observation, { kind: "branchHistory", phase: "unavailable", failure: "Commit history is unavailable.", data: null });
          break;
        }
        const { limit, peers } = request.query;
        let handle: ReturnType<typeof positions.observeHistory> | null = null;
        handle = positions.observeHistory(request.query.projectId, { limit, peers }, () => {
          if (handle) this.update(observation, { kind: "branchHistory", ...handle.read() });
        });
        const opened = handle;
        observation.stopTree = () => opened.release();
        this.update(observation, { kind: "branchHistory", ...opened.read() });
        break;
      }
      case "branchList": {
        const positions = this.owners.branchPositions;
        if (!positions) {
          this.update(observation, { kind: "branchList", phase: "unavailable", failure: "Branches are unavailable.", data: null });
          break;
        }
        let handle: ReturnType<typeof positions.observeBranches> | null = null;
        handle = positions.observeBranches(request.query.projectId, () => {
          if (handle) this.update(observation, { kind: "branchList", ...handle.read() });
        });
        const opened = handle;
        observation.stopTree = () => opened.release();
        this.update(observation, { kind: "branchList", ...opened.read() });
        break;
      }
      case "stashList": {
        const positions = this.owners.branchPositions;
        if (!positions) {
          this.update(observation, { kind: "stashList", phase: "unavailable", failure: "Stashes are unavailable.", data: null });
          break;
        }
        let handle: ReturnType<typeof positions.observeStashes> | null = null;
        handle = positions.observeStashes(request.query.projectId, () => {
          if (handle) this.update(observation, { kind: "stashList", ...handle.read() });
        });
        const opened = handle;
        observation.stopTree = () => opened.release();
        this.update(observation, { kind: "stashList", ...opened.read() });
        break;
      }
      case "threadVis": {
        const vis = this.owners.vis;
        if (!vis) {
          this.update(observation, { kind: "threadVis", phase: "unavailable", failure: "Vis sessions are unavailable.", data: null });
          break;
        }
        const handle = vis.observe(request.query.threadId, () => {
          this.update(observation, { kind: "threadVis", phase: "current", failure: null, data: handle.read() });
        });
        observation.stopTree = () => handle.release();
        this.update(observation, { kind: "threadVis", phase: "current", failure: null, data: handle.read() });
        break;
      }
      case "visSnapshot": {
        const vis = this.owners.vis;
        const query = request.query;
        if (!vis) {
          this.update(observation, { kind: "visSnapshot", phase: "unavailable", failure: "Vis sessions are unavailable.", data: null });
          break;
        }
        // Snapshots never change; one read settles the observation.
        void vis.readSnapshot(query.sessionId, query.snapshotKind).then(data => {
          this.update(observation, { kind: "visSnapshot", phase: data ? "current" : "unavailable",
            failure: data ? null : "This vis snapshot is no longer stored.", data });
        }, error => {
          const message = failure(error);
          this.owners.log({ source: "WS", subject: `observe visSnapshot ${query.sessionId}`, status: "failed", error });
          this.update(observation, { kind: "visSnapshot", phase: "failed", failure: message, data: null });
        });
        break;
      }
      case "workingTreeSummary": {
        const projectId = request.query.projectId;
        const changedPaths = (update: WorkbenchProjectStateUpdate | null) => update ? Object.keys(update.snapshot.changes).sort().join("\0") : null;
        observation.summaryInputs = {
          changes: changedPaths(this.owners.projects.getCurrentUpdate(projectId)), claims: this.claimsKey(projectId),
        };
        // The project snapshot loop already tracks Git changes; a summary rereads only when its changed paths move.
        observation.stopTree = this.owners.projects.observe(projectId, update => {
          const changes = changedPaths(update);
          if (!observation.summaryInputs || observation.summaryInputs.changes === changes) return;
          observation.summaryInputs.changes = changes;
          this.readSummary(observation);
        }, undefined, { tree: false });
        this.readSummary(observation);
        break;
      }
      case "summaries":
      case "projectPlacement":
      case "projectThreads":
      case "archivedThreads":
        this.selectProjects(observation);
        break;
      case "threadSummaries":
        this.readSummaries(observation);
        break;
      case "stats":
        if (!this.owners.stats) {
          this.update(observation, { kind: "stats", phase: "unavailable", failure: "Statistics are unavailable.", refinement: "unavailable", data: null });
          break;
        }
        observation.stats = this.owners.stats.observe(request.query.request, state => this.update(observation, { kind: "stats", ...state }));
        break;
    }
  }

  /** Replace selection or summary-batch ids without dropping retained demand. */
  retarget(connectionId: string, input: DaemonWorkspaceRetarget) {
    if (this.closed) throw new Error("Workspace observations are reloading.");
    const request = DaemonWorkspaceRetargetSchema.parse(input);
    const observation = this.observations.get(this.key(connectionId, request.subscriptionId));
    if (!observation || observation.request.generation !== request.generation) {
      throw new Error("Workspace observation to retarget is not open.");
    }
    const current = observation.request.query;
    const query: DaemonWorkspaceQuery | null = !("patch" in request) ? request.query
      : current.kind === "threadSummaries"
        ? { kind: "threadSummaries", threadIds: applyThreadSummariesPatch(current.threadIds, request.patch) } : null;
    const kind = query?.kind;
    if (!query || current.kind !== kind || !RETARGETABLE_QUERY_KINDS.has(kind)) {
      throw new Error("Only thread summary batches, thread views and project selections or rows can be retargeted.");
    }
    observation.request = { subscriptionId: request.subscriptionId, generation: request.generation, query };
    if (kind === "projectSelection") this.updateDemand?.refresh();
    else if (kind === "threadSummaries") this.readSummaries(observation);
    else if (kind === "thread") this.readThread(observation);
    // Rows already held for projects that stay selected are kept, so the change ships as a delta.
    else this.selectProjects(observation);
    return { revision: observation.value.revision };
  }

  release(connectionId: string, input: { subscriptionId: string; generation: number }) {
    const request = WorkspaceReleaseSchema.parse(input);
    const observation = this.observations.get(this.key(connectionId, request.subscriptionId));
    if (observation?.request.generation === request.generation) this.retire(observation);
    return { released: true };
  }

  disconnect(connectionId: string) {
    for (const observation of this.observations.values()) {
      if (observation.connectionId === connectionId) this.retire(observation);
    }
  }

  captureInterests() {
    return [...this.observations.values()].map(({ client, connectionId, request, value }) => ({
      client, connectionId, request, revision: value.revision,
    }));
  }

  dispose() {
    this.closed = true;
    this.updateDemand?.release();
    this.fetchDemand?.release();
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    for (const observation of this.observations.values()) this.retire(observation);
  }

  /** Observers get lean rows without archived threads; live per-thread facts ride thread summaries. */
  private sidebar(sidebar: WorkbenchThreadSidebarSnapshot) {
    return projectSidebarRowSnapshot(sidebar, this.owners.forwardedAttentionElsewhere?.parentsAsking());
  }

  /** Activity to ten seconds, so a running agent's stream of items is one summary tick per window. */
  private summary(summary: WorkbenchProjectThreadSummary): WorkbenchProjectThreadSummary {
    return {
      ...summary,
      lastThreadUpdateAt: summary.lastThreadUpdateAt === null ? null : coarseActivity(summary.lastThreadUpdateAt),
      unsettledThreads: summary.unsettledThreads.map(entry => ({ ...entry, activityAt: coarseActivity(entry.activityAt) })),
    };
  }

  private initial(request: DaemonWorkspaceObserve): DaemonWorkspaceObservation {
    const envelope = { subscriptionId: request.subscriptionId, generation: request.generation, revision: 0 };
    const catalogue = this.owners.catalogue.getFacts();
    switch (request.query.kind) {
      case "projectSelection": return { ...envelope, kind: "projectSelection", phase: "current", failure: null };
      case "runtime": return { ...envelope, kind: "runtime", phase: "current", failure: null, data: this.readReload() };
      case "update": return { ...envelope, kind: "update", phase: this.owners.installationUpdate ? "current" : "pending",
        failure: null, data: this.owners.installationUpdate?.read() ?? null };
      case "gitRuntime": return { ...envelope, ...this.gitRuntimePayload() };
      case "catalogue": return {
        ...envelope, kind: "catalogue", phase: catalogue.phase, failure: catalogue.failure,
        catalogue: catalogue.catalogue, locations: catalogue.locations,
      };
      case "summaries": return {
        ...envelope, kind: "summaries", phase: "pending", failure: null,
        projects: [], pendingProjectIds: [], failures: [],
      };
      case "projectPlacement": return {
        ...envelope, kind: "projectPlacement", phase: "pending", failure: null,
        projects: [], pendingProjectIds: [], failures: [],
      };
      case "projectThreads": return {
        ...envelope, kind: "projectThreads", phase: "pending", failure: null,
        projects: request.query.projectIds.map(projectId => {
          const sidebar = this.owners.threads.peekProject(projectId);
          return { projectId, phase: sidebar ? "current" as const : "pending" as const, failure: null,
            sidebar: sidebar ? this.sidebar(sidebar) : null };
        }),
      };
      case "archivedThreads": {
        const limit = request.query.limit;
        return {
          ...envelope, kind: "archivedThreads", phase: "pending", failure: null,
          projects: request.query.projectIds.map(projectId => {
            const sidebar = this.owners.threads.peekProject(projectId);
            return sidebar ? { projectId, phase: "current" as const, failure: null, ...archivedRows(sidebar, limit) }
              : { projectId, phase: "pending" as const, failure: null, total: 0, rows: [] };
          }),
        };
      }
      case "projectTree": {
        const project = this.owners.projects.getCurrentUpdate(request.query.projectId);
        return { ...envelope, kind: "projectTree", phase: project ? "current" : "pending", failure: null, project };
      }
      case "threadIdentity": return {
        ...envelope, kind: "threadIdentity", phase: "pending", failure: null, identity: null,
      };
      case "thread": return { ...envelope, kind: "thread", phase: "pending", failure: null, data: null, runtime: {} };
      case "projectFile": return { ...envelope, kind: "projectFile", phase: "pending", failure: null, data: null };
      case "projectLanguage": return { ...envelope, kind: "projectLanguage", phase: "pending", failure: null, data: null };
      case "workingTreeSummary": return { ...envelope, kind: "workingTreeSummary", phase: "pending", failure: null, summary: null };
      case "branchPosition": return { ...envelope, kind: "branchPosition", phase: "pending", failure: null, position: null };
      case "branchCommits": return { ...envelope, kind: "branchCommits", phase: "pending", failure: null, data: null };
      case "branchHistory": return { ...envelope, kind: "branchHistory", phase: "pending", failure: null, data: null };
      case "branchList": return { ...envelope, kind: "branchList", phase: "pending", failure: null, data: null };
      case "stashList": return { ...envelope, kind: "stashList", phase: "pending", failure: null, data: null };
      case "accountLimits": return { ...envelope, kind: "accountLimits", phase: "pending", failure: null, limits: null };
      case "stats": return { ...envelope, kind: "stats", phase: "pending", failure: null, refinement: "pending", data: null };
      case "threadVis": return { ...envelope, kind: "threadVis", phase: "pending", failure: null, data: null };
      case "visSnapshot": return { ...envelope, kind: "visSnapshot", phase: "pending", failure: null, data: null };
      case "threadSummaries": return { ...envelope, kind: "threadSummaries", phase: "pending", failure: null, summaries: {} };
    }
  }

  /**
   * Publishes every requested thread already summarised, removes threads dropped by a retarget, then reads the rest.
   * Threads this daemon does not know resolve one owner lookup at a time and observers re-project the whole batch per
   * delta, so their null answers wait for the next found summary or the last read. A read that lands after its thread
   * left the batch is discarded.
   */
  private readSummaries(observation: Observation<Client>) {
    const query = observation.request.query;
    if (query.kind !== "threadSummaries" || observation.value.kind !== "threadSummaries") return;
    observation.pendingSummaries.clear();
    const index = this.owners.summaries;
    if (!index) {
      this.update(observation, { kind: "threadSummaries", phase: "unavailable", failure: "Thread summaries are unavailable.", summaries: {} });
      return;
    }
    const previous = observation.value.summaries;
    const summaries: Record<string, LocatedThreadSummary | null> = {};
    const missing: string[] = [];
    for (const threadId of new Set(query.threadIds)) {
      const peeked = index.peek(threadId);
      if (peeked) summaries[threadId] = peeked;
      else if (threadId in previous) summaries[threadId] = previous[threadId]!;
      else missing.push(threadId);
    }
    this.update(observation, { kind: "threadSummaries", phase: missing.length ? "pending" : "current", failure: null, summaries });
    let outstanding = missing.length;
    const unknown: string[] = [];
    const settled = () => {
      outstanding -= 1;
      if (outstanding) return;
      for (const threadId of unknown.splice(0)) this.acceptSummary(observation, threadId);
    };
    for (const threadId of missing) {
      void index.read(threadId).then(located => {
        if (!located) unknown.push(threadId);
        else for (const ready of [threadId, ...unknown.splice(0)]) this.acceptSummary(observation, ready);
        settled();
      }, error => {
        const message = failure(error);
        this.owners.log({ source: "WS", subject: `observe threadSummaries ${threadId}`, status: "failed", error });
        settled();
        if (!this.active(observation) || observation.value.kind !== "threadSummaries") return;
        this.update(observation, { ...observation.value, phase: "stale", failure: message });
      });
    }
  }

  /** A read or change lands only while its thread is still in the batch. */
  private acceptSummary(observation: Observation<Client>, threadId: string) {
    const query = observation.request.query;
    if (!this.active(observation) || query.kind !== "threadSummaries" || observation.value.kind !== "threadSummaries"
      || !query.threadIds.includes(ThreadReferenceSchema.parse(threadId))) return;
    this.queueSummary(observation, threadId);
  }

  private summaryChanged(threadId: string) {
    for (const observation of this.observations.values()) {
      if (observation.value.kind === "threadSummaries" && threadId in observation.value.summaries) {
        this.queueSummary(observation, threadId);
      }
    }
  }

  private queueSummary(observation: Observation<Client>, threadId: string) {
    observation.pendingSummaries.add(threadId);
    if (this.summaryFlushQueued) return;
    this.summaryFlushQueued = true;
    queueMicrotask(() => {
      this.summaryFlushQueued = false;
      if (this.closed) return;
      for (const current of this.observations.values()) this.flushSummaries(current);
    });
  }

  private flushSummaries(observation: Observation<Client>) {
    const query = observation.request.query;
    if (!observation.pendingSummaries.size || query.kind !== "threadSummaries"
      || observation.value.kind !== "threadSummaries") return;
    const requested = new Set<string>(query.threadIds);
    const changed = [...observation.pendingSummaries].filter(threadId => requested.has(threadId));
    observation.pendingSummaries.clear();
    if (!changed.length) return;
    const summaries = { ...observation.value.summaries };
    for (const threadId of changed) summaries[threadId] = this.owners.summaries?.peek(threadId) ?? null;
    const pending = query.threadIds.some(threadId => !(threadId in summaries));
    this.update(observation, { ...observation.value, phase: pending ? "pending" : "current", summaries });
  }

  private catalogueChanged() {
    const facts = this.owners.catalogue.getFacts();
    for (const observation of this.observations.values()) {
      if (observation.request.query.kind === "catalogue") {
        this.update(observation, {
          kind: "catalogue", phase: facts.phase, failure: facts.failure,
          catalogue: facts.catalogue, locations: facts.locations,
        });
      } else if (observation.request.query.kind === "summaries"
        || observation.request.query.kind === "projectPlacement") this.selectProjects(observation);
    }
  }

  /** Pending until this machine's Git has answered a version check. */
  private gitRuntimePayload(): Extract<Payload, { kind: "gitRuntime" }> {
    const data = this.owners.gitRuntime?.read() ?? null;
    return { kind: "gitRuntime", phase: data ? "current" : "pending", failure: null, data };
  }

  private readReload() {
    const snapshot = this.owners.reload.read();
    return { ...snapshot, dirtyScopes: snapshot.dirtyScopes.map(scope => ({
      ...scope, dependantScopes: scope.dependantScopes ?? [],
    })) };
  }

  private selectedProjects(observation: Observation<Client>): readonly ProjectId[] {
    const query = observation.request.query;
    return query.kind === "projectThreads" || query.kind === "archivedThreads" ? query.projectIds
      : query.kind === "summaries" || query.kind === "projectPlacement"
        ? this.owners.catalogue.getFacts().catalogue?.data.map(project => project.id) ?? []
      : [];
  }

  private selectProjects(observation: Observation<Client>) {
    const selected = this.selectedProjects(observation);
    const selectedSet = new Set(selected);
    for (const id of observation.dirty) if (!selectedSet.has(id)) observation.dirty.delete(id);
    const value = observation.value;
    if (value.kind === "summaries") {
      const projects = selected.flatMap(id => {
        const peeked = this.owners.threads.peekProjectSummary(id);
        const current = (peeked ? this.summary(peeked) : null)
          ?? value.projects.find(project => project.projectId === id);
        if (!current) observation.dirty.add(id);
        return current ? [current] : [];
      });
      this.update(observation, {
        kind: "summaries", phase: observation.dirty.size ? "pending" : this.owners.catalogue.getFacts().phase,
        failure: null, projects, pendingProjectIds: [...observation.dirty],
        failures: value.failures.filter(item => selectedSet.has(item.projectId)),
      });
    } else if (value.kind === "projectPlacement") {
      const projects = selected.flatMap(projectId => {
        const sidebar = this.owners.threads.peekProject(projectId);
        const retained = value.projects.find(project => project.projectId === projectId);
        if (!sidebar) observation.dirty.add(projectId);
        return sidebar
          ? [{ projectId, hasUnarchivedWork: hasUnarchivedSidebarWork(sidebar.entries) }]
          : retained ? [retained] : [];
      });
      this.update(observation, {
        kind: "projectPlacement", phase: observation.dirty.size ? "pending" : this.owners.catalogue.getFacts().phase,
        failure: null, projects, pendingProjectIds: [...observation.dirty],
        failures: value.failures.filter(item => selectedSet.has(item.projectId)),
      });
    } else if (value.kind === "projectThreads") {
      const projects = selected.map(projectId => {
        const sidebar = this.owners.threads.peekProject(projectId);
        const retained = value.projects.find(project => project.projectId === projectId);
        if (sidebar) return { projectId, phase: "current" as const, failure: null,
          sidebar: this.sidebar(sidebar) };
        observation.dirty.add(projectId);
        return retained ?? { projectId, phase: "pending" as const, failure: null, sidebar: null };
      });
      this.update(observation, {
        kind: "projectThreads", phase: observation.dirty.size ? "pending" : "current", failure: null, projects,
      });
    } else if (value.kind === "archivedThreads" && observation.request.query.kind === "archivedThreads") {
      const limit = observation.request.query.limit;
      const projects = selected.map(projectId => {
        const sidebar = this.owners.threads.peekProject(projectId);
        const retained = value.projects.find(project => project.projectId === projectId);
        if (sidebar) return { projectId, phase: "current" as const, failure: null, ...archivedRows(sidebar, limit) };
        observation.dirty.add(projectId);
        return retained ?? { projectId, phase: "pending" as const, failure: null, total: 0, rows: [] };
      });
      this.update(observation, {
        kind: "archivedThreads", phase: observation.dirty.size ? "pending" : "current", failure: null, projects,
      });
    }
    this.drive(observation);
  }

  private projectChanged(projectId: ProjectId) {
    for (const observation of this.observations.values()) {
      const query = observation.request.query;
      // Thread activity in scope may carry new token usage; claims change through their own capture.
      if (query.kind === "stats") {
        const scope = query.request.projectIds;
        const inScope = !scope || scope.some(id => {
          const parsed = ProjectIdSchema.safeParse(id);
          return parsed.success && this.canonicalProject(parsed.data) === projectId;
        });
        if (inScope) observation.stats?.invalidate("activity");
        continue;
      }
      if (observation.request.query.kind === "thread"
        && this.canonicalProject(observation.request.query.projectId) === projectId) {
        this.readThread(observation);
        continue;
      }
      if (observation.request.query.kind === "workingTreeSummary"
        && this.canonicalProject(observation.request.query.projectId) === projectId) {
        // Thread activity also lands here; only a claim change can change which dirty paths are unclaimed.
        const claims = this.claimsKey(observation.request.query.projectId);
        if (observation.summaryInputs && observation.summaryInputs.claims !== claims) {
          observation.summaryInputs.claims = claims;
          this.readSummary(observation);
        }
        continue;
      }
      const selected = this.selectedProjects(observation).filter(id => this.canonicalProject(id) === projectId);
      if (!selected.length) continue;
      for (const id of selected) observation.dirty.add(id);
      this.drive(observation);
    }
  }

  private canonicalProject(projectId: ProjectId) {
    return this.owners.catalogue.getFacts().catalogue?.aliases?.find(alias => alias.alias === projectId)?.projectId
      ?? projectId;
  }

  private drive(observation: Observation<Client>) {
    if (observation.work || !observation.dirty.size || !this.active(observation)) return;
    if (!projectListKinds.has(observation.request.query.kind)) return;
    const work = (async () => {
      while (this.active(observation) && observation.dirty.size) {
        await (this.owners.cooperate?.() ?? new Promise<void>(resolve => setImmediate(resolve)));
        if (!this.active(observation)) return;
        const projectId = observation.dirty.values().next().value;
        if (!projectId) return;
        try {
          await this.refreshProject(observation, observation.request.query.kind as ProjectListKind, projectId);
        } catch (error) {
          if (!this.active(observation)) return;
          observation.dirty.delete(projectId);
          this.failProject(observation, projectId, error);
        }
      }
    })();
    observation.work = work;
    void work.then(() => {
      if (observation.work === work) observation.work = null;
      if (this.active(observation) && observation.dirty.size) this.drive(observation);
    }, error => {
      observation.work = null;
      if (this.active(observation)) this.owners.log({ source: "WS", subject: `observe ${observation.value.kind} scheduling`, status: "failed", error });
    });
  }

  private async refreshProject(observation: Observation<Client>, kind: ProjectListKind, projectId: ProjectId) {
    if (kind === "summaries") {
      const read = await this.owners.threads.getProjectThreadSummary(projectId);
      if (!this.active(observation)) return;
      const summary = this.summary(this.owners.threads.peekProjectSummary(projectId) ?? read);
      observation.dirty.delete(projectId);
      if (observation.value.kind !== "summaries" || !this.selectedProjects(observation).includes(projectId)) return;
      const value = observation.value;
      const failures = value.failures.filter(item => item.projectId !== projectId);
      this.update(observation, {
        kind: "summaries", phase: observation.dirty.size ? "pending"
          : failures.length ? "stale" : this.owners.catalogue.getFacts().phase,
        failure: failures[0]?.message ?? null,
        projects: replaceProject(value.projects, summary),
        pendingProjectIds: [...observation.dirty], failures,
      });
      return;
    }
    const read = await this.owners.threads.readProject(projectId);
    if (!this.active(observation)) return;
    const sidebar = this.owners.threads.peekProject(projectId) ?? read;
    observation.dirty.delete(projectId);
    if (!this.selectedProjects(observation).includes(projectId)) return;
    const value = observation.value;
    if (value.kind === "projectPlacement") {
      const failures = value.failures.filter(item => item.projectId !== projectId);
      this.update(observation, {
        kind: "projectPlacement", phase: observation.dirty.size ? "pending"
          : failures.length ? "stale" : this.owners.catalogue.getFacts().phase,
        failure: failures[0]?.message ?? null,
        projects: replaceProject(value.projects, { projectId, hasUnarchivedWork: hasUnarchivedSidebarWork(sidebar.entries) }),
        pendingProjectIds: [...observation.dirty], failures,
      });
    } else if (value.kind === "projectThreads") {
      const projects = value.projects.map(project => project.projectId === projectId
        ? { projectId, phase: "current" as const, failure: null,
          sidebar: this.sidebar(sidebar) } : project);
      const failed = projects.find(project => project.failure);
      this.update(observation, {
        kind: "projectThreads", phase: observation.dirty.size ? "pending" : failed ? "stale" : "current",
        failure: failed?.failure ?? null, projects,
      });
    } else if (value.kind === "archivedThreads" && observation.request.query.kind === "archivedThreads") {
      const limit = observation.request.query.limit;
      const projects = value.projects.map(project => project.projectId === projectId
        ? { projectId, phase: "current" as const, failure: null, ...archivedRows(sidebar, limit) } : project);
      const failed = projects.find(project => project.failure);
      this.update(observation, {
        kind: "archivedThreads", phase: observation.dirty.size ? "pending" : failed ? "stale" : "current",
        failure: failed?.failure ?? null, projects,
      });
    }
  }

  private failProject(observation: Observation<Client>, projectId: ProjectId, error: unknown) {
    const message = failure(error);
    this.owners.log({ source: "WS", subject: `observe ${observation.value.kind} project ${projectId}`, status: "failed", error });
    const value = observation.value;
    if (value.kind === "summaries") {
      this.update(observation, {
        kind: "summaries", phase: value.projects.length ? "stale" : "failed", failure: message,
        projects: value.projects, pendingProjectIds: [...observation.dirty],
        failures: [...value.failures.filter(item => item.projectId !== projectId), { projectId, message }],
      });
    } else if (value.kind === "projectPlacement") {
      this.update(observation, {
        kind: "projectPlacement", phase: value.projects.length ? "stale" : "failed", failure: message,
        projects: value.projects, pendingProjectIds: [...observation.dirty],
        failures: [...value.failures.filter(item => item.projectId !== projectId), { projectId, message }],
      });
    } else if (value.kind === "projectThreads") {
      this.update(observation, {
        kind: "projectThreads", phase: "stale", failure: message,
        projects: value.projects.map(project => project.projectId === projectId
          ? { ...project, phase: project.sidebar ? "stale" as const : "failed" as const, failure: message } : project),
      });
    } else if (value.kind === "archivedThreads") {
      this.update(observation, {
        kind: "archivedThreads", phase: "stale", failure: message,
        projects: value.projects.map(project => project.projectId === projectId
          ? { ...project, phase: project.rows.length ? "stale" as const : "failed" as const, failure: message } : project),
      });
    }
  }

  private identityChanged(threadId: WorkbenchThreadId) {
    for (const observation of this.observations.values()) {
      if (observation.request.query.kind === "threadIdentity"
        && (observation.request.query.threadId === ThreadReferenceSchema.parse(threadId)
          || observation.value.kind === "threadIdentity" && observation.value.identity?.threadId === threadId)) {
        this.readIdentity(observation);
      }
    }
  }

  /** Runtime for each family thread: kept for threads already read, one batched read for newly listed ones. */
  private async familyRuntime(observation: Observation<Client>, entries: readonly WorkbenchThreadSidebarEntry[]) {
    const previous = observation.value.kind === "thread" ? observation.value.runtime : {};
    const threads = entries.flatMap(entry => entry.entryKind === "draft" ? [] : [entry]);
    const unread = threads.filter(({ threadId }) => !previous[threadId]);
    const read = unread.length ? await this.readRuntime(unread) : new Map<string, ThreadRuntime>();
    // A thread the batch could not read keeps an empty runtime, so it is not reread on every publication.
    return Object.fromEntries(threads.map(({ threadId }) => [threadId,
      previous[threadId] ?? read.get(threadId) ?? { tokenUsage: null, autoCompactCause: null }]));
  }

  private async readRuntime(entries: readonly Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>[]): Promise<ReadonlyMap<string, ThreadRuntime>> {
    if (!this.owners.runtime) return new Map();
    try { return await this.owners.runtime.readMany(entries); }
    catch (error) {
      this.owners.log({ source: "WS", subject: "observe thread runtime", status: "failed", error });
      return new Map();
    }
  }

  /** A family thread's runtime changed: apply pushed values, or reread its token usage, for each observation listing it. */
  private runtimeChanged(threadId: string, change: Partial<ThreadRuntime> | null) {
    const runtime = this.owners.runtime;
    if (!runtime) return;
    const listing = [...this.observations.values()].filter(observation =>
      observation.value.kind === "thread" && threadId in observation.value.runtime);
    if (!listing.length) return;
    const apply = (patch: Partial<ThreadRuntime>) => {
      for (const observation of listing) {
        if (!this.active(observation) || observation.value.kind !== "thread") continue;
        const current = observation.value.runtime[threadId];
        if (!current) continue;
        this.update(observation, { ...observation.value, runtime: { ...observation.value.runtime, [threadId]: { ...current, ...patch } } });
      }
    };
    if (change) { apply(change); return; }
    void runtime.readTokenUsage(threadId).then(tokenUsage => apply({ tokenUsage }),
      error => this.owners.log({ source: "WS", subject: "observe thread token usage", status: "failed", error }));
  }

  private readThread(observation: Observation<Client>) {
    const query = observation.request.query;
    if (query.kind !== "thread") return;
    if (observation.work) { observation.dirty.add(query.projectId); return; }
    const work = (async () => {
      do {
        observation.dirty.delete(query.projectId);
        try {
          const identity = this.owners.identities.findThread(query.threadId)
            ?? await this.owners.identities.resolve({ threadId: query.threadId });
          if (!identity || identity.projectId !== this.canonicalProject(query.projectId)) throw new Error("Thread does not belong to this project.");
          const data = await this.owners.threads.readWorkspaceThread({
            projectId: query.projectId, subscriptionId: observation.request.subscriptionId,
            target: { kind: "provider", threadId: identity.threadId },
            ...(query.settledSince !== undefined ? { settledSince: query.settledSince } : {}),
            ...(query.focusThreadId ? { focusThreadId: query.focusThreadId } : {}),
          });
          if (!this.active(observation)) return;
          const runtime = await this.familyRuntime(observation, data.entries);
          if (!this.active(observation)) return;
          this.update(observation, { kind: "thread", phase: "current", failure: null, runtime,
            data: { ...data, entries: data.entries.map(observedThreadEntry) } });
        } catch (error) {
          if (!this.active(observation)) return;
          const message = failure(error);
          this.owners.log({ source: "WS", subject: "observe thread", status: "failed", error });
          const value = observation.value.kind === "thread" ? observation.value : null;
          this.update(observation, { kind: "thread", phase: value?.data ? "stale" : "failed", failure: message,
            data: value?.data ?? null, runtime: value?.runtime ?? {} });
        }
      } while (this.active(observation) && observation.dirty.has(query.projectId));
    })();
    observation.work = work;
    void work.then(() => {
      if (observation.work === work) observation.work = null;
      if (this.active(observation) && observation.dirty.has(query.projectId)) this.readThread(observation);
    }, error => {
      observation.work = null;
      if (this.active(observation)) this.owners.log({ source: "WS", subject: "observe thread scheduling", status: "failed", error });
    });
  }

  /** Live and stashed claims of the project's threads, as a comparable key; null before the project is loaded. */
  private claimsKey(projectId: ProjectId) {
    const sidebar = this.owners.threads.peekProject(projectId);
    if (!sidebar) return null;
    return sidebar.entries.flatMap(entry => entry.entryKind === "draft" || !entry.gitArc ? [] : [
      `${entry.threadId}:${entry.gitArc.phase}:${entry.gitArc.claimedPaths.join("\0")}:${(entry.gitArc.stashedPaths ?? []).join("\0")}`,
    ]).sort().join("\n");
  }

  /** One summary read at a time; a trigger during a read reruns once it finishes. */
  private readSummary(observation: Observation<Client>) {
    const query = observation.request.query;
    if (query.kind !== "workingTreeSummary") return;
    if (!this.owners.workingTree) {
      this.update(observation, { kind: "workingTreeSummary", phase: "unavailable", failure: "Working tree is unavailable.", summary: null });
      return;
    }
    if (observation.work) { observation.dirty.add(query.projectId); return; }
    const workingTree = this.owners.workingTree;
    const work = (async () => {
      do {
        observation.dirty.delete(query.projectId);
        try {
          const summary = await workingTree.summary(query.projectId);
          if (!this.active(observation)) return;
          this.update(observation, { kind: "workingTreeSummary", phase: "current", failure: null, summary });
        } catch (error) {
          if (!this.active(observation)) return;
          const message = failure(error);
          this.owners.log({ source: "WS", subject: `observe workingTreeSummary ${query.projectId}`, status: "failed", error });
          const summary = observation.value.kind === "workingTreeSummary" ? observation.value.summary : null;
          this.update(observation, { kind: "workingTreeSummary", phase: summary ? "stale" : "failed", failure: message, summary });
        }
      } while (this.active(observation) && observation.dirty.has(query.projectId));
    })();
    observation.work = work;
    void work.then(() => {
      if (observation.work === work) observation.work = null;
      if (this.active(observation) && observation.dirty.has(query.projectId)) this.readSummary(observation);
    }, error => {
      observation.work = null;
      if (this.active(observation)) this.owners.log({ source: "WS", subject: "observe workingTreeSummary scheduling", status: "failed", error });
    });
  }

  private readIdentity(observation: Observation<Client>) {
    const query = observation.request.query;
    if (query.kind !== "threadIdentity" || observation.identityRead) return;
    const work = (async () => {
      try {
        const read = this.owners.identities.findThread(query.threadId)
          ?? await this.owners.identities.resolve({ threadId: query.threadId });
        if (!this.active(observation)) return;
        const record = this.owners.identities.findThread(query.threadId)
          ?? (read ? this.owners.identities.findThread(read.threadId) ?? read : null);
        const harness = record?.bindings[0]?.harness;
        if (record && !harness) throw new Error("The admitted thread has no provider identity.");
        this.update(observation, {
          kind: "threadIdentity", phase: "current", failure: null,
          identity: record ? {
            threadId: record.threadId, projectId: record.projectId,
            provider: WorkbenchHarnessSchema.parse(harness),
          } : null,
        });
      } catch (error) {
        if (!this.active(observation)) return;
        const message = failure(error);
        this.owners.log({ source: "WS", subject: "observe threadOwner", status: "failed", error });
        this.update(observation, { kind: "threadIdentity", phase: "failed", failure: message, identity: null });
      }
    })();
    observation.identityRead = work;
    void work.then(() => {
      if (observation.identityRead === work) observation.identityRead = null;
    }, error => {
      observation.identityRead = null;
      if (this.active(observation)) this.owners.log({ source: "WS", subject: "observe threadOwner publication", status: "failed", error });
    });
  }

  private update(observation: Observation<Client>, payload: Payload) {
    if (!this.active(observation)) return;
    const previous = observation.value;
    const next = { ...payload, subscriptionId: observation.request.subscriptionId,
      generation: observation.request.generation, revision: previous.revision } as DaemonWorkspaceObservation;
    // The keyed diff doubles as the change test: no delta means nothing observable changed.
    const delta = diffObservationValue(previous, next, daemonObservationShape(next.kind));
    if (!delta) return;
    observation.value = { ...next, revision: previous.revision + 1 };
    if (observation.opening) return;
    try { this.owners.publish(observation.client, observation.value, { baseRevision: previous.revision, delta }); }
    catch (error) { this.owners.log({ source: "WS", subject: "observation delivery", status: "failed", error }); }
  }

  private active(observation: Observation<Client>) {
    return !this.closed && !observation.cancellation.signal.aborted
      && this.observations.get(this.key(observation.connectionId, observation.request.subscriptionId)) === observation;
  }

  private retire(observation: Observation<Client>) {
    observation.cancellation.abort();
    observation.stopTree?.();
    observation.stats?.release();
    observation.dirty.clear();
    this.observations.delete(this.key(observation.connectionId, observation.request.subscriptionId));
    this.demandChanged();
  }

  private key(connectionId: string, subscriptionId: string) {
    return `${connectionId}\0${subscriptionId}`;
  }
}
