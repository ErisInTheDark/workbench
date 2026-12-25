/*
 * Exports:
 * - WorkbenchThreadStateFeatureContext: database, provider lifecycle, project identity and Git retention ports.
 * - WorkbenchProviderLifecycleObservation: provider event plus its persisted lifecycle result.
 * - normalizeProviderSidebarEntry: normalize provider sidebar rows.
 * - normalizeSubagentProviderLifecycle: resolve subagent lifecycle defaults.
 * - default WorkbenchThreadStateFeature: own reconciliation, SQLite state, workbench-owned titles, launched-thread launch links and first-message names, thread-owned status commands, item-owned activity time, provider notifications, the profile each provider's turns apply, and the provider switch a compaction makes.
 */
import type { ThreadPayload, WorkbenchComposerProfileStorePayload, WorkbenchComposerProfileTargetSelection, WorkbenchHarness, WorkbenchProjectsPayload, WorkbenchSubagentRelationship, WorkbenchThreadCreationProfile } from "workbench-shared/types";
import { getWorkbenchLifecycleTurnId, normalizeWorkbenchTimestampMs, resolveWorkbenchThreadTitle, WorkbenchGitArcLifecycleStateSchema, type WorkbenchDurableQuestionnaire, type WorkbenchGitArcLifecycleState, type WorkbenchThreadLifecycle, type WorkbenchThreadSettlementHold } from "workbench-shared/workbench/thread/thread-state";
import { currentThreadTitleName } from "workbench-shared/workbench/thread/thread-title-history";
import type { ContextCompactionProviderSwitch, ThreadProfileSnapshot } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getWorkbenchAgentPathLabel } from "workbench-shared/workbench/agent-paths";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import { describeObservationRepairs } from "workbench-shared/workbench/workspace/workspace-observation-conformance";
import type { HarnessKind, JsonRpcRequest, JsonRpcResponse } from "../bridge-types";
import { normalizeThreadTitle } from "workbench-shared/workbench/thread/thread-title";
import type { GitArcLifecycleState as RepoGitArcLifecycleState, GitArcPlanState as RepoGitArcPlanState } from "../lib/workbench/git/WorkbenchGitCheckpointController";
import { gitProcesses } from "../lib/workbench/git/GitProcessHost";
import { gitArcStateEnabled } from "../lib/workbench/git/arc-state/git-arc-state-switch";

import {
    ProjectIdSchema, ThreadReferenceSchema, TurnReferenceSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
    type ProjectId, type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { getManagedSubagentName, WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import type WorkbenchAgentContextController from "../agent/WorkbenchAgentContextController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import type WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";
import WorkbenchThreadStateController, { type WorkbenchObservedLifecycleEvent, type WorkbenchObservedThreadEntry, type WorkbenchThreadGitArcSnapshot, type WorkbenchThreadReconciliationFailure } from "./WorkbenchThreadStateController";
import WorkbenchThreadStateStore, {
    type WorkbenchThreadStateStoreDatabase,
} from "./WorkbenchThreadStateStore";
import type WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import type { createWorktreeGitTransitions } from "../git/worktree-git-transitions";
import type { DaemonTranscriptRegistration } from "../daemon-runtime-objects";
import { isPathWithinRoot } from "../lib/project-paths";
import type { NativeTranscriptIdentityOwners } from "../transcript/thread-identity-transcript-mapping";
import type { AgentEndpointProjectResolverOptions } from "../lib/workbench/project/agent-endpoint-project";
import type WorkbenchDatabaseController from "../database/WorkbenchDatabaseController";

interface ProjectRecord { id: ProjectId; rootPath: string }
interface ProjectResolution { cwd: string; project: ProjectRecord }
interface SubagentRelationshipList { subagents: WorkbenchSubagentRelationship[] }

/** Published lifecycle state: proposals are root-placed with optional Git-derived summaries, never repository paths. */
type GitArcLifecycleState = Omit<RepoGitArcLifecycleState, "proposals" | "threadId"> & {
  proposals: WorkbenchGitArcLifecycleState["proposals"];
  threadId: WorkbenchThreadId;
};
type GitArcPlanState = Omit<RepoGitArcPlanState, "threadId"> & { threadId: WorkbenchThreadId };

/**
 * One arc's published state. An arc this reader cannot conform is undefined (unknown), never null (no arc): a thread
 * holding live claims must not read as free to settle.
 */
function projectGitArc(state: GitArcLifecycleState | undefined, log: ProcessLogPort | undefined) {
  if (!state) return null;
  const { reloadScopes: _reloadScopes, threadId, ...gitArc } = state as typeof state & { reloadScopes?: unknown };
  const read = conformToZodSchema(WorkbenchGitArcLifecycleStateSchema, gitArc);
  const lost = read.success ? read.discardedPaths : [...read.discardedPaths, []];
  if (read.repairedPaths.length || lost.length) {
    log?.({ source: "THREAD", subject: `${threadId} git arc`, status: read.success ? "repaired" : "invalid",
      detail: describeObservationRepairs([...lost, ...read.repairedPaths]) });
  }
  return read.success ? read.data : undefined;
}

export interface WorkbenchThreadStateFeatureContext {
  agentContext?: Pick<WorkbenchAgentContextController, "publish">;
  identities: NativeTranscriptIdentityOwners;
  /** Canonical transcript admissions of new thread items; the only source of thread activity time. */
  itemActivity?: Pick<DaemonTranscriptRegistration, "subscribeItemActivity">;
  readComposerProfiles?: () => Promise<WorkbenchComposerProfileStorePayload>;
  recordComposerProfileUsage?: (profileId: string, at: number) => Promise<void>;
  recordComposerModelUsage?: (harness: WorkbenchHarness, modelId: string, at: number) => Promise<void>;
  database: WorkbenchThreadStateStoreDatabase
    & Pick<WorkbenchDatabaseController, "recordTurnProfile" | "readLatestTurnProfile" | "claimThreadAgentName">;
  /** Keyed by project id: one root can belong to several projects, so a root path cannot name the project. */
  gitArcs: {
    /** False while live claims remain; otherwise parks dirt stashes and returns true. */
    settleThread(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<boolean>;
    evictSettledSavedWork?(projectId: ProjectId, threadIds: readonly WorkbenchThreadId[]): Promise<void>;
    findLifecycleState(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<GitArcLifecycleState | null>;
    findPlanState(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<GitArcPlanState | null>;
    listLifecycleStates(projectId: ProjectId): Promise<Array<GitArcLifecycleState>>;
    listPlanStates(projectId: ProjectId): Promise<Array<GitArcPlanState>>;
    pruneThreadHistories?(projectId: ProjectId, identities: ReadonlyArray<{
      durableProposalIds?: Array<{ proposalIds: string[]; rootId: string }>;
      threadId: WorkbenchThreadId;
    }>): Promise<{ deferredIdentities: Array<{ threadId: WorkbenchThreadId }> }>;
    pruneLandedProposals?(projectId: ProjectId, identities: ReadonlyArray<{
      durableProposalIds: Array<{ proposalIds: string[]; rootId: string }>;
      threadId: WorkbenchThreadId;
    }>): Promise<void>;
    readCommitTimes?(projectId: ProjectId, requests: ReadonlyArray<{ commitShas: string[]; rootId: string }>): Promise<ReadonlyMap<string, string>>;
  };
  getProjectCatalog: () => WorkbenchProjectsPayload;
  /** Thread-owned work that still keeps the thread from settling, if any. */
  settlementHold?(threadId: WorkbenchThreadId): Promise<WorkbenchThreadSettlementHold | null>;
  providers: Pick<WorkbenchProviderDispatcher, "get">;
  listSubagents(projectId: ProjectId): Promise<SubagentRelationshipList>;
  /** Moves a forwarded subagent's own children to its parent before it is taken back. */
  adoptChildren?(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<void>;
  /** Hidden compaction turns, whose provider facts never move thread lifecycle. */
  isCompactionTurn?(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId): boolean;
  /** A starting hidden compaction turn runs on the session being compacted, so it keeps the applied profile. */
  keepsAppliedProfile?(threadId: WorkbenchThreadId): boolean;
  /** Schedule interrupting the live turn and resuming it with current instructions; rejects only when not scheduled. */
  refreshThread?(harness: WorkbenchHarness, target: { threadId: WorkbenchThreadId; turnId: WorkbenchTurnId }): void;
  log?: ProcessLogPort;
  /** Deletes expired settled threads' vis sessions and snapshots. */
  pruneThreadVis?(threadIds: readonly WorkbenchThreadId[]): Promise<void>;
  resolveProjectById(projectId: string): Promise<ProjectRecord>;
  resolveProjectFromCwd(cwd: string, options?: AgentEndpointProjectResolverOptions): Promise<ProjectResolution>;
  transitions: Pick<ReturnType<typeof createWorktreeGitTransitions>, "run" | "ownership">;
  /** The process lock manager the Git transitions use, shared by thread-state queues. */
  locks?: Pick<WorkbenchThreadTransitionCoordinator, "exclusive" | "holds">;
}

function asRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function projectGitArcPlan(state: GitArcPlanState | RepoGitArcPlanState | undefined) {
  if (!state) return null;
  const { reloadScopes: _reloadScopes, threadId: _threadId, ...gitArcPlan } = state as typeof state & { reloadScopes?: unknown };
  return gitArcPlan;
}

function normalizeOptionalTimestamp(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? normalizeWorkbenchTimestampMs(value)
    : null;
}

type AdmittedThreadIdentities = {
  knownThread(reference: (typeof ThreadReferenceSchema)["_output"]): Pick<ReturnType<WorkbenchThreadIdentityController["knownThread"]>, "threadId">;
  knownTurn(reference: (typeof TurnReferenceSchema)["_output"]): Pick<ReturnType<WorkbenchThreadIdentityController["knownTurn"]>, "turnId">;
};

export function normalizeProviderSidebarEntry(harness: HarnessKind, value: unknown, identities: AdmittedThreadIdentities): WorkbenchObservedThreadEntry | null {
  const record = asRecord(value);
  if (typeof record?.id !== "string" || !record.id) return null;
  const threadId = identities.knownThread(ThreadReferenceSchema.parse(record.id)).threadId;
  const active = asRecord(record.status)?.type === "active" || record.status === "active"
    || typeof record.status === "string" && record.status.startsWith("active:");
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const activeTurn = [...turns].reverse().map(asRecord).find((turn) => turn?.status === "inProgress");
  const pendingTurn = activeTurn?.workbenchAdmission === "connecting" || activeTurn?.workbenchAdmission === "providerPending";
  const turnId = !pendingTurn && typeof record.currentTurnId === "string" && record.currentTurnId.trim()
    ? identities.knownTurn(TurnReferenceSchema.parse(record.currentTurnId)).turnId
    : !pendingTurn && typeof activeTurn?.id === "string" && activeTurn.id.trim()
      ? identities.knownTurn(TurnReferenceSchema.parse(activeTurn.id)).turnId : undefined;
  const updatedAt = normalizeOptionalTimestamp(record.updatedAt) ?? Date.now();
  let latestTurnStartedAt: number | null = null;
  for (const turn of turns) {
    const startedAt = normalizeOptionalTimestamp(asRecord(turn)?.startedAt);
    if (startedAt !== null && (latestTurnStartedAt === null || startedAt > latestTurnStartedAt)) latestTurnStartedAt = startedAt;
  }
  const orderAt = latestTurnStartedAt ?? normalizeOptionalTimestamp(record.recencyAt) ?? updatedAt;
  // Provider rows are display labels only; explicit titles are workbench-owned.
  return {
    activityAt: updatedAt, entryKind: "thread", provider: harness, threadId,
    lifecycle: active
      ? { agent: { agentStatus: "working", ...(turnId ? { turnId } : {}) }, kind: "working", reason: "acceptedIntent", settled: false }
      : { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false },
    orderAt,
    title: resolveWorkbenchThreadTitle({
      id: threadId,
      name: typeof record.name === "string" ? record.name : null,
      preview: typeof record.preview === "string" ? record.preview : null,
    }),
  };
}

export function normalizeSubagentProviderLifecycle(lifecycle: WorkbenchThreadLifecycle | null | undefined): WorkbenchThreadLifecycle {
  return !lifecycle || (lifecycle.kind === "completed" && lifecycle.reason === "providerInactive")
    ? { kind: "completed", reason: "providerInactive", settled: false }
    : lifecycle;
}

export interface WorkbenchProviderLifecycleObservation {
  event: WorkbenchObservedLifecycleEvent;
  lifecycle: WorkbenchThreadLifecycle | null;
  threadId: WorkbenchThreadId;
}

export default class WorkbenchThreadStateFeature {
  readonly controller: WorkbenchThreadStateController;
  private paginationQueue: Promise<unknown> = Promise.resolve();
  private readonly unsubscribeItemActivity: () => void;
  private readonly unsubscribeIdentities: () => void;

  private provider(harness: WorkbenchHarness) {
    const key = installedProviderKeys.find(key => key === harness);
    if (!key) throw new Error(`Provider ${harness} is not installed.`);
    return this.context.providers.get(key);
  }

  constructor(private readonly context: WorkbenchThreadStateFeatureContext) {
    this.controller = new WorkbenchThreadStateController({
      ...(context.locks ? { locks: context.locks } : {}),
      resolveProjectId: projectId => this.canonicalProjectId(projectId),
      readRemoteSubagents: async (projectId, parentThreadId) => (await context.listSubagents(projectId)).subagents
        .flatMap(record => record.parentThreadId === parentThreadId && record.location && record.location.settledAt === null
          ? [{ daemonId: record.location.daemonId, threadId: record.threadId, name: record.name }] : []),
      readComposerProfiles: context.readComposerProfiles,
      readLatestTurnProfile: (threadId, harness) => context.database.readLatestTurnProfile(threadId, harness),
      keepsAppliedProfile: threadId => context.keepsAppliedProfile?.(threadId) ?? false,
      recordComposerProfileUsage: context.recordComposerProfileUsage,
      recordComposerModelUsage: context.recordComposerModelUsage,
      log: context.log,
      publishAgentContext: async (threadId, text) => {
        const harness = context.identities.threads.provider(threadId);
        if (harness) await context.agentContext?.publish({ harness, threadId }, text);
      },
      threadProvider: threadId => context.identities.threads.provider(threadId),
      interruptQuestionnaire: (projectId, threadId, questionnaire) => this.interruptQuestionnaire(projectId, threadId, questionnaire),
      getProjectCatalog: context.getProjectCatalog,
      ...(context.gitArcs.pruneThreadHistories || context.pruneThreadVis ? {
        pruneExpiredGitState: async (projectId, identities) => await gitProcesses.background(async () => {
          // Vis snapshots share the settled-thread retention window and never defer.
          await context.pruneThreadVis?.(identities.map(({ threadId }) => threadId));
          if (!context.gitArcs.pruneThreadHistories) return [];
          // A vanished project's Git history went with its worktree.
          const project = await this.resolveReconcilableProject(projectId);
          if (!project) return [];
          const result = await context.gitArcs.pruneThreadHistories(project.id, identities);
          const deferred = new Set(result.deferredIdentities.map(({ threadId }) => threadId));
          return identities.filter(({ threadId }) => deferred.has(threadId));
        }),
      } : {}),
      // Only state-tree storage holds proposals and timelines per node; legacy storage never pays the durable-row reads.
      ...(context.gitArcs.pruneLandedProposals && gitArcStateEnabled() ? {
        pruneLandedGitProposals: async (projectId, identities) => await gitProcesses.background(async () => {
          const project = await this.resolveReconcilableProject(projectId);
          if (project) await context.gitArcs.pruneLandedProposals!(project.id, identities);
        }),
      } : {}),
      ...(context.gitArcs.readCommitTimes ? {
        readGitCommitTimes: async (projectId, requests) => {
          if (!this.projectCatalogued(projectId)) return new Map();
          return await context.gitArcs.readCommitTimes!(projectId, requests);
        },
      } : {}),
      // Reconciliation sweeps every project; its Git work yields to requests someone is waiting on.
      reconcileProject: (projectId, signal, acceptProviderSnapshot, acceptGitArcSnapshot) => gitProcesses.background(
        async () => await this.reconcileProject(projectId, signal, acceptProviderSnapshot, acceptGitArcSnapshot),
      ),
      renameThread: async (projectId, threadId, candidateTitle) => {
        const title = normalizeThreadTitle(candidateTitle);
        if (!title) throw new Error("A non-empty thread title is required.");
        await context.resolveProjectById(projectId);
        await this.setProviderThreadTitle(threadId, title);
        return title;
      },
      resolveGitArc: async (projectId, threadId) => {
        if (!this.projectCatalogued(projectId)) return null;
        return projectGitArc(await context.gitArcs.findLifecycleState(projectId, threadId) ?? undefined, context.log);
      },
      resolveGitArcPlan: async (projectId, threadId) => {
        if (!this.projectCatalogued(projectId)) return null;
        return projectGitArcPlan(await context.gitArcs.findPlanState(projectId, threadId) ?? undefined);
      },
      settleGitArc: async (projectId, threadId) => (
        !this.projectCatalogued(projectId) || await context.gitArcs.settleThread(projectId, threadId)
      ),
      ...(context.gitArcs.evictSettledSavedWork ? {
        evictSettledSavedGitWork: async (projectId: ProjectId, threadIds: WorkbenchThreadId[]) => {
          if (this.projectCatalogued(projectId)) await context.gitArcs.evictSettledSavedWork!(projectId, threadIds);
        },
      } : {}),
      ...(context.settlementHold ? { settlementHold: (threadId: WorkbenchThreadId) => context.settlementHold!(threadId) } : {}),
      ...(context.adoptChildren ? { adoptChildren: (projectId: ProjectId, threadId: WorkbenchThreadId) => context.adoptChildren!(projectId, threadId) } : {}),
      runGitArcOwnershipTransition: async (threadId, operation) => await context.transitions.ownership([threadId], operation),
      claimAgentName: (threadId, candidates, at, currentName) => context.database.claimThreadAgentName(threadId, candidates, at, currentName),
      threadStateStore: new WorkbenchThreadStateStore(context.database),
    });
    this.unsubscribeItemActivity = context.itemActivity?.subscribeItemActivity(async (activity) => {
      const threadId = WorkbenchThreadIdSchema.parse(activity.threadId);
      await this.controller.observeItemActivity(
        ProjectIdSchema.parse(activity.projectId), threadId, activity.activityAt,
        // An older transcript generation may still publish activity without live turns.
        (activity.liveTurnIds ?? []).map(turnId => WorkbenchTurnIdSchema.parse(turnId))
          .filter(turnId => !context.isCompactionTurn?.(threadId, turnId)),
      );
    }) ?? (() => undefined);
    this.unsubscribeIdentities = context.identities.threads.subscribe(threadId => {
      void this.controller.refreshThreadProvider(threadId).catch(error => context.log?.({
        source: "THREAD", subject: `${threadId} provider refresh`, status: "failed", error,
      }));
    });
  }

  async observeProviderNotification(harness: HarnessKind, facts: WorkbenchProviderObservation) {
    const { projectId, lifecycle: mapped, displayLabel, turnStarted } = facts;
    let observation: WorkbenchProviderLifecycleObservation | null = null;
    const eventTurnId = mapped && "turnId" in mapped.event ? mapped.event.turnId : undefined;
    if (mapped && eventTurnId && this.context.isCompactionTurn?.(mapped.threadId, eventTurnId)) return null;
    if (mapped) {
      const lifecycle = projectId
        ? await this.controller.observeLifecycleInProject(projectId, mapped.threadId, mapped.event)
        : await this.controller.observeLifecycle(mapped.threadId, mapped.event);
      observation = { ...mapped, lifecycle };
      if (mapped.event.kind !== "userInputDelivered") return observation;
    }
    if (displayLabel) {
      await this.controller.observeDisplayLabel(displayLabel.threadId, displayLabel.label, projectId);
      return observation;
    }
    if (turnStarted) await this.controller.observeTurnStarted(turnStarted.threadId, turnStarted.startedAt, projectId);
    return observation;
  }

  /** The provider a thread runs on now, which receives its native commands. */
  private threadProvider(threadId: WorkbenchThreadId) {
    const harness = this.context.identities.threads.provider(threadId);
    if (!harness) throw new Error("The thread has no provider session.");
    return this.provider(harness);
  }

  private async setProviderThreadTitle(threadId: WorkbenchThreadId, title: string) {
    await this.threadProvider(threadId).threads.rename(threadId, title);
  }

  private async findPendingQuestionnaire(threadId: string) {
    const identity = await this.context.identities.threads.resolve({ threadId: ThreadReferenceSchema.parse(threadId) });
    if (!identity) return null;
    const entry = await this.controller.getThreadEntry(identity.projectId, identity.threadId);
    return entry?.entryKind === "thread" && entry.pendingQuestionnaire
      ? { projectId: identity.projectId, entry, questionnaire: entry.pendingQuestionnaire } : null;
  }

  private async interruptQuestionnaire(projectId: ProjectId, threadId: string, questionnaire: WorkbenchDurableQuestionnaire) {
    // A pending question only exists beside needs-attention, so work accepted meanwhile clears it and fails this check.
    const isCurrent = async () => {
      const current = await this.findPendingQuestionnaire(threadId);
      if (!current || current.projectId !== projectId) return false;
      return current.questionnaire.requestKey === questionnaire.requestKey
        && current.questionnaire.itemId === questionnaire.itemId;
    };
    if (!await isCurrent()) return false;
    try {
      const provider = this.threadProvider(WorkbenchThreadIdSchema.parse(threadId));
      const turn = await provider.threads.latestTurn(threadId);
      if (!await isCurrent()) return false;
      if (!provider.interactions) throw new Error("Questionnaire interruption is unavailable.");
      return await provider.interactions.interruptRetaining(
        { threadId, turnId: turn?.status === "inProgress" ? turn.id : null, requestKey: questionnaire.requestKey },
        isCurrent,
      );
    } catch (error) {
      this.context.log?.({
        source: "THREAD", subject: `${threadId} questionnaire interruption`, status: "failed", detail: "question kept", error,
      });
      throw error;
    }
  }

  async handleManagedThreadRequest(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    return this.handleNativeManagedThreadRequest(request);
  }

  private async handleNativeManagedThreadRequest(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = request.id ?? null;
    try {
      const params = asRecord(request.params) ?? {};
      if (request.method === "workbench/thread/status") {
        const status = params.status;
        if (status !== "completed" && status !== "blocked") throw new Error("Thread status must be completed or blocked.");
        const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
        const callerThreadId = typeof params.callerThreadId === "string" ? params.callerThreadId.trim() : "";
        if (!cwd || !callerThreadId) throw new Error("A managed Workbench thread identity and cwd are required.");
        const resolved = await this.context.resolveProjectFromCwd(cwd, { endpointName: "Workbench thread status", ownerThreadId: callerThreadId });
        const identity = await this.context.identities.threads.resolve({
          threadId: ThreadReferenceSchema.parse(callerThreadId), projectId: resolved.project.id,
        });
        if (!identity) throw new Error("The managed thread does not belong to this cwd project.");
        const latest = await this.threadProvider(identity.threadId).threads.latestTurn(identity.threadId);
        const liveTurnId = latest?.status === "inProgress" ? WorkbenchTurnIdSchema.parse(latest.id) : undefined;
        const entry = await this.controller.setAgentStatus(identity.projectId, identity.threadId, status, liveTurnId);
        return { id, result: {
          agentStatus: "agent" in entry.lifecycle ? entry.lifecycle.agent?.agentStatus : status,
          deferred: entry.lifecycle.kind === "working"
            || (entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"),
          revision: await this.controller.getRevision(identity.projectId),
          threadId: identity.threadId, turnId: getWorkbenchLifecycleTurnId(entry.lifecycle), userStatus: entry.lifecycle.kind,
        } };
      }
      const resolved = await this.resolveManagedThread(params);
      const turnId = request.method === "workbench/thread/resume" ? await this.resolveManagedTurn(resolved) : null;
      const providerEntry = normalizeProviderSidebarEntry(resolved.harness, resolved.thread, this.context.identities.threads);
      if (!providerEntry || providerEntry.entryKind === "draft") throw new Error("The managed provider thread could not be normalized.");
      await this.controller.ensureProviderEntry(resolved.projectId, providerEntry);
      if (request.method === "workbench/thread/title") {
        // The explicit title is workbench state; provider rows only supply a display label.
        const canonical = await this.controller.getCanonicalThreadEntry(resolved.projectId, resolved.thread.id);
        const currentTitle = canonical && canonical.entryKind !== "draft"
          ? currentThreadTitleName(canonical.titleHistory ?? []) ?? ""
          : "";
        if (params.action === "get") {
          return {
            id,
            result: {
              threadId: resolved.thread.id,
              title: currentTitle,
            },
          };
        }
        if (params.action !== "set") throw new Error("A thread title action is required.");
        const title = normalizeThreadTitle(typeof params.title === "string" ? params.title : null);
        if (!title) throw new Error("--title requires non-empty text.");
        if (params.currentTitle !== undefined && typeof params.currentTitle !== "string") {
          throw new Error("currentTitle must be exact non-empty text when supplied.");
        }
        if (title === currentTitle) {
          return { id, result: { changed: false, threadId: resolved.thread.id, title } };
        }
        const expectedCurrentTitle = typeof params.currentTitle === "string" ? params.currentTitle : null;
        if (expectedCurrentTitle !== (currentTitle || null)) {
          throw new Error(currentTitle
            ? `Thread title mismatch. Current title: ${JSON.stringify(currentTitle)}, maybe set by user. Retry with corrected current title if change required.`
            : "Thread title mismatch. No current title is set. Retry without currentTitle.");
        }
        const threadId = WorkbenchThreadIdSchema.parse(resolved.thread.id);
        await this.setProviderThreadTitle(threadId, title);
        await this.controller.setTitle(resolved.projectId, threadId, title);
        return { id, result: { changed: true, threadId: resolved.thread.id, title } };
      }
      if (request.method === "workbench/thread/resume") {
        if (!turnId) throw new Error("The managed thread has no current turn to resume.");
        if (!this.context.refreshThread) throw new Error("Managed refresh is not available until the core reload completes.");
        this.context.refreshThread(resolved.harness, { threadId: WorkbenchThreadIdSchema.parse(resolved.thread.id), turnId });
        return { id, result: { accepted: true, threadId: resolved.thread.id, turnId } };
      }
      throw new Error("Unsupported managed thread command.");
    } catch (error) {
      return { id, error: { code: -32000, message: error instanceof Error ? error.message : "Managed thread command failed." } };
    }
  }

  async dispose() {
    this.unsubscribeItemActivity();
    this.unsubscribeIdentities();
    await this.controller.dispose();
  }

  private async providerProfileTarget(harness: WorkbenchHarness, thread: ThreadPayload) {
    if (!thread.id || !thread.cwd) throw new Error("Profile preparation requires a provider thread and cwd.");
    const canonical = this.context.identities.threads.knownThread(ThreadReferenceSchema.parse(thread.id));
    // A merged thread's provider may still report the folder it moved from; its turns run where the merge moved it.
    const cwd = this.context.identities.threads.relocateLocation(thread.cwd);
    if (!isPathWithinRoot(cwd, canonical.projectRoot)) {
      throw new Error("Provider thread cwd is outside its recorded project location.");
    }
    await this.context.resolveProjectById(canonical.projectId);
    const entry = normalizeProviderSidebarEntry(harness, thread, this.context.identities.threads);
    if (!entry || entry.entryKind === "draft") throw new Error("The managed thread could not be normalized.");
    await this.controller.ensureProviderEntry(canonical.projectId, entry);
    return {
      cwd, projectId: canonical.projectId,
      slot: { kind: "thread" as const, projectId: canonical.projectId, threadId: canonical.threadId },
    };
  }

  /**
   * List a launched thread under its launch, which the app's draft stands in for until accepted, named by the message
   * that launched it until the provider reports its own preview; a renamed draft's title names it as a user rename would.
   */
  async admitLaunchedThread(projectId: ProjectId, thread: ThreadPayload,
    launch: { launchId: string; firstMessagePreview?: string; title?: string }) {
    const entry = normalizeProviderSidebarEntry(thread.harness, { ...thread, preview: thread.preview || launch.firstMessagePreview },
      this.context.identities.threads);
    if (!entry || entry.entryKind !== "thread") throw new Error("The launched provider thread could not be normalized.");
    await this.controller.ensureProviderEntry(projectId, { ...entry, launchId: launch.launchId });
    const title = normalizeThreadTitle(launch.title);
    if (!title) return;
    await this.setProviderThreadTitle(entry.threadId, title);
    await this.controller.setTitle(projectId, entry.threadId, title);
  }

  async readProviderProfile(harness: WorkbenchHarness, thread: ThreadPayload) {
    return await this.readProfile(await this.providerProfileTarget(harness, thread), harness);
  }

  recordAppliedTurnProfile(threadId: string, turnId: string, selection: WorkbenchComposerProfileTargetSelection) {
    return this.context.database.recordTurnProfile(threadId, turnId, selection);
  }

  /**
   * The provider a compaction's fresh session runs on: the selection's. When that is not `running`, also the profile the thread last
   * applied there and the one it moves to, frozen with display labels so later profile or model edits never rewrite the item.
   */
  async readProviderSwitch(
    threadId: string,
    running: WorkbenchHarness,
    modelLabel: (harness: WorkbenchHarness, model: string) => Promise<string | null>,
  ): Promise<{ target: WorkbenchHarness; providerSwitch: ContextCompactionProviderSwitch | null }> {
    const canonical = this.context.identities.threads.knownThread(ThreadReferenceSchema.parse(threadId));
    const slot = { kind: "thread" as const, projectId: canonical.projectId, threadId: canonical.threadId };
    const to = await this.controller.readComposerProfileSnapshot(slot);
    const target = to?.settings.harness ?? running;
    const from = to && target !== running ? await this.controller.readComposerProfileSnapshot(slot, running) : null;
    if (!to || !from) return { target, providerSwitch: null };
    const names = new Map(((await this.context.readComposerProfiles?.())?.profiles ?? []).map(profile => [profile.id, profile.name.trim()]));
    const snapshot = async ({ settings, ...selection }: WorkbenchComposerProfileTargetSelection): Promise<ThreadProfileSnapshot> => ({
      harness: settings.harness,
      name: selection.kind === "profile" ? names.get(selection.profileId) ?? "" : "",
      agentPath: settings.agentPath, agentLabel: getWorkbenchAgentPathLabel(settings.agentPath),
      model: settings.model, modelLabel: await modelLabel(settings.harness, settings.model),
      reasoningEffort: settings.reasoningEffort, serviceTier: settings.serviceTier === "fast" ? "fast" : null,
    });
    return { target, providerSwitch: { from: await snapshot(from), to: await snapshot(to) } };
  }

  /**
   * A known thread's applied profile from its canonical identity alone, for a fresh native session at `cwd`; reads no provider
   * thread, so a provider can call it while creating that session.
   */
  async readKnownThreadProfile(threadId: string, cwd: string) {
    const canonical = this.context.identities.threads.knownThread(ThreadReferenceSchema.parse(threadId));
    return await this.readProfile({
      cwd, projectId: canonical.projectId,
      slot: { kind: "thread" as const, projectId: canonical.projectId, threadId: canonical.threadId },
    });
  }

  private async readProfile(target: Awaited<ReturnType<WorkbenchThreadStateFeature["providerProfileTarget"]>>, harness?: WorkbenchHarness) {
    const selection = await this.controller.readComposerProfileSnapshot(target.slot, harness);
    if (!selection) throw new Error("The thread has no available daemon composer profile.");
    const entry = await this.controller.getThreadEntry(target.projectId, target.slot.threadId);
    return { selection, subagentName: getManagedSubagentName(entry), cwd: target.cwd, projectId: target.projectId };
  }

  async captureCreationProfile(harness: WorkbenchHarness | undefined, cwd: string, source: WorkbenchThreadCreationProfile) {
    const resolved = await this.context.resolveProjectFromCwd(cwd, { endpointName: "Thread profile creation" });
    return await this.captureCreationProfileForProject(harness, resolved.project, source);
  }

  async captureCreationProfileForProject(
    harness: WorkbenchHarness | undefined,
    project: ProjectRecord,
    source: WorkbenchThreadCreationProfile,
  ) {
    if (source.kind === "target") source = { ...source, slot: { ...source.slot, projectId: this.canonicalProjectId(source.slot.projectId) } };
    if (source.kind === "target" && source.slot.projectId !== project.id) {
      throw new Error("The creation profile target belongs to another project.");
    }
    const selection = source.kind === "snapshot" ? source.selection
      : (await this.controller.prepareComposerProfileTarget(source.slot)).selection;
    if (harness !== undefined && selection.settings.harness !== harness) throw new Error("The creation profile harness does not match the thread.");
    return { selection, cwd: project.rootPath, projectId: project.id };
  }

  private canonicalProjectId(projectId: ProjectId) {
    const catalog = this.context.getProjectCatalog();
    const id = catalog.aliases?.find(alias => alias.alias === projectId)?.projectId ?? projectId;
    if (!catalog.data.some(project => project.id === id) && !catalog.aliases?.some(alias => alias.projectId === id)) {
      throw new Error("Project ownership has not been admitted.");
    }
    return id;
  }

  /** Projects gone from the catalogue have no worktree left to read arcs from. */
  private projectCatalogued(projectId: ProjectId) {
    return this.context.getProjectCatalog().data.some(project => project.id === projectId);
  }

  /**
   * The project's worktree, or null for a project gone from the catalogue whose roots no longer resolve: its threads stay
   * as stored, with no providers or Git left to reconcile them against. Any other resolution failure still throws.
   */
  private async resolveReconcilableProject(projectId: ProjectId) {
    try {
      return await this.context.resolveProjectById(projectId);
    } catch (error) {
      if (this.projectCatalogued(projectId)) throw error;
      return null;
    }
  }

  async installCreatedProfile(harness: WorkbenchHarness, thread: ThreadPayload, selection: WorkbenchComposerProfileTargetSelection) {
    const target = await this.providerProfileTarget(harness, thread);
    if (!await this.controller.setComposerProfileTarget(target.slot, selection)) {
      throw new Error("The created thread's exact profile could not be installed.");
    }
  }

  async withProviderProfileAdmission<Result>(
    harness: WorkbenchHarness,
    thread: ThreadPayload,
    admit: (profile: { selection: WorkbenchComposerProfileTargetSelection; subagentName: string | null; cwd: string; projectId: ProjectId }) => Promise<{ accepted: boolean; result: Result }>,
    signal: AbortSignal,
    refresh = true,
  ) {
    const target = await this.providerProfileTarget(harness, thread);
    signal.throwIfAborted();
    return this.controller.withComposerProfileAdmission(target.slot, harness, (profile) => admit({
      ...profile, cwd: target.cwd, projectId: target.projectId,
    }), signal, refresh);
  }

  async getProviderMcpState(thread: ThreadPayload) {
    const target = await this.providerProfileTarget(thread.harness, thread);
    return {
      generation: await this.controller.getMcpGeneration(target.projectId, target.slot.threadId),
      projectId: target.projectId,
    };
  }

  async setProviderMcpGeneration(projectId: ProjectId, threadId: WorkbenchThreadId, generation: string) {
    await this.controller.setMcpGeneration(projectId, threadId, generation);
  }

  async installSubagentRelationship(relationship: WorkbenchSubagentRelationship) {
    const project = await this.context.resolveProjectById(relationship.projectId);
    const harness = this.context.identities.threads.provider(relationship.threadId);
    if (!harness) throw new Error("The committed subagent thread has no provider session.");
    const thread = await this.provider(harness).threads.read(relationship.threadId, { background: true });
    if (!thread || thread.id !== relationship.threadId) throw new Error("The committed subagent thread could not be read for lifecycle projection.");
    const providerEntry = normalizeProviderSidebarEntry(harness, thread, this.context.identities.threads);
    if (!providerEntry || providerEntry.entryKind === "draft") throw new Error("The committed subagent thread could not be normalized for lifecycle projection.");
    const projected = this.projectProviderEntries(
      relationship.projectId,
      harness,
      [providerEntry],
      { subagents: [relationship] },
    ).find((entry) => entry.entryKind === "subagent" && entry.threadId === relationship.threadId);
    if (!projected || projected.entryKind !== "subagent") throw new Error("The committed subagent relationship could not be projected into thread state.");
    await this.context.transitions.run(project.rootPath, async () => {
      await this.controller.ensureProviderEntry(relationship.projectId, projected);
    });
  }

  private async reconcileProject(
    projectId: ProjectId,
    signal: AbortSignal,
    acceptProviderSnapshot: (harness: WorkbenchHarness, entries: WorkbenchObservedThreadEntry[], options: { complete: boolean }) => Promise<void>,
    acceptGitArcSnapshot: (snapshot: WorkbenchThreadGitArcSnapshot) => Promise<void>,
  ) {
    const project = await this.resolveReconcilableProject(projectId);
    if (!project) return [];
    const readGitArcSnapshot = async (): Promise<WorkbenchThreadGitArcSnapshot> => {
      if (!this.projectCatalogued(projectId)) return { arcs: [], plans: [] };
      const [gitArcs, gitArcPlans] = await Promise.all([
        this.context.gitArcs.listLifecycleStates(project.id),
        this.context.gitArcs.listPlanStates(project.id),
      ]);
      const arcs: WorkbenchThreadGitArcSnapshot["arcs"] = [];
      const unreadableArcThreadIds: WorkbenchThreadId[] = [];
      for (const state of gitArcs) {
        const projected = projectGitArc(state, this.context.log);
        if (projected) arcs.push({ state: projected, threadId: state.threadId });
        else unreadableArcThreadIds.push(state.threadId);
      }
      return {
        arcs,
        plans: gitArcPlans.map((state) => ({
          state: projectGitArcPlan(state)!,
          threadId: state.threadId,
        })),
        ...(unreadableArcThreadIds.length ? { unreadableArcThreadIds } : {}),
      };
    };
    await this.context.transitions.run(project.rootPath, async () => {
      await acceptGitArcSnapshot(await readGitArcSnapshot());
    });
    const results = await Promise.all(installedProviderKeys.map(async (harness): Promise<
      | { entries: WorkbenchObservedThreadEntry[]; complete: boolean; harness: WorkbenchHarness }
      | { failure: WorkbenchThreadReconciliationFailure }
    > => {
      try {
        const listing = await this.listProviderEntries(harness, project.rootPath, signal, async (entries) => {
          const relationships = await this.context.listSubagents(projectId);
          await acceptProviderSnapshot(harness, this.projectProviderEntries(projectId, harness, entries, relationships), { complete: false });
        });
        return { ...listing, harness };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? new Error("Thread-state reconciliation cancelled.");
        return { failure: { harness, message: error instanceof Error ? error.message : String(error) } };
      }
    }));
    const completed = results.filter((result): result is Extract<typeof result, { entries: WorkbenchObservedThreadEntry[] }> => "entries" in result);
    await this.context.transitions.run(project.rootPath, async () => {
      const relationships = await this.context.listSubagents(projectId);
      for (const { entries, complete, harness } of completed) {
        await acceptProviderSnapshot(harness, this.projectProviderEntries(projectId, harness, entries, relationships), { complete });
      }
      await acceptGitArcSnapshot(await readGitArcSnapshot());
    });
    return results.flatMap((result) => "failure" in result ? [result.failure] : []);
  }

  private async listProviderEntries(
    harness: WorkbenchHarness,
    rootPath: string,
    signal: AbortSignal,
    acceptFirstPage: (entries: WorkbenchObservedThreadEntry[]) => Promise<void>,
  ) {
    const entries: WorkbenchObservedThreadEntry[] = [];
    let cursor: string | null = null;
    let page = 0;
    let partial = false;
    do {
      if (signal.aborted) throw signal.reason ?? new Error("Thread-state reconciliation cancelled.");
      const read = () => this.provider(harness).threads.list({ cwd: rootPath, cursor, limit: 50, archived: false, background: true });
      const result = page === 0 ? await read() : await this.enqueuePagination(read);
      for (const candidate of result.data) {
        const entry = normalizeProviderSidebarEntry(harness, candidate, this.context.identities.threads);
        if (entry) entries.push(entry);
      }
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
      partial ||= result?.partial === true;
      if (page === 0 && cursor) await acceptFirstPage(entries);
      page += 1;
    } while (cursor);
    return { entries, complete: !partial };
  }

  private async enqueuePagination<TValue>(operation: () => Promise<TValue>) {
    const next = this.paginationQueue.catch(() => undefined).then(operation);
    this.paginationQueue = next.catch(() => undefined);
    return await next;
  }

  private projectProviderEntries(
    projectId: ProjectId,
    harness: WorkbenchHarness,
    providerEntries: WorkbenchObservedThreadEntry[],
    relationships: SubagentRelationshipList,
  ) {
    // A child in another folder or daemon is projected by its own folder's daemon, never into its parent's project.
    const harnessRelationships = relationships.subagents.filter((relationship) => !relationship.location
      && this.context.identities.threads.provider(relationship.threadId) === harness);
    const relationshipKeys = new Set(harnessRelationships.map((relationship) => relationship.threadId));
    // Provider lists may ignore cwd filters. Admission, not the requested filter,
    // establishes which project may receive each row.
    const scopedEntries = providerEntries.filter(entry => entry.entryKind === "draft"
      ? entry.draft.projectId === projectId
      : this.context.identities.threads.knownThread(entry.threadId).projectId === projectId);
    const topLevelEntries = scopedEntries
      .filter((entry) => entry.entryKind !== "thread" || !relationshipKeys.has(entry.threadId));
    const providerById = new Map(scopedEntries.filter((entry): entry is Extract<WorkbenchObservedThreadEntry, { entryKind: "thread" }> => entry.entryKind === "thread").map((entry) => [entry.threadId, entry]));
    return [...topLevelEntries, ...harnessRelationships.map((relationship): WorkbenchObservedThreadEntry => {
      const provider = providerById.get(relationship.threadId);
      const lifecycle = normalizeSubagentProviderLifecycle(provider?.lifecycle);
      return {
        activityAt: provider?.activityAt ?? relationship.updatedAt, createdAt: relationship.createdAt, cwd: relationship.cwd,
        directSubagentIndex: relationship.directSubagentIndex, entryKind: "subagent", provider: harness, threadId: relationship.threadId,
        lifecycle, name: relationship.name,
        parentThreadId: relationship.parentThreadId, forwarded: false, profileId: relationship.profileId, profileName: relationship.profileName,
        ...(relationship.parent ? { parentDaemonId: relationship.parent.daemonId, parentHostname: relationship.parent.hostname } : {}),
        projectId, title: relationship.title, workbenchTitle: relationship.title, updatedAt: relationship.updatedAt,
      };
    })];
  }

  private async resolveManagedTurn(resolved: { cwd: string; harness: WorkbenchHarness; projectId: ProjectId; thread: ThreadPayload }) {
    const turn = await this.provider(resolved.harness).threads.latestTurn(resolved.thread.id);
    if (turn) return this.context.identities.threads.knownTurn(TurnReferenceSchema.parse(turn.id)).turnId;
    return null;
  }

  private async resolveManagedThread(params: Record<string, unknown>) {
    const callerThreadId = typeof params.callerThreadId === "string" ? params.callerThreadId.trim() : "";
    const cwd = typeof params.cwd === "string" ? params.cwd.trim() : "";
    if (!callerThreadId || !cwd) throw new Error("A managed Workbench thread identity and cwd are required.");
    const requestedProject = await this.context.resolveProjectFromCwd(cwd, { endpointName: "Workbench managed thread", ownerThreadId: callerThreadId });
    const identity = await this.context.identities.threads.resolve({ threadId: ThreadReferenceSchema.parse(callerThreadId), projectId: requestedProject.project.id });
    if (!identity?.bindings.length) throw new Error("The managed thread has no admitted native execution.");
    const harness = WorkbenchHarnessSchema.parse(identity.bindings[0].harness);
    const threadId = identity.threadId;
    const thread = await this.provider(harness).threads.read(threadId);
    if (thread.isDraft !== false || thread.id !== threadId) throw new Error("The managed thread metadata returned a different identity.");
    const actualProject = await this.context.resolveProjectFromCwd(this.context.identities.threads.relocateLocation(thread.cwd), {
      endpointName: "Workbench managed thread", ownerThreadId: threadId,
    });
    if (actualProject.project.id === requestedProject.project.id) return { cwd, harness, projectId: requestedProject.project.id, thread };
    throw new Error("The managed thread does not belong to this cwd project.");
  }
}
