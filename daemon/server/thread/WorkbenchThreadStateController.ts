/*
 * Exports:
 * - WorkbenchObservedThreadEntry: sidebar input whose optional title is workbench-owned, never provider-supplied.
 * - WorkbenchThreadStateControllerOptions: catalogue, persistence and lifecycle ports.
 * - WorkbenchThreadReconciliationFailure: bounded provider reconciliation failure.
 * - WorkbenchThreadGitArcSnapshot: project Git arc projection.
 * - WorkbenchThreadClaimContext: thread-owned claim context.
 * - WorkbenchUnsettledThread: an unsettled thread's id, title and parent, for listings beyond claim holders.
 * - WorkbenchObservedLifecycleEvent: identity-owned provider lifecycle input.
 * - default WorkbenchThreadStateController: coordinate admission, provider observation, cross-project operations, publication (with live
 *   long-wait and MCP-event listening projections), owned project stores, project-merge absorption, and on-demand accepted-commit refs and details.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import type { ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import { createHash } from "node:crypto";
import { z } from "workbench-shared/schema";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";

/** Thread-state queue keys live beside Git transition keys in the shared lock manager. */
function threadStateLockKey(key: string) {
  return `thread-state\0${key}`;
}

import type { WorkbenchComposerProfileSlot, WorkbenchComposerProfileStorePayload, WorkbenchComposerProfileTargetSelection, WorkbenchProjectsPayload, WorkbenchUserInputResponse } from "workbench-shared/types";
import { areDeeplyEqual, firstDeepDifference } from "workbench-shared/workbench/deep-equality";
import { resolveLinkedProfileSelection } from "workbench-shared/workbench/thread/thread-profile";
import { DraftIdSchema, WorkbenchThreadIdSchema, type DaemonId, type DraftId, type ProjectId, type WorkbenchThreadId, type WorkbenchTurnId } from "workbench-shared/workbench/identity";
import {
  WorkbenchPresentationAttachmentChunkRequestSchema,
  WorkbenchPresentationAttachmentChunkSchema,
  WorkbenchPresentationExportRequestSchema,
  WorkbenchPresentationExportPageSchema,
  WorkbenchPresentationManifestPageSchema,
  WorkbenchPresentationManifestRequestSchema,
  type WorkbenchPresentationManifestPage,
} from "workbench-shared/workbench/thread/thread-presentation-export";
import { WORKBENCH_THREAD_WORKING_STATUS_MESSAGE } from "workbench-shared/workbench/thread/thread-recovery-message";
import { currentThreadTitleName, recordThreadTitle } from "workbench-shared/workbench/thread/thread-title-history";
import {
  getThreadDisplayDraftKey,
  getThreadDisplayThreadKey,
} from "workbench-shared/workbench/thread/thread-display-layout";
import {
  normalizeWorkbenchThreadDisplayOrder,
  reconcileWorkbenchThreadDisplayOrder,
  resolveWorkbenchThreadDisplayOrder,
  sortThreadSidebarEntries,
  type WorkbenchThreadDisplayOrder,
} from "workbench-shared/workbench/thread/thread-display-order";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import { readComposerProfileSelection } from "workbench-shared/workbench/thread/composer-profile-selection";
import {
  createWorkbenchProjectThreadSummary,
  WorkbenchComposerProfileSelectionSchema,
  WorkbenchThreadSidebarEntrySchema,
  WorkbenchThreadStateRequestSchema,
  gitArcHoldsSavedWork,
  gitArcPreventsThreadSettlement,
  getWorkbenchLifecycleTurnId,
  getThreadSidebarGroup,
  isWorkbenchThreadStatusProviderOwned,
  isWorkbenchSidebarThreadCompletionAvailable,
  reduceWorkbenchThreadLifecycle,
  withWorkbenchThreadLifecycle,
  resolveWorkbenchThreadTitle,
  workbenchThreadGitCommitKey,
  getWorkbenchThreadGitCommitHistory,
  projectWorkbenchThreadClaimIntersections,
  type WorkbenchAutoResumeArm,
  type WorkbenchLifecycleEvent,
  type WorkbenchComposerProfileSelectionState,
  type WorkbenchDurableQuestionnaire,
  type WorkbenchQuestionnaireHistoryEntryState,
  type WorkbenchThreadLifecycle,
  type WorkbenchThreadDraft,
  type WorkbenchThreadSettlementHold,
  type WorkbenchGitArcLifecycleState,
  type WorkbenchGitArcPlanState,
  type WorkbenchThreadGitCommit,
  type WorkbenchThreadGitCommitRef,
  type WorkbenchHarnessId,
  type WorkbenchThreadSidebarEntry,
  type WorkbenchThreadSidebarSnapshot,
  type WorkbenchThreadStateRequest,
  type WorkbenchThreadObservationSnapshot,
  type WorkbenchThreadTarget,
  type WorkbenchThreadWaitingFor,
  getManagedSubagentName,
  getWorkbenchLifecycleRole,
  isWorkbenchFamilyRoot,
  isWorkbenchUserThreadActionable,
} from "workbench-shared/workbench/thread/thread-state";
import WorkbenchThreadArchiveController, { SETTLED_ARCHIVE_AGE_MS } from "./WorkbenchThreadArchiveController";
import WorkbenchProjectThreadState from "./WorkbenchProjectThreadState";
import {
  conformStoredWorkbenchThreadDraft,
  projectWorkbenchThreadDraft,
  workbenchComposerProfileFromDraft,
} from "./WorkbenchThreadDraftStore";
import type { WorkbenchThreadStatePersistence } from "./WorkbenchThreadStateStore";
import type { WorkbenchThreadAgentNameClaim } from "../database/thread-state/WorkbenchThreadAgentNameStore";
import {
  conformStoredWorkbenchThreadStateRecord,
  parseWorkbenchThreadStateEntry,
  projectWorkbenchThreadStateEntry,
  safeParseWorkbenchThreadStateEntry,
  type WorkbenchThreadStateEntry,
  type WorkbenchThreadStateRecord,
} from "./workbench-thread-state-record";

const BULK_REWRITE_THREADS = 50;

/**
 * Providers never report questionnaires, so a reconciled entry keeps the existing field exactly as loaded: an absent value
 * and a stored null must stay as they were, or every reconcile rewrites every thread.
 */
function preservedQuestionnaireFields(existing: Exclude<WorkbenchThreadStateEntry, { entryKind: "draft" }>) {
  return existing.pendingQuestionnaire !== undefined ? { pendingQuestionnaire: existing.pendingQuestionnaire } : {};
}

/**
 * A subagent entry as a top-level thread: parent-relationship fields go, leaving which parent it came from; its turn,
 * Git work, questions and agent name stay.
 */
function topLevelFromSubagent(entry: Extract<WorkbenchThreadStateEntry, { entryKind: "subagent" }>) {
  const {
    createdAt: _createdAt, cwd: _cwd, directSubagentIndex: _index, parentThreadId,
    parentDaemonId: _parentDaemon, parentHostname: _parentHost, forwarded: _forwarded, profileId: _profileId,
    profileName: _profileName, projectId: _projectId, updatedAt: _updatedAt, ...thread
  } = entry;
  return {
    ...thread, entryKind: "thread" as const, promotedFrom: parentThreadId,
    metadata: { archived: false as const, pinned: false, snoozed: false },
  };
}

// workbenchTitle is recorded only for workbench-owned relationships; provider inputs stay display labels.
export type WorkbenchObservedThreadEntry = WorkbenchThreadSidebarEntry & { workbenchTitle?: string };

interface StoredThreadMetadata { archived: boolean; harness: WorkbenchHarness; lifecycle: WorkbenchThreadLifecycle; mcpGeneration?: string | null; orderAt?: number; pendingQuestionnaire?: WorkbenchDurableQuestionnaire | null; pinned: boolean; snoozed: boolean; threadId: string; titleFallback?: string }
type StoredThreadDraft = WorkbenchThreadDraft & { pinned?: boolean; snoozed?: boolean };
interface StoredProjectStateV1 { drafts: StoredThreadDraft[]; threads: StoredThreadMetadata[]; version: 1 }
interface StoredProjectStateV2 { drafts: StoredThreadDraft[]; threads: StoredThreadMetadata[]; version: 2 }
interface StoredProjectStateV3 { displayOrder?: WorkbenchThreadDisplayOrder; drafts: StoredThreadDraft[]; records: WorkbenchThreadStateRecord[]; version: 3 }
interface StoredProjectState { displayOrder?: WorkbenchThreadDisplayOrder; drafts: StoredThreadDraft[]; newThreadProfile: WorkbenchComposerProfileSelectionState | null; taskSliceProfile?: WorkbenchComposerProfileSelectionState | null; records: WorkbenchThreadStateRecord[]; version: 4 }
type QuestionnaireStateMutation =
  | { kind: "clear"; requestKey: string }
  | { kind: "set"; questionnaire: WorkbenchDurableQuestionnaire };
type LegacyGitArcClaim = Omit<WorkbenchGitArcLifecycleState, "phase" | "proposals"> & { proposalId?: string | null; proposalStatus?: "committed" | "proposed" | null };

function normalizeResolvedGitArc(value: WorkbenchGitArcLifecycleState | LegacyGitArcClaim | null) {
  if (!value) return null;
  if ("phase" in value) return value;
  return {
    checkpointCommit: value.checkpointCommit,
    claimedPaths: value.claimedPaths,
    intentDescription: value.intentDescription,
    intentName: value.intentName,
    phase: "active" as const,
    proposals: value.proposalId && value.proposalStatus
      ? [{ proposalId: value.proposalId, status: value.proposalStatus }]
      : [],
    updatedAt: value.updatedAt,
  };
}

function reconcileProviderLifecycle(
  providerEntry: Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>,
  record: WorkbenchThreadStateRecord | undefined,
): WorkbenchThreadLifecycle {
  if (!record) return providerEntry.lifecycle;
  // Provider rows can misreport a live turn, so a lifecycle with a known turn or an ended state moves only through events.
  // Only a provider-owned lifecycle without a turn identity is unknown enough to take the provider's inactive view.
  if (
    !isWorkbenchThreadStatusProviderOwned(record.lifecycle)
    || getWorkbenchLifecycleTurnId(record.lifecycle) !== null
    || isWorkbenchThreadStatusProviderOwned(providerEntry.lifecycle)
  ) {
    return record.lifecycle;
  }
  if (
    providerEntry.entryKind === "thread"
    && providerEntry.lifecycle.kind === "completed"
    && providerEntry.lifecycle.reason === "providerInactive"
  ) {
    return { kind: "needsAttention", reason: "noActiveTurn", settled: false };
  }
  return providerEntry.lifecycle;
}

export interface WorkbenchThreadStateControllerOptions {
  resolveProjectId: (projectId: ProjectId) => ProjectId;
  readComposerProfiles?: () => Promise<WorkbenchComposerProfileStorePayload>;
  /** The profile the thread's newest turn on `harness` applied; null when none ran there. */
  readLatestTurnProfile?: (threadId: WorkbenchThreadId, harness: WorkbenchHarness) => Promise<WorkbenchComposerProfileTargetSelection | null>;
  /** A turn starting now runs on a session whose provider cache must stay warm, such as a compaction's hidden turn. */
  keepsAppliedProfile?: (threadId: WorkbenchThreadId) => boolean;
  recordComposerProfileUsage?: (profileId: string, at: number) => Promise<void>;
  recordComposerModelUsage?: (harness: WorkbenchHarnessId, modelId: string, at: number) => Promise<void>;
  getProjectCatalog: () => WorkbenchProjectsPayload;
  /** Settlement's Git gate: false while live claims remain; otherwise parks the thread's dirt stashes and returns true. */
  settleGitArc: (projectId: ProjectId, threadId: WorkbenchThreadId) => Promise<boolean>;
  /** Drops saved work (arc stash and dirt stashes) of threads settled for the whole saved-work retention window. */
  evictSettledSavedGitWork?: (projectId: ProjectId, threadIds: WorkbenchThreadId[]) => Promise<void>;
  /** Thread-owned work, such as required todos or unhandled addressed feedback, blocks settlement the same way live claims do. */
  settlementHold?: (threadId: WorkbenchThreadId) => Promise<WorkbenchThreadSettlementHold | null>;
  /**
   * Before a forwarded subagent is unforwarded, its own unsettled children move to its parent; throws, unforwarding nothing,
   * while any could not move.
   */
  adoptChildren?: (projectId: ProjectId, threadId: WorkbenchThreadId) => Promise<void>;
  /** A parent's unsettled children that live in another folder or daemon. */
  readRemoteSubagents?: (projectId: ProjectId, parentThreadId: WorkbenchThreadId) => Promise<{ daemonId: DaemonId; threadId: WorkbenchThreadId; name: string }[]>;
  log?: ProcessLogPort;
  publishAgentContext?: (threadId: WorkbenchThreadId, text: string) => Promise<void>;
  now?: () => number;
  pruneExpiredGitState?: (
    projectId: ProjectId,
    identities: Array<{
      durableProposalIds?: Array<{ proposalIds: string[]; rootId: string }>;
      threadId: WorkbenchThreadId;
    }>,
  ) => Promise<ReadonlyArray<{ threadId: WorkbenchThreadId }> | void>;
  /** Drops live threads' arc proposals whose commits these durable rows (older than the retention window) already hold. */
  pruneLandedGitProposals?: (
    projectId: ProjectId,
    identities: Array<{ durableProposalIds: Array<{ proposalIds: string[]; rootId: string }>; threadId: WorkbenchThreadId }>,
  ) => Promise<void>;
  /** The thread's running provider, from its identity binding; null when it has none. */
  threadProvider: (threadId: WorkbenchThreadId) => WorkbenchHarnessId | null;
  /**
   * Git commit times keyed `${rootId}\0${commitSha}`, for durable commits stored without one. Missing commits are
   * omitted. Implementations read one repository at a time.
   */
  readGitCommitTimes?: (
    projectId: ProjectId,
    requests: Array<{ commitShas: string[]; rootId: string }>,
  ) => Promise<ReadonlyMap<string, string>>;
  renameThread?: (projectId: ProjectId, threadId: WorkbenchThreadId, title: string) => Promise<string>;
  /** Names or renames a top-level thread in storage; the controller then carries the name on the entry. */
  claimAgentName?: (
    threadId: WorkbenchThreadId, candidates: readonly string[], at: number, currentName: string | null,
  ) => Promise<WorkbenchThreadAgentNameClaim>;
  interruptQuestionnaire?: (projectId: ProjectId, threadId: WorkbenchThreadId, questionnaire: WorkbenchDurableQuestionnaire) => Promise<boolean>;
  reconcileProject: (
    projectId: ProjectId,
    signal: AbortSignal,
    acceptProviderSnapshot: (harness: WorkbenchHarnessId, entries: WorkbenchObservedThreadEntry[], options: { complete: boolean }) => Promise<void>,
    acceptGitArcSnapshot: (snapshot: WorkbenchThreadGitArcSnapshot) => Promise<void>,
  ) => Promise<WorkbenchThreadReconciliationFailure[]>;
  /** Undefined when the thread's arc is unreadable: unknown, so the entry keeps its last arc rather than reading as having none. */
  resolveGitArc: (projectId: ProjectId, threadId: WorkbenchThreadId) => Promise<WorkbenchGitArcLifecycleState | LegacyGitArcClaim | null | undefined>;
  resolveGitArcPlan: (projectId: ProjectId, threadId: WorkbenchThreadId) => Promise<WorkbenchGitArcPlanState | null>;
  /** Exclusive Git ownership of one thread, shared with claim transfers into or out of it. */
  runGitArcOwnershipTransition: <TValue>(threadId: WorkbenchThreadId, operation: () => Promise<TValue>) => Promise<TValue>;
  /** The process lock manager, so thread-state queues and Git transition leases share one deadlock-free graph. */
  locks?: Pick<WorkbenchThreadTransitionCoordinator, "exclusive" | "holds">;
  threadStateStore: WorkbenchThreadStatePersistence;
}

export interface WorkbenchThreadReconciliationFailure {
  harness: WorkbenchHarnessId;
  message: string;
}

export interface WorkbenchThreadGitArcSnapshot {
  arcs: Array<{ state: WorkbenchGitArcLifecycleState; threadId: WorkbenchThreadId }>;
  plans: Array<{ state: WorkbenchGitArcPlanState; threadId: WorkbenchThreadId }>;
  /** Threads whose arc could not be read; they keep their last arc instead of reading as having none. */
  unreadableArcThreadIds?: WorkbenchThreadId[];
}

export interface WorkbenchThreadClaimContext {
  lifecycle: WorkbenchThreadLifecycle;
  /** A subagent's parent; null for top-level threads. */
  parentThreadId: WorkbenchThreadId | null;
  title: string;
}

export interface WorkbenchUnsettledThread extends Omit<WorkbenchThreadClaimContext, "lifecycle"> {
  threadId: WorkbenchThreadId;
}

type WorkbenchThreadProfileSlot = Extract<WorkbenchComposerProfileSlot, { kind: "thread" }>;

/** The profile one new turn applies, and the saved selection it resolved from. */
interface WorkbenchTurnProfile {
  selection: WorkbenchComposerProfileTargetSelection;
  /** The turn keeps an earlier applied profile instead of the selection (see `resolveAppliedProfile`), so it saves nothing. */
  kept: boolean;
  saved: WorkbenchComposerProfileTargetSelection | null;
  subagentName: string | null;
}

export type WorkbenchObservedLifecycleEvent =
  | Exclude<WorkbenchLifecycleEvent, { kind: "inputResolved" | "pendingInput" }>
  | { kind: "inputResolved"; requestKey: string; answered?: true }
  | { kind: "pendingInput"; questionnaire: WorkbenchDurableQuestionnaire | null; requestKey: string; turnId: WorkbenchTurnId | null };

type ProjectState = WorkbenchProjectThreadState;
interface NaturalOrder {
  entriesVersion: number;
  waitingVersion: number;
  ordered: readonly WorkbenchThreadSidebarEntry[];
  resolved?: {
    displayOrder: ProjectState["displayOrder"];
    value: ReturnType<typeof resolveWorkbenchThreadDisplayOrder<WorkbenchThreadSidebarEntry>>;
  };
}

function entryKey(entry: WorkbenchThreadStateEntry | WorkbenchThreadSidebarEntry) {
  if (entry.entryKind === "draft") return getThreadDisplayDraftKey(entry.draft.draftId);
  return getThreadDisplayThreadKey(entry.threadId);
}

function sanitizeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}/gu, "?").slice(0, 500);
}

function sanitizeLogValue(value: unknown) {
  return String(value ?? "unknown").replace(/[^a-zA-Z0-9_./:-]/gu, "?").slice(0, 160);
}

function describeRequestField(record: Record<string, unknown>, key: string) {
  const value = record[key];
  if (typeof value === "string") return `${key}=string(${value.length})`;
  if (value === null) return `${key}=null`;
  if (Array.isArray(value)) return `${key}=array(${value.length})`;
  return `${key}=${typeof value}`;
}

function describeInvalidRequest(input: object, issue: { code: string; message: string; path: PropertyKey[] }) {
  const record = input as Record<string, unknown>;
  const path = issue.path.length ? issue.path.map(sanitizeLogValue).join(".") : "root";
  return [
    `issueCode=${sanitizeLogValue(issue.code)}`,
    `issuePath=${path}`,
    `issueMessage=${sanitizeError(issue.message)}`,
    `keys=${Object.keys(record).sort().map(sanitizeLogValue).join(",") || "none"}`,
    `fields=${["projectId", "threadId", "title", "turnId"].map((key) => describeRequestField(record, key)).join(",")}`,
  ].join(" ");
}

export default class WorkbenchThreadStateController {
  private static readonly RESOLVED_GIT_RETENTION_MS = 24 * 60 * 60 * 1_000;
  private static readonly GIT_COMMIT_TIME_CHUNK = 100;
  private active = true;
  private readonly archives: WorkbenchThreadArchiveController;
  private readonly now: () => number;
  private readonly options: WorkbenchThreadStateControllerOptions;
  private readonly projects = new Map<ProjectId, ProjectState>();
  private readonly operationQueues = new Map<string, Promise<unknown>>();
  private readonly locks: Pick<WorkbenchThreadTransitionCoordinator, "exclusive" | "holds">;
  private readonly persistenceWrites = new Set<Promise<void>>();
  private readonly retiredError = new Error("Thread-state controller is retired.");
  private readonly reconciliationPromises = new Set<Promise<void>>();
  private readonly subscribers = new Set<(projectId: ProjectId, entry: WorkbenchThreadSidebarEntry) => void>();
  private readonly projectSubscribers = new Set<(projectId: ProjectId) => void>();
  private readonly waitingByThreadKey = new Map<string, WorkbenchThreadWaitingFor>();
  /** Threads holding MCP event subscriptions, by display key; projected as `listening`, and as waiting for events while idle. */
  private readonly listeningThreadKeys = new Set<string>();
  /** Bumped with every `waitingByThreadKey` write; natural orders embed waiting flags. */
  private waitingVersion = 0;
  /** Entries are replaced, never mutated, so an order stays valid until the entries or waiting flags are written. */
  private readonly naturalOrders = new WeakMap<ProjectState, NaturalOrder>();
  /** Process-wide serial chain: at most one commit-time backfill chunk reads Git at once. */
  private gitCommitTimeBackfill: Promise<void> = Promise.resolve();
  /** Observed threads whose untimed commits were already sent to Git this process. */
  private readonly gitCommitTimeAttempts = new Set<string>();

  private inlineAttachment(url: string) {
    const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/]*={0,2})$/iu.exec(url);
    if (!match) return null;
    const bytes = Buffer.from(match[2], "base64");
    return {
      bytes,
      mediaType: `image/${match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase()}` as
        "image/png" | "image/jpeg" | "image/webp" | "image/gif",
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    };
  }

  /** @deprecated Legacy app-presentation import source; remove after verified migration and backup. */
  async exportPresentationManifestPage(value: z.input<typeof WorkbenchPresentationManifestRequestSchema>) {
    const request = WorkbenchPresentationManifestRequestSchema.parse(value);
    const catalog = this.options.getProjectCatalog().data
      .map(project => project.id).sort((left, right) => left.localeCompare(right));
    const projects = await Promise.all(catalog.map(async projectId => ({
      projectId, state: await this.getProject(projectId),
    })));
    const sources: WorkbenchPresentationManifestPage["sources"] = projects.flatMap(({ projectId, state }) =>
      [...state.drafts.keys()].sort((left, right) => left.localeCompare(right))
        .map(sourceId => ({ kind: "draft" as const, projectId, sourceId: DraftIdSchema.parse(sourceId) })));
    const signature = createHash("sha256").update(sources.map(source =>
      `${source.kind}\0${source.projectId}\0${source.sourceId}`).join("\n")).digest("hex");
    const cursor = request.cursor
      ? z.object({ signature: z.string().length(64), index: z.number().int().nonnegative() }).strict()
        .parse(JSON.parse(request.cursor))
      : { signature, index: 0 };
    if (cursor.signature !== signature) throw new Error("Presentation sources changed during manifest read.");
    const page = sources.slice(cursor.index, cursor.index + request.limit);
    const next = cursor.index + page.length;
    return WorkbenchPresentationManifestPageSchema.parse({
      sources: page,
      nextCursor: next < sources.length ? JSON.stringify({ signature, index: next }) : null,
    });
  }

  /** @deprecated Legacy app-presentation import source; remove after verified migration and backup. */
  async exportPresentationPage(value: z.input<typeof WorkbenchPresentationExportRequestSchema>) {
    const request = WorkbenchPresentationExportRequestSchema.parse(value);
    const state = await this.getProject(request.projectId);
    const cursor = request.cursor
      ? z.object({ revision: z.number().int().nonnegative(), index: z.number().int().nonnegative() }).strict()
        .parse(JSON.parse(request.cursor))
      : { revision: state.revision, index: 0 };
    if (cursor.revision !== state.revision) throw new Error("Draft source changed during export; restart the page read.");
    const selectedDraftIds = request.draftIds ? new Set(request.draftIds) : null;
    const drafts = [...state.drafts.values()]
      .filter(draft => !selectedDraftIds || selectedDraftIds.has(DraftIdSchema.parse(draft.draftId)))
      .sort((left, right) => left.draftId.localeCompare(right.draftId));
    const page = drafts.slice(cursor.index, cursor.index + request.limit).map(draft => {
      const entry = state.entries.get(`draft:${draft.draftId}`);
      return {
        draftId: draft.draftId, prompt: draft.prompt,
        createdAt: draft.createdAt, updatedAt: draft.updatedAt,
        clientUpdatedAt: draft.clientUpdatedAt,
        profileId: draft.profileId, composerSettings: draft.composerSettings,
        pinned: entry?.entryKind === "draft" && entry.metadata.pinned,
        snoozed: entry?.entryKind === "draft" && entry.metadata.snoozed,
        attachments: draft.attachments.map(attachment => {
          const inline = this.inlineAttachment(attachment.url);
          return inline
            ? { kind: "inline" as const, id: attachment.id, mediaType: inline.mediaType,
              byteLength: inline.bytes.length, contentHash: inline.contentHash }
            : { kind: "url" as const, id: attachment.id, url: attachment.url };
        }),
      };
    });
    const next = cursor.index + page.length;
    return WorkbenchPresentationExportPageSchema.parse({
      projectId: request.projectId,
      sourceRevision: state.revision,
      drafts: page,
      nextCursor: next < drafts.length ? JSON.stringify({ revision: state.revision, index: next }) : null,
    });
  }

  /** @deprecated Legacy app-presentation import source; remove after verified migration and backup. */
  async readPresentationAttachmentChunk(value: z.input<typeof WorkbenchPresentationAttachmentChunkRequestSchema>) {
    const request = WorkbenchPresentationAttachmentChunkRequestSchema.parse(value);
    const state = await this.getProject(request.projectId);
    const attachment = state.drafts.get(request.draftId)?.attachments.find(item => item.id === request.attachmentId);
    if (!attachment) throw new Error("Draft attachment is no longer available.");
    const inline = this.inlineAttachment(attachment.url);
    if (!inline) throw new Error("Draft attachment is not stored as inline content.");
    if (request.offset > inline.bytes.length) throw new Error("Attachment offset exceeds its content.");
    const bytes = inline.bytes.subarray(request.offset, request.offset + 64 * 1024);
    const nextOffset = request.offset + bytes.length;
    return WorkbenchPresentationAttachmentChunkSchema.parse({
      bytes: bytes.toString("base64"),
      nextOffset: nextOffset < inline.bytes.length ? nextOffset : null,
      byteLength: inline.bytes.length, contentHash: inline.contentHash, mediaType: inline.mediaType,
    });
  }

  constructor(options: WorkbenchThreadStateControllerOptions) {
    const persistence = options.threadStateStore;
    const ownedPersistence: WorkbenchThreadStatePersistence = {
      writeChanges: (projectId, changes) => this.writePersistence(() => persistence.writeChanges(projectId, changes)),
      readNextArchiveEligibility: () => this.readPersistence(() => persistence.readNextArchiveEligibility()),
      readArchiveEligible: before => this.readPersistence(() => persistence.readArchiveEligible(before)),
      readProject: projectId => this.readPersistence(() => persistence.readProject(projectId)),
      readNavigationSummary: projectId => this.readPersistence(() => persistence.readNavigationSummary(projectId)),
      readTitleHistories: projectId => this.readPersistence(() => persistence.readTitleHistories(projectId)),
      readGitCommits: threadIds => this.readPersistence(() => persistence.readGitCommits(threadIds)),
      readGitCommitRefs: threadIds => this.readPersistence(() => persistence.readGitCommitRefs(threadIds)),
      recordGitCommitTimes: (threadId, times) => this.writePersistence(() => persistence.recordGitCommitTimes(threadId, times)),
      writeProject: (projectId, document, histories) => this.writePersistence(() => persistence.writeProject(projectId, document, histories)),
    };
    this.options = { ...options, threadStateStore: ownedPersistence };
    this.locks = options.locks ?? new WorkbenchThreadTransitionCoordinator();
    this.now = options.now ?? Date.now;
    this.archives = new WorkbenchThreadArchiveController({
      now: this.now,
      readNextActivity: () => ownedPersistence.readNextArchiveEligibility(),
      expire: async activeBefore => {
        const eligible = await ownedPersistence.readArchiveEligible(activeBefore);
        for (const projectId of new Set(eligible.map(item => item.projectId))) {
          if (!this.active) return;
          const state = await this.getProject(projectId);
          await this.enqueue(`${projectId}:archive`, async () => {
            const previous = new Map(state.entries);
            if (!this.active || !this.synchronizeSettlementTimestamps(state)) return;
            try {
              const keys = [...this.changedEntryKeys(previous, state)];
              await this.persist(projectId, state, keys);
              // Archiving is an entry change subscribers follow, such as scratch folder cleanup.
              this.publish(projectId, state, keys.flatMap(key => state.entries.get(key) ?? []));
            } catch (error) {
              state.error = `thread-archive: ${sanitizeError(error)}`;
              state.freshness = "partial";
              this.publish(projectId, state);
              throw error;
            }
          });
        }
      },
      onError: error => this.options.log?.({ source: "THREAD", subject: "archival", status: "failed", error }),
    });
  }

  subscribe(listener: (projectId: ProjectId, entry: WorkbenchThreadSidebarEntry) => void) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  async handleRequest(connectionId: string, input: WorkbenchThreadStateRequest | object) {
    this.assertActive();
    return await this.handleRequestOwned(connectionId, input);
  }

  /** Whether the thread holds MCP event subscriptions, so events start its turns. */
  isThreadListening(threadId: WorkbenchThreadId) {
    return this.listeningThreadKeys.has(getThreadDisplayThreadKey(threadId));
  }

  setThreadListening(threadId: WorkbenchThreadId, listening: boolean) {
    const key = getThreadDisplayThreadKey(threadId);
    if (this.listeningThreadKeys.has(key) === listening) return;
    if (listening) this.listeningThreadKeys.add(key);
    else this.listeningThreadKeys.delete(key);
    this.waitingVersion++;
    for (const [projectId, state] of this.projects) {
      if (state.entries.has(key)) this.publish(projectId, state);
    }
  }

  setThreadWaitState(threadId: WorkbenchThreadId, waitingFor: WorkbenchThreadWaitingFor | null) {
    const key = getThreadDisplayThreadKey(threadId);
    if (this.waitingByThreadKey.get(key) === waitingFor || (!waitingFor && !this.waitingByThreadKey.has(key))) return;
    if (waitingFor) this.waitingByThreadKey.set(key, waitingFor);
    else this.waitingByThreadKey.delete(key);
    this.waitingVersion++;
    for (const [projectId, state] of this.projects) {
      if (state.entries.has(key)) this.publish(projectId, state);
    }
  }

  /** A thread's running binding changed provider; its resident entry follows. Storage derives the provider, so nothing persists. */
  async refreshThreadProvider(threadId: WorkbenchThreadId) {
    const provider = this.options.threadProvider(threadId);
    if (!provider) return;
    const key = getThreadDisplayThreadKey(threadId);
    for (const [projectId, state] of this.projects) {
      if (!state.entries.has(key)) continue;
      await this.enqueue(`${projectId}:thread:${key}`, async () => {
        const entry = state.entries.get(key);
        if (!entry || entry.entryKind === "draft" || entry.provider === provider) return;
        const next = parseWorkbenchThreadStateEntry({ ...entry, provider });
        state.entries.set(key, next);
        this.publish(projectId, state, next);
      });
    }
  }

  private async handleRequestOwned(_connectionId: string, input: WorkbenchThreadStateRequest | object) {
    const parsed = WorkbenchThreadStateRequestSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      if (issue) {
        this.options.log?.({
          source: "THREAD", subject: `state ${sanitizeLogValue((input as { method?: unknown }).method)}`, status: "invalid",
          detail: describeInvalidRequest(input, issue),
        });
      }
      return { error: { code: "invalidThreadStateMutation", message: issue?.message ?? "Invalid thread-state request." } };
    }
    const request = this.canonicalRequest(parsed.data);
    switch (request.method) {
      case "workbench/thread-state/title/set":
      case "workbench/thread-state/title/dismiss": {
        const owner = await this.getCanonicalThreadEntry(request.projectId, request.threadId);
        if (!owner || owner.entryKind === "draft") {
          return { error: { code: "invalidThreadOwner", message: "The title request does not match an admitted thread in this project." } };
        }
        try {
          return { result: request.method === "workbench/thread-state/title/set"
            ? await this.renameThread(request)
            : await this.dismissTitle(request) };
        } catch (error) {
          return { error: { code: "threadTitleMutationFailed", message: sanitizeError(error) } };
        }
      }
      default: return { result: await this.mutateThread(request) };
    }
  }

  /**
   * Stamps settlement times and applies due archival. A record loaded without a settlement time
   * settled at an unknown moment, so only its item activity can age it into the archive; otherwise
   * a missing time means it settled just now, which restarts the archive clock.
   */
  private synchronizeSettlementTimestamps(state: ProjectState, { loaded = false }: { loaded?: boolean } = {}) {
    const now = this.now();
    let changed = false;
    // Runs over every entry on each commit, so unchanged entries are judged without being copied.
    for (const [key, entry] of state.entries) {
      if (entry.entryKind === "draft") continue;
      const settledAt = entry.lifecycle.settled ? entry.settledAt ?? now : null;
      const resolutionAt = this.gitRetentionEpoch(entry, settledAt);
      const gitHistoryCleanedAt = resolutionAt !== null
        && entry.gitHistoryCleanedAt !== null
        && entry.gitHistoryCleanedAt >= resolutionAt
        ? entry.gitHistoryCleanedAt
        : null;
      const archive = this.archives.isDue(entry, loaded && entry.settledAt === null ? null : settledAt);
      if (entry.settledAt === settledAt && entry.gitHistoryCleanedAt === gitHistoryCleanedAt && !archive) continue;
      const timed = { ...entry, gitHistoryCleanedAt, settledAt };
      state.entries.set(key, archive && timed.entryKind === "thread"
        ? { ...timed, metadata: { archived: true, pinned: false, snoozed: false } }
        : timed);
      changed = true;
    }
    return changed;
  }

  private gitRetentionEpoch(entry: Exclude<WorkbenchThreadStateEntry, { entryKind: "draft" }>, settledAt = entry.settledAt) {
    if (entry.gitArc?.phase === "resolved") {
      const resolvedAt = Date.parse(entry.gitArc.updatedAt);
      return Number.isFinite(resolvedAt) ? resolvedAt : null;
    }
    return entry.gitArc ? null : entry.lifecycle.settled ? settledAt ?? null : null;
  }

  /** Expired threads with the durable proposal ids each root's retention must see covered, read for just them. */
  private async expiredGitRecords(state: ProjectState) {
    const cutoff = this.now() - WorkbenchThreadStateController.RESOLVED_GIT_RETENTION_MS;
    const expired = [...state.entries.entries()].flatMap(([key, entry]) => {
      if (entry.entryKind === "draft") return [];
      const resolvedAt = this.gitRetentionEpoch(entry);
      return resolvedAt !== null
        && resolvedAt < cutoff
        && (entry.gitHistoryCleanedAt === null || entry.gitHistoryCleanedAt < resolvedAt)
        ? [{ threadId: entry.threadId, key, resolvedAt }]
        : [];
    });
    if (!expired.length) return [];
    const history = new Map((await this.options.threadStateStore.readGitCommits(expired.map(({ threadId }) => threadId)))
      .map(({ commits, threadId }) => [threadId, commits]));
    return expired.map((record) => {
      const byRoot = Map.groupBy(history.get(record.threadId) ?? [], ({ rootId }) => rootId);
      return byRoot.size ? {
        ...record,
        durableProposalIds: [...byRoot].map(([rootId, commits]) => ({ proposalIds: commits.map(({ sourceProposalId }) => sourceProposalId), rootId })),
      } : record;
    });
  }

  /** Prunes live threads' landed arc proposals once their durable commit rows are past the retention window. */
  private async pruneLandedGitProposals(projectId: ProjectId, state: ProjectState) {
    const prune = this.options.pruneLandedGitProposals;
    if (!prune) return null;
    try {
      const live = [...state.entries.values()].flatMap(entry => (
        entry.entryKind !== "draft" && entry.gitArc && entry.gitArc.phase !== "resolved" ? [entry.threadId] : []
      ));
      if (!live.length) return null;
      const cutoff = this.now() - WorkbenchThreadStateController.RESOLVED_GIT_RETENTION_MS;
      const identities = (await this.options.threadStateStore.readGitCommits(live)).flatMap(({ commits, threadId }) => {
        const landed = commits.filter(({ committedAt }) => committedAt !== undefined && Date.parse(committedAt) < cutoff);
        const byRoot = Map.groupBy(landed, ({ rootId }) => rootId);
        return byRoot.size
          ? [{ durableProposalIds: [...byRoot].map(([rootId, rows]) => ({ proposalIds: rows.map(({ sourceProposalId }) => sourceProposalId), rootId })), threadId }]
          : [];
      });
      if (identities.length) await prune(projectId, identities);
      return null;
    } catch (error) {
      this.options.log?.({ source: "THREAD", subject: `project ${projectId} landed proposal retention`, status: "failed", error });
      return `git-landed-retention: ${sanitizeError(error)}`;
    }
  }

  /** Saved work outlives settlement for the settled-archive window, so unsettling within it brings the work back. */
  private async evictSettledSavedGitWork(projectId: ProjectId, state: ProjectState) {
    const evict = this.options.evictSettledSavedGitWork;
    if (!evict) return null;
    const cutoff = this.now() - SETTLED_ARCHIVE_AGE_MS;
    const due = [...state.entries.values()].flatMap(entry => (
      entry.entryKind !== "draft" && entry.lifecycle.settled && entry.settledAt !== null && entry.settledAt < cutoff
        && gitArcHoldsSavedWork(entry.gitArc) ? [entry.threadId] : []
    ));
    if (!due.length) return null;
    try {
      await evict(projectId, due);
      return null;
    } catch (error) {
      this.options.log?.({ source: "THREAD", subject: `project ${projectId} saved work eviction`, status: "failed", error });
      return `git-saved-work: ${sanitizeError(error)}`;
    }
  }

  /** Prunes expired threads' Git history and marks the cleaned ones; returns a bounded failure, if any. */
  private async pruneExpiredGitHistory(projectId: ProjectId, state: ProjectState) {
    const prune = this.options.pruneExpiredGitState;
    if (!prune) return null;
    try {
      const expiredRecords = await this.expiredGitRecords(state);
      if (!expiredRecords.length) return null;
      const deferred = await prune(projectId, expiredRecords.map((record) => ({
        threadId: record.threadId,
        ...("durableProposalIds" in record ? { durableProposalIds: record.durableProposalIds } : {}),
      })));
      const deferredThreadIds = new Set((Array.isArray(deferred) ? deferred : []).map(({ threadId }) => threadId));
      const gitHistoryCleanedAt = this.now();
      const cleanedKeys: string[] = [];
      for (const expired of expiredRecords) {
        if (deferredThreadIds.has(expired.threadId)) continue;
        const current = state.entries.get(expired.key);
        if (!current || current.entryKind === "draft" || this.gitRetentionEpoch(current) !== expired.resolvedAt) continue;
        state.entries.set(expired.key, { ...current, gitHistoryCleanedAt });
        cleanedKeys.push(expired.key);
      }
      if (cleanedKeys.length) await this.persist(projectId, state, cleanedKeys);
      return null;
    } catch (error) {
      this.options.log?.({ source: "THREAD", subject: `project ${projectId} git retention`, status: "failed", error });
      return `git-retention: ${sanitizeError(error)}`;
    }
  }

  private acceptedIntentEntry(input: { provider: WorkbenchHarnessId; threadId: WorkbenchThreadId; title: string; turnId: WorkbenchTurnId; pinned?: boolean }): WorkbenchThreadSidebarEntry {
    const activityAt = this.now();
    return {
      activityAt, entryKind: "thread", provider: input.provider, threadId: input.threadId,
      lifecycle: { agent: { agentStatus: "working", turnId: input.turnId }, kind: "working", reason: "acceptedIntent", settled: false },
      metadata: { archived: false, pinned: input.pinned ?? false, snoozed: false },
      orderAt: activityAt, title: input.title,
    };
  }

  private canonicalProjectId(projectId: ProjectId) {
    return this.options.resolveProjectId(projectId);
  }

  private canonicalRequest(request: WorkbenchThreadStateRequest): WorkbenchThreadStateRequest {
    if ("projectId" in request) request = { ...request, projectId: this.canonicalProjectId(request.projectId) };
    return request;
  }

  private async acceptStartedIntent(projectId: ProjectId, threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, firstMessagePreview?: string) {
    const existing = (await this.getProject(this.canonicalProjectId(projectId))).entries.get(getThreadDisplayThreadKey(threadId));
    const provider = this.options.threadProvider(threadId) ?? (existing && existing.entryKind !== "draft" ? existing.provider : null);
    if (!provider) throw new Error("The started thread has no provider binding.");
    const providerEntry = this.acceptedIntentEntry({
      provider, threadId, turnId,
      title: resolveWorkbenchThreadTitle({ id: threadId, name: null, preview: firstMessagePreview }),
    });
    return await this.applyLifecycle(projectId, threadId, { kind: "acceptedIntent", turnId }, providerEntry);
  }

  /** Move a message target by what its provider did: a started turn is new intent; a steer is input on the live turn. */
  async acceptAdmission(
    projectId: ProjectId, threadId: WorkbenchThreadId,
    admitted: { kind: "started" | "steered"; turnId: WorkbenchTurnId },
    firstMessagePreview?: string,
  ) {
    // A steer must never read as new intent: that would drop the live turn's questionnaire while it still waits.
    return admitted.kind === "started"
      ? await this.acceptStartedIntent(projectId, threadId, admitted.turnId, firstMessagePreview)
      : await this.applyLifecycle(projectId, threadId, { kind: "userInputDelivered", turnId: admitted.turnId });
  }

  async reportRecoveryFailed(projectId: ProjectId, threadId: WorkbenchThreadId) {
    return await this.applyLifecycle(projectId, threadId, { kind: "recoveryFailed" });
  }

  async reportAutoResume(projectId: ProjectId, threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, resume: WorkbenchAutoResumeArm | null) {
    return await this.applyLifecycle(projectId, threadId, { kind: "autoResumeScheduled", turnId, resume });
  }

  async reportAgentMessageHeld(projectId: ProjectId, threadId: WorkbenchThreadId) {
    return await this.applyLifecycle(projectId, threadId, { kind: "agentMessageHeld" });
  }

  /** The thread's live turn waits only on this pending task slice (`turnId`), or stopped waiting on it (null). */
  async reportTaskSliceWait(projectId: ProjectId, threadId: WorkbenchThreadId, sliceId: string, turnId: WorkbenchTurnId | null) {
    return await this.applyLifecycle(projectId, threadId, turnId
      ? { kind: "taskSliceWaiting", sliceId, turnId } : { kind: "taskSliceWaitEnded", sliceId });
  }

  /** The live turn's Git network call likely waits on a credential window, or has ended after that. */
  async reportGitSignInWait(projectId: ProjectId, threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, waiting: boolean) {
    return await this.applyLifecycle(projectId, threadId, waiting
      ? { kind: "gitSignInWaiting", turnId } : { kind: "gitSignInWaitEnded", turnId });
  }

  async refresh(projectId: ProjectId) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    void this.reconcile(projectId, state);
    return this.snapshot(projectId, state);
  }

  async ensureProviderEntry(projectId: ProjectId, providerEntry: Exclude<WorkbenchObservedThreadEntry, { entryKind: "draft" }>) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = entryKey(providerEntry);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const existing = state.entries.get(key);
      // Raw provider reads cannot classify Workbench parent-child ownership.
      if (existing?.entryKind === "subagent" && providerEntry.entryKind === "thread") return existing;
      const previousEntries = new Map(state.entries);
      const changed = this.installProviderSnapshot(state, providerEntry.provider, [providerEntry], { complete: false }, previousEntries);
      if (changed) {
        await this.persist(projectId, state, [key]);
        this.publish(projectId, state, state.entries.get(key));
      }
      const entry = state.entries.get(key);
      return entry?.entryKind === "draft" ? null : entry ?? null;
    });
  }

  async getMcpGeneration(projectId: ProjectId, threadId: WorkbenchThreadId) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const entry = state.entries.get(getThreadDisplayThreadKey(threadId));
    return entry?.entryKind === "draft" ? null : entry?.mcpGeneration ?? null;
  }

  async setMcpGeneration(projectId: ProjectId, threadId: WorkbenchThreadId, generation: string) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft") throw new Error("The managed thread is not present in internal thread state.");
      if (entry.mcpGeneration === generation) return entry;
      const next = parseWorkbenchThreadStateEntry({ ...entry, mcpGeneration: generation });
      if (next.entryKind === "draft") throw new Error("MCP generation cannot be stored on a draft.");
      state.entries.set(key, next);
      await this.persist(projectId, state, [key]);
      return next;
    });
  }

  /** The selection from current linked definitions; with `harness`, what a turn on that provider applies now (see `resolveAppliedProfile`). */
  readComposerProfileTarget(slot: WorkbenchComposerProfileSlot, harness?: WorkbenchHarness): Promise<WorkbenchComposerProfileTargetSelection | null> {
    return this.readComposerProfile(slot, true, harness);
  }

  /** The saved selection; with `harness`, what a turn on that provider applies (see `resolveAppliedProfile`). */
  readComposerProfileSnapshot(slot: WorkbenchComposerProfileSlot, harness?: WorkbenchHarness): Promise<WorkbenchComposerProfileTargetSelection | null> {
    return this.readComposerProfile(slot, false, harness);
  }

  private readComposerProfile(slot: WorkbenchComposerProfileSlot, refresh: boolean, harness?: WorkbenchHarness) {
    slot = { ...slot, projectId: this.canonicalProjectId(slot.projectId) };
    const key = `${slot.projectId}:profiles`;
    const pending = this.previousOperation(key);
    return this.enqueue(key, async () => {
      await pending;
      const state = await this.getProject(slot.projectId);
      return harness
        ? (await this.resolveAppliedProfile(state, slot, harness, refresh)).selection
        : await this.resolveComposerProfileTarget(state, slot, refresh);
    });
  }

  /**
   * What a turn on `harness` applies: the selection when it runs there. The profile the thread's last turn on `harness` applied, never
   * saved over the selection (`kept`), while a selection staged on another provider waits for the compaction that switches the
   * thread, or while the turn must keep its session's cache warm; the latter falls back to the unrefreshed selection.
   */
  private async resolveAppliedProfile(state: ProjectState, slot: WorkbenchComposerProfileSlot, harness: WorkbenchHarness, refresh: boolean) {
    const threadId = slot.kind === "thread" ? slot.threadId : null;
    const latest = async () => {
      const applied = threadId ? await this.options.readLatestTurnProfile?.(threadId, harness) ?? null : null;
      return applied && WorkbenchComposerProfileSelectionSchema.parse(applied);
    };
    if (threadId && this.options.keepsAppliedProfile?.(threadId)) {
      const saved = await this.resolveComposerProfileTarget(state, slot, false);
      return { selection: await latest() ?? (saved?.settings.harness === harness ? saved : null), kept: true };
    }
    const selection = await this.resolveComposerProfileTarget(state, slot, refresh);
    if (!selection || !threadId || selection.settings.harness === harness) return { selection, kept: false };
    return { selection: await latest(), kept: true };
  }

  setComposerProfileTarget(slot: WorkbenchComposerProfileSlot, selection: WorkbenchComposerProfileTargetSelection) {
    slot = { ...slot, projectId: this.canonicalProjectId(slot.projectId) };
    const parsed = WorkbenchComposerProfileSelectionSchema.parse(selection);
    return this.enqueue(`${slot.projectId}:profiles`, async () => {
      return await this.persistComposerProfileTarget(await this.getProject(slot.projectId), slot, parsed);
    });
  }

  prepareComposerProfileTarget(slot: WorkbenchComposerProfileSlot) {
    slot = { ...slot, projectId: this.canonicalProjectId(slot.projectId) };
    const key = `${slot.projectId}:profiles`;
    const pending = this.previousOperation(key);
    return this.enqueue(key, async () => {
      await pending;
      const state = await this.getProject(slot.projectId);
      const selection = await this.resolveComposerProfileTarget(state, slot, true);
      if (!selection) throw new Error("The thread has no available daemon composer profile.");
      if (!selection.settings.model.trim()) throw new Error("The thread has no available daemon composer model.");
      const entry = slot.kind === "thread" ? state.entries.get(getThreadDisplayThreadKey(slot.threadId)) : null;
      return { selection, subagentName: getManagedSubagentName(entry) };
    });
  }

  /**
   * Admit a turn on `harness` with the profile it applies; only a turn that applied the selection saves it back. The profile queue is
   * held only to resolve and to save, never across the native launch, so other profile reads never wait on a provider.
   */
  async withComposerProfileAdmission<Result>(
    slot: WorkbenchThreadProfileSlot,
    harness: WorkbenchHarness,
    admit: (profile: { selection: WorkbenchComposerProfileTargetSelection; subagentName: string | null }) => Promise<{ accepted: boolean; result: Result }>,
    signal: AbortSignal,
    refresh = true,
  ): Promise<{ accepted: boolean; result: Result; profilePersistenceError: string | null }> {
    signal.throwIfAborted();
    const resolved = await this.resolveTurnProfile(slot, harness, refresh);
    signal.throwIfAborted();
    const outcome = await admit({ selection: resolved.selection, subagentName: resolved.subagentName });
    if (!outcome.accepted) return { ...outcome, profilePersistenceError: null };
    return { ...outcome, profilePersistenceError: await this.acceptTurnProfile(slot, resolved) };
  }

  /** The profile a new turn on `harness` applies, from current linked definitions unless `refresh` is off. */
  private resolveTurnProfile(slot: WorkbenchThreadProfileSlot, harness: WorkbenchHarness, refresh: boolean): Promise<WorkbenchTurnProfile> {
    const key = `${slot.projectId}:profiles`;
    const pending = this.previousOperation(key);
    return this.enqueue(key, async () => {
      await pending;
      const state = await this.getProject(slot.projectId);
      const { selection, kept } = await this.resolveAppliedProfile(state, slot, harness, refresh);
      if (!selection) throw new Error("The thread has no available daemon composer profile.");
      if (!selection.settings.model.trim()) throw new Error("The thread has no available daemon composer model.");
      const entry = state.entries.get(getThreadDisplayThreadKey(slot.threadId));
      const saved = entry && entry.entryKind !== "draft" ? entry.profile ?? null : null;
      return { selection, kept, saved, subagentName: getManagedSubagentName(entry) };
    });
  }

  /**
   * Save an accepted turn's applied profile as the thread's selection and record its use. A turn that kept an earlier profile saves
   * nothing, and a selection changed since the turn resolved stays: that newer choice is the next turn's. Returns the failure text, never
   * throws, because native acceptance is irreversible and a failed write must never turn it into an unsent message.
   */
  private acceptTurnProfile(slot: WorkbenchThreadProfileSlot, resolved: WorkbenchTurnProfile): Promise<string | null> {
    const key = `${slot.projectId}:profiles`;
    const pending = this.previousOperation(key);
    return this.enqueue(key, async () => {
      await pending;
      if (resolved.kept) return null;
      const state = await this.getProject(slot.projectId);
      const entry = state.entries.get(getThreadDisplayThreadKey(slot.threadId));
      const changed = entry && entry.entryKind !== "draft" && !areDeeplyEqual(entry.profile ?? null, resolved.saved);
      try {
        const [snapshot, usage] = await Promise.allSettled([
          changed ? Promise.resolve(true) : this.persistComposerProfileTarget(state, slot, resolved.selection),
          this.recordAcceptedSelection(resolved.selection, this.now()),
        ] as const);
        const failures = [
          snapshot.status === "rejected" ? sanitizeError(snapshot.reason)
            : !snapshot.value ? "The accepted turn's composer profile target no longer exists." : null,
          usage.status === "rejected" ? sanitizeError(usage.reason) : null,
        ].filter((message): message is string => message !== null);
        if (failures.length) throw new Error(failures.join(" / "));
        return null;
      } catch (error) {
        const profilePersistenceError = `Turn accepted, but its profile could not be saved: ${sanitizeError(error)}`;
        this.options.log?.({ source: "THREAD", subject: "turn profile save", status: "failed", detail: "turn still accepted", error });
        state.error = profilePersistenceError;
        this.publish(slot.projectId, state);
        return profilePersistenceError;
      }
    });
  }

  private async resolveComposerProfileTarget(state: ProjectState, slot: WorkbenchComposerProfileSlot, refresh = false): Promise<WorkbenchComposerProfileTargetSelection | null> {
    const entry = slot.kind === "thread" ? state.entries.get(getThreadDisplayThreadKey(slot.threadId)) : null;
    const threadProvider = entry && entry.entryKind !== "draft" ? entry.provider : null;
    const draft = slot.kind === "draft" ? state.drafts.get(slot.draftId) : null;
    if (slot.kind === "thread" && (!entry || entry.entryKind === "draft")) return null;
    if (slot.kind === "draft" && !draft) return null;
    let selection = slot.kind === "new-thread" ? state.newThreadProfile
      : slot.kind === "task-slice" ? state.taskSliceProfile
      : draft ? state.draftStore.profileFromDraft(draft)
        : entry && entry.entryKind !== "draft" ? entry.profile
          : null;
    if (refresh && !selection && slot.kind === "thread" && entry?.entryKind === "thread"
      && state.newThreadProfile?.settings.harness === threadProvider) {
      selection = state.newThreadProfile;
    }
    const link = selection?.kind === "profile" ? selection
      : refresh && !selection && entry?.entryKind === "subagent" && entry.profileId
        ? { profileId: entry.profileId, settings: null } : null;
    if (refresh && link) {
      if (!this.options.readComposerProfiles) throw new Error("The daemon composer profile catalogue is unavailable.");
      // A deleted definition, or a linked thread definition whose provider drifted from the saved selection, previews the saved
      // Custom snapshot: editing a profile never moves the threads linked to it onto another provider.
      const savedHarness = link.settings?.harness ?? threadProvider;
      selection = resolveLinkedProfileSelection((await this.options.readComposerProfiles()).profiles, link,
        slot.kind === "thread" && savedHarness ? { harness: savedHarness } : undefined);
    }
    if (!selection || !selection.settings.model.trim()
      && (slot.kind === "thread" || selection.kind !== "custom" || selection.settings.harness !== "opencode")) return null;
    return WorkbenchComposerProfileSelectionSchema.parse(selection);
  }

  private installComposerProfileTarget(state: ProjectState, slot: WorkbenchComposerProfileSlot, selection: WorkbenchComposerProfileTargetSelection) {
    if (slot.kind === "new-thread") {
      state.newThreadProfile = selection;
    } else if (slot.kind === "task-slice") {
      state.taskSliceProfile = selection;
    } else if (slot.kind === "draft") {
      const draft = state.drafts.get(slot.draftId);
      if (!draft) return false;
      const next = {
        ...draft, composerSettings: selection.settings,
        profileId: selection.kind === "profile" ? selection.profileId : null,
      };
      state.drafts.set(slot.draftId, next);
      const entry = state.entries.get(`draft:${slot.draftId}`);
      state.entries.set(`draft:${slot.draftId}`, state.draftStore.projectEntry(next, entry?.entryKind === "draft" ? entry.metadata : undefined));
      state.newThreadProfile = selection;
    } else {
      const key = getThreadDisplayThreadKey(slot.threadId);
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft" || !selection.settings.model.trim()) return false;
      state.entries.set(key, { ...entry, profile: selection });
    }
    return true;
  }

  private persistComposerProfileTarget(state: ProjectState, slot: WorkbenchComposerProfileSlot, selection: WorkbenchComposerProfileTargetSelection) {
    return this.enqueue(`${slot.projectId}:storage:write`, async () => {
      // Stage only profile mutations: other queued writes must never observe an unacknowledged selection.
      const staged = state.stage();
      if (!this.installComposerProfileTarget(staged, slot, selection)) return false;
      await this.writeSelectedState(slot.projectId, staged,
        slot.kind === "thread" ? [getThreadDisplayThreadKey(slot.threadId)]
          : slot.kind === "draft" ? [getThreadDisplayDraftKey(slot.draftId)] : [],
        { profile: slot.kind !== "thread" });
      this.installComposerProfileTarget(state, slot, selection);
      this.publish(slot.projectId, state);
      return true;
    });
  }

  async applyLifecycle(
    projectId: ProjectId,
    threadId: WorkbenchThreadId,
    event: WorkbenchLifecycleEvent,
    providerEntry?: WorkbenchObservedThreadEntry,
    questionnaireMutation?: QuestionnaireStateMutation,
    profile?: WorkbenchComposerProfileSelectionState | null,
    promotedDraftId?: DraftId,
  ) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    const result = await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const beforePublication = new Map(state.entries);
      if (!state.entries.has(key) && providerEntry?.entryKind === "thread" && entryKey(providerEntry) === key) {
        const { workbenchTitle, ...sidebarEntry } = providerEntry;
        state.entries.set(key, parseWorkbenchThreadStateEntry({
          ...sidebarEntry, mcpGeneration: null, providerObserved: true,
          titleHistory: recordThreadTitle([], "", workbenchTitle ?? "", this.now()),
        }));
      }
      const existing = state.entries.get(key);
      if (!existing || existing.entryKind === "draft") return null;
      const role = getWorkbenchLifecycleRole(existing);
      const validatedEvent = event.kind === "inputResolved" && event.answered && (
        role !== "thread"
        || existing.pendingQuestionnaire?.requestKey !== event.requestKey
      ) ? { ...event, answered: undefined } : event;
      const shouldClearQuestionnaire = questionnaireMutation?.kind === "clear"
        && existing.pendingQuestionnaire?.requestKey === questionnaireMutation.requestKey;
      const shouldSetQuestionnaire = questionnaireMutation?.kind === "set"
        && !areDeeplyEqual(existing.pendingQuestionnaire, questionnaireMutation.questionnaire);
      const listened = validatedEvent.kind === "turnCompleted" && role === "thread" && this.listeningThreadKeys.has(key)
        ? { ...validatedEvent, listening: true as const } : validatedEvent;
      const reducedLifecycle = reduceWorkbenchThreadLifecycle(existing.lifecycle, listened, role);
      const keepsQuestionnaire = existing.pendingQuestionnaire && !shouldClearQuestionnaire && questionnaireMutation?.kind !== "set";
      // Acceptance may arrive after the same turn publishes its question. Only a different user-facing turn
      // replaces that wait; a managed subagent's question ends only when its parent's message settles it.
      const lifecycle = keepsQuestionnaire && (
        (reducedLifecycle.kind === "needsAttention" && reducedLifecycle.reason !== "pendingInput")
        || (validatedEvent.kind === "acceptedIntent" && (
          role === "subagent"
          || existing.pendingQuestionnaire?.turnId === validatedEvent.turnId
        ))
      ) ? existing.lifecycle : reducedLifecycle;
      if (
        event.kind !== "acceptedIntent"
        && areDeeplyEqual(existing.lifecycle, lifecycle)
        && !shouldClearQuestionnaire
        && !shouldSetQuestionnaire
      ) return existing;
      // Activity time belongs to admitted thread items; lifecycle transitions never move it.
      const turnOrderAt = this.now();
      const lifecycleEntry = existing.entryKind === "subagent"
        ? { ...existing, lifecycle, ...(event.kind === "acceptedIntent" && profile && !existing.profile ? { profile } : {}) }
        : {
          ...existing,
          lifecycle,
          ...(event.kind === "acceptedIntent" && !existing.profile ? { profile: profile ?? null } : {}),
          ...(event.kind === "acceptedIntent" ? { orderAt: providerEntry?.entryKind === "thread" ? providerEntry.orderAt ?? turnOrderAt : turnOrderAt } : {}),
          ...(event.kind === "acceptedIntent" && providerEntry?.entryKind === "thread" ? {
            title: resolveWorkbenchThreadTitle({ id: threadId, name: existing.title, preview: providerEntry.title }),
          } : {}),
        };
      const next = questionnaireMutation?.kind === "set"
        ? { ...lifecycleEntry, pendingQuestionnaire: questionnaireMutation.questionnaire }
        : shouldClearQuestionnaire
          ? { ...lifecycleEntry, pendingQuestionnaire: null }
          : lifecycleEntry;
      const parsedNext = parseWorkbenchThreadStateEntry({
        ...next,
        titleHistory: recordThreadTitle(existing.titleHistory ?? [], currentThreadTitleName(existing.titleHistory ?? []) ?? "", providerEntry?.workbenchTitle ?? "", this.now()),
      });
      if (parsedNext.entryKind === "draft") throw new Error("Lifecycle transitions cannot produce draft entries.");
      state.entries.set(key, parsedNext);
      await this.persist(projectId, state, [
        ...this.changedEntryKeys(beforePublication, state),
        ...(promotedDraftId ? [getThreadDisplayDraftKey(promotedDraftId)] : []),
      ], { layout: Boolean(promotedDraftId) });
      this.publish(projectId, state, parsedNext);
      if (validatedEvent.kind === "acceptedIntent" || validatedEvent.kind === "userInputDelivered"
        || (validatedEvent.kind === "inputResolved" && validatedEvent.answered)) {
        await this.publishWorkingTransition(existing, parsedNext, validatedEvent.kind === "inputResolved");
      }
      return parsedNext;
    });
    return result;
  }

  private async publishWorkingTransition(before: WorkbenchThreadStateEntry, after: WorkbenchThreadStateEntry, answered = false) {
    if (before.entryKind === "draft" || after.entryKind === "draft" || getWorkbenchLifecycleRole(after) !== "thread"
      || after.lifecycle.kind !== "working") return;
    const previous = before.lifecycle;
    if (previous.kind !== "completed" && !(previous.kind === "needsAttention"
      && (previous.reason === "agentBlocked" || (answered && previous.reason === "pendingInput")))) return;
    try {
      await this.options.publishAgentContext?.(after.threadId, WORKBENCH_THREAD_WORKING_STATUS_MESSAGE);
    } catch {
      // Context failures can quote private context, so the line names the step only.
      this.options.log?.({
        source: "THREAD", subject: `${after.threadId} working-status context`, status: "failed", detail: "status still saved",
      });
    }
  }

  private waitOnQuestionnaire(
    current: WorkbenchThreadLifecycle,
    questionnaire: WorkbenchDurableQuestionnaire,
  ): WorkbenchThreadLifecycle {
    if (current.kind === "needsAttention" && current.reason === "pendingInput"
      && current.requestKey === questionnaire.requestKey) return current;
    const turnId = getWorkbenchLifecycleTurnId(current) ?? questionnaire.turnId;
    return {
      kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false,
      ...(turnId ? { turnId } : {}),
    };
  }

  findPendingSidebarQuestionnaire(threadId: WorkbenchThreadId) {
    for (const [projectId, state] of this.projects) {
      const entry = state.entries.get(getThreadDisplayThreadKey(threadId));
      if (isWorkbenchUserThreadActionable(entry) && entry.pendingQuestionnaire) {
        return { projectId, entry, questionnaire: entry.pendingQuestionnaire };
      }
    }
    return null;
  }

  listPendingQuestionnaires(harness?: WorkbenchHarnessId) {
    return [...this.projects.values()].flatMap(state =>
      [...state.entries.values()].flatMap(entry =>
        isWorkbenchUserThreadActionable(entry)
          && (!harness || entry.provider === harness)
          && entry.pendingQuestionnaire
          ? [{
            harness: entry.provider,
            ...entry.pendingQuestionnaire,
            itemId: entry.pendingQuestionnaire.itemId ?? null,
            threadId: entry.threadId,
            turnId: entry.pendingQuestionnaire.turnId ?? null,
          }]
          : []),
    );
  }

  async getThreadEntry(projectId: ProjectId, threadId: WorkbenchThreadId) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    return this.naturallyOrderedEntries(state).find(entry => entry.entryKind !== "draft" && entry.threadId === threadId) ?? null;
  }

  async getCanonicalThreadEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadStateEntry | null> {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const entry = state.entries.get(getThreadDisplayThreadKey(threadId));
    return entry && entry.entryKind !== "draft" ? entry : null;
  }

  /** `turnId` is the canonical live turn the agent reported from; without one the status lands on the lifecycle's turn. */
  async setAgentStatus(projectId: ProjectId, threadId: WorkbenchThreadId, status: "completed" | "blocked", turnId?: WorkbenchTurnId) {
    projectId = this.canonicalProjectId(projectId);
    const entry = await this.getCanonicalThreadEntry(projectId, threadId);
    if (!entry || entry.entryKind === "draft") throw new Error("The managed thread has no stored thread state.");
    // An answer resumes the agent before its settlement; a status the agent reports meanwhile belongs after it.
    return await this.enqueue(`${projectId}:questionnaire:${getThreadDisplayThreadKey(threadId)}`, async () => {
      const state = await this.getProject(projectId);
      const remote = await this.options.readRemoteSubagents?.(projectId, threadId) ?? [];
      const unsettled = [...[...state.entries.values()].flatMap(child =>
        child.entryKind === "subagent" && child.parentThreadId === threadId && !child.lifecycle.settled ? [child.name] : []),
      ...remote.map(child => child.name)];
      if (unsettled.length) {
        throw new Error(`Cannot mark task ${status}: unsettled subagents: ${unsettled.join(", ")}. Use \`wb subagent list\`, then \`wb subagent settle\` once each child is completed or stopped.`);
      }
      const next = await this.applyLifecycle(projectId, threadId, { kind: "agentStatus", status, ...(turnId ? { turnId } : {}) });
      if (!next || !("agent" in next.lifecycle) || next.lifecycle.agent?.agentStatus !== status) {
        throw new Error("The thread status was not applied.");
      }
      return next;
    });
  }

  async setPendingQuestionnaire(projectId: ProjectId, threadId: WorkbenchThreadId, questionnaire: WorkbenchDurableQuestionnaire) {
    projectId = this.canonicalProjectId(projectId);
    const entry = await this.getCanonicalThreadEntry(projectId, threadId);
    if (!entry || entry.entryKind === "draft") throw new Error("The questionnaire thread has no stored thread state.");
    const next = await this.applyLifecycle(projectId, threadId,
      { kind: "pendingInput", requestKey: questionnaire.requestKey }, undefined, { kind: "set", questionnaire });
    if (!next) throw new Error("The questionnaire could not be stored.");
    return next;
  }

  async clearPendingQuestionnaire(projectId: ProjectId, threadId: WorkbenchThreadId, requestKey: string, answered?: true) {
    projectId = this.canonicalProjectId(projectId);
    const entry = await this.getCanonicalThreadEntry(projectId, threadId);
    if (!entry || entry.entryKind === "draft") throw new Error("The questionnaire thread has no stored thread state.");
    return this.applyLifecycle(projectId, threadId,
      { kind: "inputResolved", requestKey, ...(answered ? { answered } : {}) }, undefined, { kind: "clear", requestKey });
  }

  async resolvePendingQuestionnaire<TDelivery>(
    input: {
      projectId: ProjectId;
      requestKey: string;
      resolvedAt: number;
      response: WorkbenchUserInputResponse;
      threadId: WorkbenchThreadId;
      /** The personal agent thread answering for the user. */
      delegate?: ThreadDelegate;
    },
    deliver: (context: {
      lifecycle: WorkbenchThreadLifecycle;
      questionnaire: WorkbenchDurableQuestionnaire;
    }) => Promise<{
      delivery: TDelivery;
      insertAfterItemId: string | null;
      insertAfterItemIndex: number | null;
      turnId: WorkbenchTurnId;
    }>,
    mark: (phase: string) => void = () => undefined,
  ) {
    input = { ...input, projectId: this.canonicalProjectId(input.projectId) };
    const state = await this.getProject(input.projectId);
    mark("state");
    const key = getThreadDisplayThreadKey(input.threadId);
    const candidate = state.entries.get(key);
    const questionnaire = candidate?.entryKind !== "draft" ? candidate?.pendingQuestionnaire : null;
    if (!questionnaire || questionnaire.requestKey !== input.requestKey) return null;
    const matches = (question: WorkbenchDurableQuestionnaire | null | undefined) => (
      question?.requestKey === questionnaire.requestKey && question.itemId === questionnaire.itemId
    );
    const mutationKey = `${input.projectId}:thread:${key}`;
    return await this.enqueue(`${input.projectId}:questionnaire:${key}`, async () => {
      const context = await this.enqueue(mutationKey, async () => {
        const current = state.entries.get(key);
        if (!current || current.entryKind === "draft" || !matches(current.pendingQuestionnaire)) return null;
        return { lifecycle: current.lifecycle, questionnaire };
      });
      mark("queue");
      if (!context) return null;
      // Admission mutates this thread's MCP state. Never hold its mutation queue
      // across delivery, or the global Codex command queue deadlocks behind it.
      const accepted = await deliver(context);
      const historyEntry: WorkbenchQuestionnaireHistoryEntryState = {
        ...questionnaire,
        insertAfterItemId: accepted.insertAfterItemId,
        insertAfterItemIndex: accepted.insertAfterItemIndex,
        resolvedAt: input.resolvedAt,
        response: input.response,
        threadId: input.threadId,
        turnId: accepted.turnId,
        ...input.delegate ? { delegate: input.delegate } : {},
      };
      return await this.enqueue(mutationKey, async () => {
        mark("settle-queue");
        const current = state.entries.get(key);
        if (!current || current.entryKind === "draft") {
          throw new Error("The questionnaire response was delivered but its thread was removed before settlement.");
        }
        const clearsPendingQuestionnaire = matches(current.pendingQuestionnaire);
        const lifecycle = clearsPendingQuestionnaire && areDeeplyEqual(current.lifecycle, context.lifecycle)
          ? reduceWorkbenchThreadLifecycle(
            reduceWorkbenchThreadLifecycle(current.lifecycle, {
              kind: "inputResolved",
              requestKey: questionnaire.requestKey,
            }),
            { kind: "acceptedIntent", turnId: accepted.turnId },
          )
          : current.lifecycle;
        const next = parseWorkbenchThreadStateEntry({
          ...current,
          lifecycle,
          pendingQuestionnaire: clearsPendingQuestionnaire ? null : current.pendingQuestionnaire,
        });
        if (next.entryKind === "draft") throw new Error("Questionnaire completion cannot produce a draft entry.");
        state.entries.set(key, next);
        await this.persist(input.projectId, state, [key]);
        mark("persist");
        this.publish(input.projectId, state, next);
        await this.publishWorkingTransition(current, next, true);
        mark("working-transition");
        return { delivery: accepted.delivery, historyEntry };
      });
    });
  }

  async getRevision(projectId: ProjectId) {
    projectId = this.canonicalProjectId(projectId);
    return (await this.getProject(projectId)).revision;
  }

  async observeLifecycleInProject(projectId: ProjectId, threadId: WorkbenchThreadId, event: WorkbenchObservedLifecycleEvent) {
    projectId = this.canonicalProjectId(projectId);
    await this.getProject(projectId);
    return this.observeLifecycle(threadId, event, projectId);
  }

  async observeLifecycle(threadId: WorkbenchThreadId, event: WorkbenchObservedLifecycleEvent, selectedProjectId?: ProjectId) {
    if (selectedProjectId) selectedProjectId = this.canonicalProjectId(selectedProjectId);
    const key = getThreadDisplayThreadKey(threadId);
    const projectIds = [...this.projects.entries()].filter(([id, state]) => (!selectedProjectId || id === selectedProjectId) && state.entries.has(key)).map(([projectId]) => projectId);
    let lifecycle: WorkbenchThreadLifecycle | null = null;
    for (const projectId of projectIds) {
      const entry = this.projects.get(projectId)?.entries.get(key);
      if (!entry || entry.entryKind === "draft") continue;
      let exactEvent: WorkbenchLifecycleEvent | null = event as WorkbenchLifecycleEvent;
      if (event.kind === "pendingInput") {
        const turnId = event.turnId ?? getWorkbenchLifecycleTurnId(entry.lifecycle);
        exactEvent = turnId ? { kind: "pendingInput", requestKey: event.requestKey, turnId } : null;
      } else if (event.kind === "inputResolved") {
        const pending = entry.pendingQuestionnaire?.requestKey === event.requestKey ? entry.pendingQuestionnaire : null;
        exactEvent = entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput" && entry.lifecycle.requestKey === event.requestKey
          ? { ...event, turnId: entry.lifecycle.turnId }
          : event.answered && pending && isWorkbenchFamilyRoot(entry)
          ? { ...event, ...(pending.turnId ? { turnId: pending.turnId } : {}) }
          : null;
      }
      const questionnaireMutation = event.kind === "pendingInput" && event.questionnaire
        ? { kind: "set" as const, questionnaire: event.questionnaire }
        : event.kind === "inputResolved"
          ? { kind: "clear" as const, requestKey: event.requestKey }
          : undefined;
      if (exactEvent) {
        const next = await this.applyLifecycle(projectId, threadId, exactEvent, undefined, questionnaireMutation);
        if (next) lifecycle = next.lifecycle;
      } else if (questionnaireMutation) {
        const next = await this.updateQuestionnaireState(projectId, threadId, questionnaireMutation);
        if (next) lifecycle = next.lifecycle;
      }
    }
    return lifecycle;
  }

  private async updateQuestionnaireState(
    projectId: ProjectId,
    threadId: WorkbenchThreadId,
    mutation: QuestionnaireStateMutation,
  ) {
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const existing = state.entries.get(key);
      if (!existing || existing.entryKind === "draft") return null;
      const shouldClear = mutation.kind === "clear" && existing.pendingQuestionnaire?.requestKey === mutation.requestKey;
      const next = parseWorkbenchThreadStateEntry({
        ...existing,
        // Storing a question without an owning turn must still assert the wait that recovery reads.
        ...(mutation.kind === "set"
          ? { pendingQuestionnaire: mutation.questionnaire, lifecycle: this.waitOnQuestionnaire(existing.lifecycle, mutation.questionnaire) }
          : shouldClear ? { pendingQuestionnaire: null } : {}),
      });
      if (next.entryKind === "draft" || areDeeplyEqual(existing, next)) return existing;
      state.entries.set(key, next);
      await this.persist(projectId, state, [key]);
      this.publish(projectId, state, next);
      return next;
    });
  }

  /** A turn start orders the sidebar thread; it is not activity, which only admitted items record. */
  async observeTurnStarted(threadId: WorkbenchThreadId, turnStartedAt: number | null, selectedProjectId?: ProjectId) {
    if (selectedProjectId) selectedProjectId = this.canonicalProjectId(selectedProjectId);
    if (selectedProjectId) await this.getProject(selectedProjectId);
    const key = getThreadDisplayThreadKey(threadId);
    for (const [projectId, state] of this.projects) {
      if (selectedProjectId && selectedProjectId !== projectId || !state.entries.has(key)) continue;
      await this.enqueue(`${projectId}:thread:${key}`, async () => {
        const entry = state.entries.get(key);
        if (!entry || entry.entryKind !== "thread") return;
        const orderAt = turnStartedAt ?? this.now();
        if (entry.orderAt === orderAt) return;
        const next = parseWorkbenchThreadStateEntry({ ...entry, orderAt });
        state.entries.set(key, next);
        await this.persist(projectId, state, [key]);
        this.publish(projectId, state, next);
      });
    }
  }

  /** The canonical transcript admitted new thread items; activity only moves forward, and items in a live provider turn prove it runs. */
  async observeItemActivity(projectId: ProjectId, threadId: WorkbenchThreadId, activityAt: number, liveTurnIds: readonly WorkbenchTurnId[] = []) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft" || entry.activityAt >= activityAt) return;
      const next = parseWorkbenchThreadStateEntry({ ...entry, activityAt });
      state.entries.set(key, next);
      await this.persist(projectId, state, [key]);
      this.publish(projectId, state, next);
    });
    const liveTurnId = liveTurnIds.at(-1);
    if (liveTurnId) await this.applyLifecycle(projectId, threadId, { kind: "providerTurnActive", turnId: liveTurnId });
  }

  async observeDisplayLabel(threadId: WorkbenchThreadId, label: string, selectedProjectId?: ProjectId) {
    const key = getThreadDisplayThreadKey(threadId);
    const projects = selectedProjectId
      ? [[this.canonicalProjectId(selectedProjectId), await this.getProject(this.canonicalProjectId(selectedProjectId))] as const]
      : [...this.projects];
    for (const [projectId, state] of projects) {
      if (!state.entries.has(key)) continue;
      await this.enqueue(`${projectId}:thread:${key}`, async () => {
        const entry = state.entries.get(key);
        if (!entry || entry.entryKind === "draft") return;
        // A recorded explicit title owns display, so a provider label can never cover it.
        if (currentThreadTitleName(entry.titleHistory ?? [])) return;
        const title = resolveWorkbenchThreadTitle({ id: threadId, name: label, preview: entry.title });
        if (entry.title === title) return;
        state.entries.set(key, parseWorkbenchThreadStateEntry({ ...entry, title }));
        await this.persist(projectId, state, [key]);
        this.publish(projectId, state, state.entries.get(key));
      });
    }
  }

  async setTitle(projectId: ProjectId, threadId: WorkbenchThreadId, title: string) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => await this.setTitleOwned(projectId, state, key, title));
  }

  async claimAgentName(projectId: ProjectId, threadId: WorkbenchThreadId, candidates: readonly string[], currentName: string | null) {
    const claimAgentName = this.options.claimAgentName;
    if (!claimAgentName) throw new Error("Agent naming is unavailable.");
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const claim = await claimAgentName(threadId, candidates, this.now(), currentName);
      const entry = state.entries.get(key);
      if ((claim.kind === "named" || claim.kind === "kept") && entry && entry.entryKind !== "draft" && entry.name !== claim.name) {
        state.entries.set(key, parseWorkbenchThreadStateEntry({ ...entry, name: claim.name }));
        await this.persist(projectId, state, [key]);
        this.publish(projectId, state, state.entries.get(key));
      }
      return claim;
    });
  }

  private async renameThread(request: Extract<WorkbenchThreadStateRequest, { method: "workbench/thread-state/title/set" }>) {
    const renameThread = this.options.renameThread;
    if (!renameThread) throw new Error("Thread title mutation is unavailable.");
    const state = await this.getProject(request.projectId);
    const key = getThreadDisplayThreadKey(request.threadId);
    return await this.enqueue(`${request.projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft") throw new Error("The thread is not available in the observed project.");
      const title = await renameThread(request.projectId, request.threadId, request.title);
      const renamed = await this.setTitleOwned(request.projectId, state, key, title);
      if (!renamed) throw new Error("The renamed thread is no longer available in the observed project.");
      return { threadId: request.threadId, ok: true as const, title };
    });
  }

  private async setTitleOwned(projectId: ProjectId, state: ProjectState, key: string, title: string) {
    const result = state.recordStore.setTitle(key, title, this.now());
    if (!result) return null;
    if (!result.changed) return result.next;
    await this.persist(projectId, state, [key]);
    this.publish(projectId, state, state.entries.get(key));
    return result.next;
  }

  private async dismissTitle(request: Extract<WorkbenchThreadStateRequest, { method: "workbench/thread-state/title/dismiss" }>) {
    const state = await this.getProject(request.projectId);
    const key = getThreadDisplayThreadKey(request.threadId);
    return await this.enqueue(`${request.projectId}:thread:${key}`, async () => {
      const result = state.recordStore.dismissTitle(key, request.title);
      if (!result) throw new Error("The thread is not available in the observed project.");
      if (result.changed) {
        await this.persist(request.projectId, state, [key]);
        this.publish(request.projectId, state, state.entries.get(key));
      }
      return { accepted: result.accepted };
    });
  }

  async getSnapshot(projectId: ProjectId) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    return this.snapshot(projectId, state);
  }

  async getThreadClaimContext(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadClaimContext | null> {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    const entry = state.entries.get(key);
    // Every lifecycle change lands here before it persists, so a resident entry is never behind storage. Claim checks run
    // on each arc command, so only an entry missing here reads (and decodes) the whole stored project.
    if (entry && entry.entryKind !== "draft") {
      return { lifecycle: entry.lifecycle, parentThreadId: entry.entryKind === "subagent" ? entry.parentThreadId : null, title: entry.title };
    }
    const stored = await this.loadProjectStorage(projectId);
    const storedEntry = stored.records.find((candidate) => candidate.threadId === threadId);
    if (!storedEntry?.lifecycle) return null;
    return {
      lifecycle: storedEntry.lifecycle,
      parentThreadId: storedEntry.entryKind === "subagent" ? storedEntry.parentThreadId : null,
      title: entry?.title ?? storedEntry.title.trim(),
    };
  }

  /** The project's unsettled top-level threads and subagents, whether or not they have a Git arc. */
  async listUnsettledThreads(projectId: ProjectId): Promise<WorkbenchUnsettledThread[]> {
    const state = await this.getProject(projectId);
    return [...state.entries.values()].flatMap(entry => entry.entryKind === "draft" || entry.lifecycle.settled ? [] : [{
      parentThreadId: entry.entryKind === "subagent" ? entry.parentThreadId : null, threadId: entry.threadId, title: entry.title,
    }]);
  }

  async publishGitArcAcceptance(
    projectId: ProjectId,
    threadId: WorkbenchThreadId,
    acceptance: NonNullable<WorkbenchGitArcLifecycleState["acceptance"]>,
  ) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft" || !entry.gitArc) {
        throw new Error("The thread Git arc is not available for acceptance progress publication.");
      }
      const current = entry.gitArc.acceptance;
      if (
        current?.landingId === acceptance.landingId
        && current.queuedIds.length === acceptance.queuedIds.length
        && current.queuedIds.every((proposalId, index) => proposalId === acceptance.queuedIds[index])
      ) {
        return entry;
      }
      const next = parseWorkbenchThreadStateEntry({
        ...entry,
        gitArc: {
          ...entry.gitArc,
          acceptance: { landingId: acceptance.landingId, queuedIds: [...acceptance.queuedIds] },
        },
      });
      state.entries.set(key, next);
      this.publish(projectId, state, next);
      return next;
    });
  }

  async refreshGitArcState(projectId: ProjectId, threadId: WorkbenchThreadId) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    const result = await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft") return null;
      const [resolvedGitArc, gitArcPlan] = await Promise.all([
        this.options.resolveGitArc(projectId, threadId),
        this.options.resolveGitArcPlan(projectId, threadId),
      ]);
      const gitArc = resolvedGitArc === undefined ? entry.gitArc : normalizeResolvedGitArc(resolvedGitArc);
      const next = parseWorkbenchThreadStateEntry({ ...entry, gitArc, gitArcPlan });
      if (next.entryKind === "draft") return null;
      if (areDeeplyEqual(entry, next)) return next;
      state.entries.set(key, next);
      await this.persist(projectId, state, [key]);
      this.publish(projectId, state, next);
      return next;
    });
    return result;
  }

  async dispose() {
    this.active = false;
    this.projectSubscribers.clear();
    this.waitingByThreadKey.clear();
    this.listeningThreadKeys.clear();
    this.waitingVersion++;
    for (const state of this.projects.values()) {
      state.generation += 1;
      state.abort?.abort();
    }
    await this.archives.dispose();
    while (this.persistenceWrites.size) await Promise.allSettled([...this.persistenceWrites]);
  }

  private assertActive() {
    if (!this.active) throw this.retiredError;
  }

  async recordAcceptedSelection(selection: WorkbenchComposerProfileTargetSelection, at: number) {
    const results = await Promise.allSettled([
      selection.settings.model ? this.options.recordComposerModelUsage?.(
        selection.settings.harness, selection.settings.model, at,
      ) : undefined,
      selection.kind === "profile" ? this.options.recordComposerProfileUsage?.(selection.profileId, at) : undefined,
    ]);
    const failures = results.flatMap(result => result.status === "rejected" ? [sanitizeError(result.reason)] : []);
    if (failures.length) throw new Error(failures.join(" / "));
  }

  subscribeProjects(listener: (projectId: ProjectId) => void) {
    this.assertActive();
    this.projectSubscribers.add(listener);
    return () => { this.projectSubscribers.delete(listener); };
  }

  peekProject(projectId: ProjectId) {
    this.assertActive();
    projectId = this.canonicalProjectId(projectId);
    const state = this.projects.get(projectId);
    return state ? this.snapshot(projectId, state) : null;
  }

  async readProject(projectId: ProjectId) {
    projectId = this.canonicalProjectId(projectId);
    return this.snapshot(projectId, await this.getProject(projectId));
  }

  peekProjectSummary(projectId: ProjectId) {
    this.assertActive();
    projectId = this.canonicalProjectId(projectId);
    const state = this.projects.get(projectId);
    return state ? createWorkbenchProjectThreadSummary(projectId, this.naturallyOrderedEntries(state), state.revision) : null;
  }

  private async readPersistence<T>(read: () => Promise<T>) {
    this.assertActive();
    const value = await read();
    this.assertActive();
    return value;
  }

  private async writePersistence(write: () => Promise<void>) {
    this.assertActive();
    const operation = write();
    this.persistenceWrites.add(operation);
    try { await operation; }
    finally { this.persistenceWrites.delete(operation); }
  }

  private async getProject(projectId: ProjectId) {
    projectId = this.canonicalProjectId(projectId);
    this.assertActive();
    const current = this.projects.get(projectId);
    if (current) return current;
    await this.enqueue(`${projectId}:project:load`, async () => {
      if (this.projects.has(projectId)) return;
      const stored = await this.loadProjectStorage(projectId);
      this.assertActive();
      const { drafts, entries } = this.storedEntries(stored);
      const state = new WorkbenchProjectThreadState({
        displayOrder: stored.displayOrder ?? {},
        drafts,
        entries,
        newThreadProfile: stored.newThreadProfile,
        taskSliceProfile: stored.taskSliceProfile ?? null,
      });
      const originalEntries = new Map(state.entries);
      const repairedSettlementTimestamps = this.synchronizeSettlementTimestamps(state, { loaded: true });
      this.projects.set(projectId, state);
      if (repairedSettlementTimestamps) {
        const changed = [...this.changedEntryKeys(originalEntries, state)];
        this.logBulkRewrite(projectId, "loaded settlement timestamps", originalEntries, state, changed);
        await this.persist(projectId, state, changed);
      }
      this.archives.reschedule();
      setTimeout(() => {
        if (this.active) void this.reconcile(projectId, state);
      }, 0);
    });
    const loaded = this.projects.get(projectId);
    if (!loaded) throw new Error(`Project state failed to load: ${projectId}`);
    return loaded;
  }

  private storedEntries(stored: StoredProjectState) {
    const drafts = new Map<string, WorkbenchThreadDraft>();
    const entries = new Map<string, WorkbenchThreadStateEntry>();
    for (const storedDraft of stored.drafts) {
      const { pinned, snoozed, ...draft } = storedDraft;
      drafts.set(draft.draftId, draft);
      entries.set(`draft:${draft.draftId}`, projectWorkbenchThreadDraft(draft, {
        archived: false,
        pinned: pinned === true,
        snoozed: snoozed === true,
      }));
    }
    for (const record of stored.records) {
      entries.set(entryKey(record), record);
    }
    return { drafts, entries };
  }

  /**
   * Follows a project merge that moved `sourceId`'s threads to `targetId` in storage: the source's cached state retires
   * (its id now aliases the target), and a loaded target admits the moved entries; an unloaded target reads them on load.
   */
  async absorbMergedProject(sourceId: ProjectId, targetId: ProjectId) {
    this.assertActive();
    const source = this.projects.get(sourceId);
    if (source) {
      source.generation += 1;
      source.abort?.abort();
      this.projects.delete(sourceId);
    }
    if (!this.projects.has(targetId)) return;
    await this.enqueue(`${targetId}:project:load`, async () => {
      const target = this.projects.get(targetId);
      if (!target) return;
      const { drafts, entries } = this.storedEntries(await this.loadProjectStorage(targetId));
      this.assertActive();
      if (!target.admitStored(drafts, entries)) return;
      this.archives.reschedule();
      this.publish(targetId, target);
    });
  }

  /** Accepted proposal ids each thread already holds in permanent commit history; unknown ids have none. */
  async readDurableProposalIds(threadIds: readonly string[]): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const known = threadIds.flatMap(threadId => {
      const parsed = WorkbenchThreadIdSchema.safeParse(threadId);
      return parsed.success ? [parsed.data] : [];
    });
    if (!known.length) return new Map();
    return new Map((await this.options.threadStateStore.readGitCommits(known))
      .map(({ commits, threadId }) => [threadId, new Set(commits.map(({ sourceProposalId }) => sourceProposalId))]));
  }

  /**
   * Durable commit history lives only in SQL: an observed thread family counts its own here, and nothing else holds it.
   * Entries carry the count and a revision; `readGitCommitRefs` and `readGitCommitDetails` serve views that open the
   * history. Commits stored before times were recorded are handed to the backfill, which never delays this read.
   */
  private async withGitCommits(projectId: ProjectId, state: ProjectState, entries: readonly WorkbenchThreadSidebarEntry[]) {
    const threadIds = entries.flatMap(entry => entry.entryKind === "draft" ? [] : [entry.threadId]);
    const history = new Map((await this.options.threadStateStore.readGitCommitRefs(threadIds)).map(({ commits, threadId }) => [threadId, commits]));
    if (!history.size) return [...entries];
    for (const [threadId, commits] of history) this.backfillGitCommitTimes(projectId, state, threadId, commits);
    return entries.map(entry => {
      if (entry.entryKind === "draft") return entry;
      const refs = history.get(entry.threadId);
      return refs ? { ...entry, gitCommitHistory: getWorkbenchThreadGitCommitHistory(refs, entry.gitArc?.proposals ?? []) } : entry;
    });
  }

  /** One thread's recorded accepted-commit refs in history order, for a view grouping its whole history. */
  async readGitCommitRefs(threadId: WorkbenchThreadId) {
    const [history] = await this.options.threadStateStore.readGitCommitRefs([threadId]);
    return history?.commits ?? [];
  }

  /** Full commits for the requested keys of one thread's accepted history; unknown keys are left out. */
  async readGitCommitDetails(threadId: WorkbenchThreadId, keys: readonly Pick<WorkbenchThreadGitCommit, "commitSha" | "rootId">[]) {
    const wanted = new Set(keys.map(workbenchThreadGitCommitKey));
    const [history] = await this.options.threadStateStore.readGitCommits([threadId]);
    return (history?.commits ?? []).filter(commit => wanted.has(workbenchThreadGitCommitKey(commit)));
  }

  /**
   * Learns times for one observed thread's untimed commits from Git, attempted once per process, through one serial
   * chain in bounded chunks; commits Git cannot find stay untimed.
   */
  private backfillGitCommitTimes(projectId: ProjectId, state: ProjectState, threadId: WorkbenchThreadId, commits: readonly WorkbenchThreadGitCommitRef[]) {
    const read = this.options.readGitCommitTimes;
    const untimed = commits.filter(commit => !commit.committedAt);
    if (!read || !untimed.length || this.gitCommitTimeAttempts.has(threadId)) return;
    this.gitCommitTimeAttempts.add(threadId);
    const chunkSize = WorkbenchThreadStateController.GIT_COMMIT_TIME_CHUNK;
    this.gitCommitTimeBackfill = this.gitCommitTimeBackfill.then(async () => {
      const times = new Map<string, string>();
      try {
        for (let offset = 0; offset < untimed.length; offset += chunkSize) {
          // Hand the event loop back before every chunk, including the first, so the observation is served first.
          await new Promise(resolve => setImmediate(resolve));
          if (!this.active) return;
          const requests = [...Map.groupBy(untimed.slice(offset, offset + chunkSize), commit => commit.rootId)]
            .map(([rootId, chunk]) => ({ commitShas: chunk.map(({ commitSha }) => commitSha), rootId }));
          for (const [commitKey, committedAt] of await read(projectId, requests)) times.set(commitKey, committedAt);
        }
        if (!times.size || !this.active) return;
        await this.options.threadStateStore.recordGitCommitTimes(threadId, untimed.flatMap(({ commitSha, rootId }) => {
          const committedAt = times.get(`${rootId}\0${commitSha}`);
          return committedAt ? [{ commitSha, committedAt, rootId }] : [];
        }));
        // Observations still watching this project re-read the corrected history; nothing is sent otherwise.
        if (this.active) this.publish(projectId, state);
      } catch (error) {
        this.options.log?.({ source: "THREAD", subject: `${threadId} commit time backfill`, status: "failed", detail: `project ${projectId}`, error });
      }
    });
  }

  private loadProjectStorage(projectId: ProjectId) {
    return this.enqueue(`${projectId}:storage:read`, async (): Promise<StoredProjectState> => {
      const stored = await this.options.threadStateStore.readProject(projectId);
      const decoded = this.decodeStoredProjectState(
        (stored ?? { drafts: [], newThreadProfile: null, records: [], version: 4 }) as Partial<StoredProjectState | StoredProjectStateV3 | StoredProjectStateV2 | StoredProjectStateV1>,
        projectId,
      );
      const histories = new Map((await this.options.threadStateStore.readTitleHistories(projectId))
        .map((history) => [history.threadId, history.titles]));
      const records = decoded.records.map((record) => ({
        ...record,
        titleHistory: histories.get(record.threadId) ?? [],
      }));
      // A full project rewrite holds the database writer, so it should only follow a real repair; name what forced it.
      const difference = stored === null ? "missing" : firstDeepDifference(stored, decoded);
      if (difference !== null) {
        if (stored !== null) {
          this.options.log?.({
            source: "THREAD", subject: `project ${projectId} stored state`, status: "repaired", detail: `first difference at ${sanitizeLogValue(difference)}`,
          });
        }
        await this.options.threadStateStore.writeProject(projectId, decoded, records.map((record) => ({
          threadId: record.threadId, titles: record.titleHistory,
        })));
      }
      return { ...decoded, records };
    });
  }

  async getProjectThreadSummary(projectId: ProjectId) {
    projectId = this.canonicalProjectId(projectId);
    const state = this.projects.get(projectId);
    if (state) {
      return createWorkbenchProjectThreadSummary(projectId, this.naturallyOrderedEntries(state), state.revision);
    }
    return this.options.threadStateStore.readNavigationSummary(projectId);
  }

  private selectThreadContext(projectId: ProjectId, target: WorkbenchThreadTarget, state: ProjectState, requirePinned: boolean) {
    if (!target || target.kind === "new") return null;
    const entries = this.naturallyOrderedEntries(state);
    if (target.kind === "draft") {
      const draft = entries.find((entry) => (
        entry.entryKind === "draft"
        && entry.draft.draftId === target.draftId
        && (!requirePinned || getThreadSidebarGroup(entry) === "pinned")
      ));
      return draft ? { entries: [draft], projectId, target } : null;
    }

    const rootThreadId = target.kind === "subagent" ? target.parentThreadId : target.threadId;
    const root = entries.find((entry) => (
      isWorkbenchFamilyRoot(entry)
      && entry.threadId === rootThreadId
      && (!requirePinned || getThreadSidebarGroup(entry) === "pinned")
    ));
    if (!root || root.entryKind === "draft") return null;
    const subagents = entries.filter((entry) => (
      entry.entryKind === "subagent"
      && entry.parentThreadId === root.threadId
    ));
    if (target.kind === "subagent") {
      const selectedSubagent = subagents.find((entry) => (
        entry.entryKind === "subagent"
        && entry.threadId === target.threadId
      ));
      if (!selectedSubagent || selectedSubagent.entryKind !== "subagent") return null;
    }
    return { entries: [root, ...subagents], projectId, target };
  }

  /**
   * `settledSince` leaves out settled subagents last active before it, except the focused one (an open subagent tab);
   * the snapshot counts the ones it left out.
   */
  async readWorkspaceThread(
    request: Pick<WorkbenchThreadObservationSnapshot, "projectId" | "subscriptionId" | "target"> & { settledSince?: number; focusThreadId?: string },
  ): Promise<WorkbenchThreadObservationSnapshot> {
    request = { ...request, projectId: this.canonicalProjectId(request.projectId) };
    const state = await this.getProject(request.projectId);
    const context = this.selectThreadContext(request.projectId, request.target.kind === "subagent"
      ? { kind: "provider", threadId: request.target.parentThreadId }
      : request.target, state, false);
    const targetId = request.target.kind === "subagent" ? request.target.threadId : request.focusThreadId ?? null;
    const since = request.settledSince;
    const rootThreadId = context?.target.kind === "provider" ? context.target.threadId : null;
    const family = context?.entries.filter(entry => since === undefined || entry.entryKind !== "subagent" || !entry.lifecycle.settled
      || entry.activityAt >= since || entry.threadId === targetId || entry.threadId === rootThreadId) ?? [];
    const olderSettledSubagents = (context?.entries.length ?? 0) - family.length;
    const entries = context ? await this.withGitCommits(request.projectId, state, family) : [];
    const root = entries.find((entry): entry is Exclude<typeof entry, { entryKind: "draft" }> => entry.entryKind !== "draft" && entry.threadId === rootThreadId);
    const remoteSubagents = root && this.options.readRemoteSubagents
      ? (await this.options.readRemoteSubagents(request.projectId, root.threadId)).map(({ daemonId, threadId }) => ({ daemonId, threadId }))
      : [];
    return {
      ...(root ? { claimIntersections: projectWorkbenchThreadClaimIntersections(this.naturallyOrderedEntries(state), root.threadId) } : {}),
      entries,
      ...(olderSettledSubagents ? { olderSettledSubagents } : {}),
      ...(remoteSubagents.length ? { remoteSubagents } : {}),
      error: context ? null : state.error?.slice(0, 500) ?? null,
      freshness: context ? "fresh" : state.freshness,
      projectId: request.projectId,
      revision: state.revision,
      subscriptionId: request.subscriptionId,
      target: context?.target.kind === "provider" ? context.target : request.target,
      updateKind: "threadObservation",
      version: 2,
    };
  }

  private decodeStoredProjectState(stored: Partial<StoredProjectState | StoredProjectStateV3 | StoredProjectStateV2 | StoredProjectStateV1>, projectId: ProjectId): StoredProjectState {
    const records = (stored.version === 3 || stored.version === 4) && Array.isArray(stored.records)
      ? stored.records.map((entry) => {
        const parsed = conformStoredWorkbenchThreadStateRecord(entry, projectId);
        if (!parsed.success) throw new Error("Stored thread state contains a provider record without a recoverable identity.");
        this.logStorageRepairs(projectId, entryKey(parsed.data), parsed.repairedPaths);
        return parsed.data;
      })
      : "threads" in stored && Array.isArray(stored.threads)
        ? stored.threads.map((entry) => {
          const parsed = recordFromStoredMetadata(entry, projectId);
          if (!parsed.success) throw new Error("Legacy thread state contains a provider record without a recoverable identity.");
          this.logStorageRepairs(projectId, entryKey(parsed.data), parsed.repairedPaths);
          return parsed.data;
        })
        : [];
    const drafts = Array.isArray(stored.drafts)
      ? stored.drafts.map((entry) => {
        const parsed = conformStoredWorkbenchThreadDraft(entry, projectId);
        if (!parsed.success) throw new Error("Stored thread state contains a draft without a recoverable identity.");
        this.logStorageRepairs(projectId, `draft:${parsed.draft.draftId}`, parsed.repairedPaths);
        return { ...parsed.draft, pinned: parsed.metadata.pinned, snoozed: parsed.metadata.snoozed };
      })
      : [];
    const storedNewThreadProfile = "newThreadProfile" in stored
      ? readComposerProfileSelection(stored.newThreadProfile)
      : null;
    const latestDraft = [...drafts].sort((left, right) => right.updatedAt - left.updatedAt)[0];
    return {
      // Storage always reads a layout back, empty included, so keeping it lets an unchanged project round-trip unrewritten.
      ...("displayOrder" in stored ? { displayOrder: normalizeWorkbenchThreadDisplayOrder(stored.displayOrder) } : {}),
      drafts,
      newThreadProfile: storedNewThreadProfile
        ?? (latestDraft ? workbenchComposerProfileFromDraft(latestDraft) : null),
      // Storage always reads the slot back, empty included, so an unchanged project round-trips unrewritten.
      ...("taskSliceProfile" in stored
        ? { taskSliceProfile: stored.taskSliceProfile ? readComposerProfileSelection(stored.taskSliceProfile) : null } : {}),
      records,
      version: 4,
    };
  }

  private naturalOrder(state: ProjectState): NaturalOrder {
    const cached = this.naturalOrders.get(state);
    if (cached?.entriesVersion === state.entriesVersion && cached.waitingVersion === this.waitingVersion) return cached;
    const entries = [...state.entries.values()].flatMap((entry): WorkbenchThreadSidebarEntry[] => {
      const projected = projectWorkbenchThreadStateEntry(entry);
      if (!projected || projected.entryKind === "draft") return projected ? [projected] : [];
      const key = entryKey(projected);
      const listening = projected.entryKind === "thread" && this.listeningThreadKeys.has(key);
      // A long wait inside a turn says more than listening; idle, a listening thread waits for its next event unless its events are held.
      const waitingFor = this.waitingByThreadKey.get(key)
        ?? (listening && !isWorkbenchThreadStatusProviderOwned(projected.lifecycle) && !WorkbenchThreadEventHold.of(projected.lifecycle)
          ? "events" : undefined);
      return [{ ...projected, ...waitingFor ? { waitingFor } : {}, ...listening ? { listening: true as const } : {} }];
    });
    const order: NaturalOrder = {
      entriesVersion: state.entriesVersion,
      waitingVersion: this.waitingVersion,
      ordered: sortThreadSidebarEntries(entries).filter((entry) => getThreadSidebarGroup(entry) !== "hidden"),
    };
    this.naturalOrders.set(state, order);
    return order;
  }

  private naturallyOrderedEntries(state: ProjectState): readonly WorkbenchThreadSidebarEntry[] {
    return this.naturalOrder(state).ordered;
  }

  private logStorageRepairs(projectId: string, entryId: string, repairedPaths: PropertyKey[][]) {
    if (!repairedPaths.length) return;
    const paths = repairedPaths
      .slice(0, 20)
      .map((repairPath) => repairPath.length ? repairPath.map(sanitizeLogValue).join(".") : "root")
      .join(",");
    this.options.log?.({
      source: "THREAD", subject: `project ${projectId} entry ${sanitizeLogValue(entryId)}`, status: "repaired", detail: `paths ${paths || "none"}`,
    });
  }
  private snapshot(projectId: ProjectId, state: ProjectState): WorkbenchThreadSidebarSnapshot {
    const order = this.naturalOrder(state);
    if (order.resolved?.displayOrder !== state.displayOrder) {
      order.resolved = { displayOrder: state.displayOrder, value: resolveWorkbenchThreadDisplayOrder(order.ordered, state.displayOrder) };
    }
    const resolved = order.resolved.value;
    return {
      ...resolved,
      error: state.error,
      freshness: state.freshness,
      projectId,
      revision: state.revision,
    };
  }
  private publish(
    projectId: ProjectId, state: ProjectState, changed?: WorkbenchThreadStateEntry | readonly WorkbenchThreadStateEntry[],
  ) {
    if (!this.active) return;
    state.revision += 1;
    for (const listener of this.projectSubscribers) {
      try { listener(projectId); }
      catch (error) { this.options.log?.({ source: "THREAD", subject: `project ${projectId} observer`, status: "failed", error }); }
    }
    const entries: readonly WorkbenchThreadStateEntry[] = !changed ? [] : "entryKind" in changed ? [changed] : changed;
    for (const entry of entries) {
      const projected = projectWorkbenchThreadStateEntry(entry);
      if (projected) for (const listener of this.subscribers) listener(projectId, projected);
    }
  }

  private reconcile(projectId: ProjectId, state: ProjectState) {
    if (state.reconcilePromise) return state.reconcilePromise;
    const generation = ++state.generation;
    const abort = new AbortController();
    state.abort?.abort();
    state.abort = abort;
    // Provider snapshots describe this moment; lifecycle transitions made while they are read are newer.
    const startEntries = new Map(state.entries);
    const reconcilePromise = (async () => {
      try {
        const retentionFailure = (this.options.evictSettledSavedGitWork ? await this.evictSettledSavedGitWork(projectId, state) : null)
          ?? await this.pruneExpiredGitHistory(projectId, state)
          ?? (this.options.pruneLandedGitProposals ? await this.pruneLandedGitProposals(projectId, state) : null);
        const failures = await this.options.reconcileProject(projectId, abort.signal, async (harness, entries, options) => {
          if (!this.active || generation !== state.generation) return;
          const previousEntries = new Map(state.entries);
          if (this.installProviderSnapshot(state, harness, entries, options, startEntries)) {
            const changed = [...this.changedEntryKeys(previousEntries, state)];
            this.logBulkRewrite(projectId, `${harness} provider`, previousEntries, state, changed);
            await this.persist(projectId, state, changed);
          }
          if (!this.active || generation !== state.generation) return;
          state.error = null;
          state.freshness = "partial";
          this.publish(projectId, state);
        }, async (snapshot) => {
          if (!this.active || generation !== state.generation) return;
          const previousEntries = new Map(state.entries);
          if (!this.installGitArcSnapshot(state, snapshot)) return;
          const changed = [...this.changedEntryKeys(previousEntries, state)];
          this.logBulkRewrite(projectId, "git arc", previousEntries, state, changed);
          await this.persist(projectId, state, changed);
          if (!this.active || generation !== state.generation) return;
          this.publish(projectId, state);
        });
        if (!this.active || generation !== state.generation) return;
        const failureMessages = [
          ...(retentionFailure ? [retentionFailure] : []),
          ...failures.map((failure) => `${failure.harness}: ${sanitizeError(failure.message)}`),
        ];
        state.error = failureMessages.length
          ? failureMessages.join("; ").slice(0, 500)
          : null;
        state.freshness = failureMessages.length ? "partial" : "fresh";
        this.publish(projectId, state);
      } catch (error) {
        if (generation !== state.generation || abort.signal.aborted) return;
        const message = sanitizeError(error);
        this.options.log?.({ source: "THREAD", subject: `project ${projectId} reconciliation`, status: "failed", error });
        state.error = message;
        state.freshness = "partial";
        this.publish(projectId, state);
      }
    })().finally(() => {
      this.reconciliationPromises.delete(reconcilePromise);
      if (state.reconcilePromise === reconcilePromise) state.reconcilePromise = null;
      if (state.abort === abort) state.abort = null;
    });
    state.reconcilePromise = reconcilePromise;
    this.reconciliationPromises.add(reconcilePromise);
    return reconcilePromise;
  }

  private installProviderSnapshot(
    state: ProjectState,
    harness: WorkbenchHarnessId,
    entries: WorkbenchObservedThreadEntry[],
    { complete }: { complete: boolean },
    startEntries: ReadonlyMap<string, WorkbenchThreadStateEntry>,
  ) {
    /** A snapshot older than the entry's latest lifecycle transition cannot replace that transition. */
    const providerLifecycle = (key: string, providerEntry: Parameters<typeof reconcileProviderLifecycle>[0],
      existing: Parameters<typeof reconcileProviderLifecycle>[1]) => {
      const started = startEntries.get(key);
      return existing && started && started.entryKind !== "draft" && !areDeeplyEqual(started.lifecycle, existing.lifecycle)
        ? existing.lifecycle
        : reconcileProviderLifecycle(providerEntry, existing);
    };
    let changed = false;
    const install = (key: string, entry: WorkbenchThreadStateEntry, workbenchTitle?: string) => {
      const existing = state.entries.get(key);
      if (entry.entryKind !== "draft") {
        const existingHistory = existing && existing.entryKind !== "draft" ? existing.titleHistory ?? [] : [];
        entry = {
          ...entry,
          titleHistory: recordThreadTitle(
            existingHistory,
            currentThreadTitleName(existingHistory) ?? "",
            workbenchTitle ?? "",
            this.now(),
          ),
        };
      }
      if (areDeeplyEqual(state.entries.get(key), entry)) return;
      state.entries.set(key, entry);
      changed = true;
    };
    const providerKeys = new Set<string>();
    for (const candidate of entries) {
      const { workbenchTitle, ...sidebarEntry } = candidate;
      const parsed = WorkbenchThreadSidebarEntrySchema.safeParse(sidebarEntry);
      if (!parsed.success || parsed.data.entryKind === "draft" || parsed.data.provider !== harness) continue;
      // After a provider switch the old provider still lists its session; only the running provider owns the thread.
      const running = this.options.threadProvider(parsed.data.threadId);
      if (running && running !== harness) continue;
      const key = entryKey(parsed.data);
      providerKeys.add(key);
      const existingEntry = state.entries.get(key);
      const existing = existingEntry?.entryKind === "draft" ? undefined : existingEntry;
      const providerEntry = existing
        ? {
          ...parsed.data,
          activityAt: existing.activityAt,
          ...(parsed.data.gitArc === undefined && existing.gitArc !== undefined ? { gitArc: existing.gitArc } : {}),
          ...(parsed.data.gitArcPlan === undefined && existing.gitArcPlan !== undefined ? { gitArcPlan: existing.gitArcPlan } : {}),
        }
        : parsed.data;
      if (providerEntry.entryKind === "subagent") {
        const lifecycle = providerLifecycle(key, providerEntry, existing);
        // Idle top-level rows default to settled; only the parent or user can settle a newly owned child.
        const adopted = existing?.entryKind === "thread";
        install(key, parseWorkbenchThreadStateEntry(existing ? {
          ...providerEntry,
          gitHistoryCleanedAt: existing.gitHistoryCleanedAt,
          lifecycle: lifecycle.settled && (adopted || gitArcPreventsThreadSettlement(providerEntry.gitArc))
            ? { ...lifecycle, settled: false as const }
            : lifecycle,
          mcpGeneration: existing.mcpGeneration,
          profile: existing.profile,
          ...preservedQuestionnaireFields(existing),
          forwarded: existing.entryKind === "subagent" && existing.forwarded,
          providerObserved: true,
          settledAt: adopted ? null : existing.settledAt,
        } : { ...providerEntry, mcpGeneration: null, providerObserved: true }), workbenchTitle);
        continue;
      }
      const lifecycle = providerLifecycle(key, providerEntry, existing);
      const base = existing?.entryKind === "subagent" ? topLevelFromSubagent(existing) : existing;
      // A provider observes only these facts; everything else on the entry is daemon-owned and stays.
      install(key, parseWorkbenchThreadStateEntry(base ? {
        ...base,
        provider: providerEntry.provider,
        ...(providerEntry.launchId ? { launchId: providerEntry.launchId } : {}),
        ...(providerEntry.gitArc !== undefined ? { gitArc: providerEntry.gitArc } : {}),
        ...(providerEntry.gitArcPlan !== undefined ? { gitArcPlan: providerEntry.gitArcPlan } : {}),
        ...(existing?.entryKind === "thread" && existing.orderAt !== undefined || providerEntry.orderAt === undefined
          ? {} : { orderAt: providerEntry.orderAt }),
        lifecycle: gitArcPreventsThreadSettlement(providerEntry.gitArc) && lifecycle.settled
          ? { ...lifecycle, settled: false as const }
          : lifecycle,
        metadata: base.metadata.archived
          ? { archived: true as const, pinned: false as const, snoozed: false as const }
          : { archived: false as const, pinned: false, snoozed: false },
        providerObserved: true,
        title: providerEntry.title === "New thread" ? base.title : providerEntry.title,
      } : { ...providerEntry, mcpGeneration: null, providerObserved: true }), workbenchTitle);
    }
    if (!complete) return changed;
    for (const [key, entry] of state.entries) {
      const isAcceptedIntentAwaitingProvider = entry.entryKind !== "draft"
        && entry.lifecycle.kind === "working"
        && entry.lifecycle.reason === "acceptedIntent";
      if (entry.entryKind !== "draft" && !providerKeys.has(key) && !isAcceptedIntentAwaitingProvider
        && (this.options.threadProvider(entry.threadId) ?? entry.provider) === harness) {
        install(key, { ...entry, providerObserved: false });
      }
    }
    return changed;
  }

  private installGitArcSnapshot(state: ProjectState, snapshot: WorkbenchThreadGitArcSnapshot) {
    const arcs = new Map<string, WorkbenchGitArcLifecycleState>(snapshot.arcs.map(({ state: gitArc, threadId }) => [threadId, gitArc]));
    const plans = new Map<string, WorkbenchGitArcPlanState>(snapshot.plans.map(({ state: gitArcPlan, threadId }) => [threadId, gitArcPlan]));
    const unreadable = new Set<string>(snapshot.unreadableArcThreadIds ?? []);
    let changed = false;
    for (const [key, entry] of state.entries) {
      if (entry.entryKind === "draft") continue;
      const observedGitArc = unreadable.has(entry.threadId) ? entry.gitArc ?? null : arcs.get(entry.threadId) ?? null;
      let next: ReturnType<typeof parseWorkbenchThreadStateEntry>;
      // One entry that cannot take its observed arc keeps its previous state; the rest of the project still installs.
      try {
        next = parseWorkbenchThreadStateEntry({
          ...entry,
          gitArc: observedGitArc,
          gitArcPlan: plans.get(entry.threadId) ?? null,
          lifecycle: gitArcPreventsThreadSettlement(observedGitArc) && entry.lifecycle.settled
            ? { ...entry.lifecycle, settled: false as const }
            : entry.lifecycle,
        });
      } catch (error) {
        this.options.log?.({ source: "THREAD", subject: `${entry.threadId} git arc`, status: "invalid", detail: "kept its previous arc", error });
        continue;
      }
      if (next.entryKind === "draft" || areDeeplyEqual(entry, next)) continue;
      state.entries.set(key, next);
      changed = true;
    }
    return changed;
  }

  /** Serializes by key through the shared lock manager; a flow already inside the key reenters instead of queueing behind itself. */
  private enqueue<TValue>(key: string, operation: () => Promise<TValue>) {
    const next = this.locks.exclusive(threadStateLockKey(key), async () => {
      this.assertActive();
      return await operation();
    });
    this.operationQueues.set(key, next);
    return next.finally(() => { if (this.operationQueues.get(key) === next) this.operationQueues.delete(key); });
  }

  /** The key's latest queued operation, unless this flow is inside it, where awaiting it would wait on itself. */
  private previousOperation(key: string) {
    return this.locks.holds(threadStateLockKey(key)) ? undefined : this.operationQueues.get(key);
  }

  private async mutateThread(request: Exclude<WorkbenchThreadStateRequest, {
    method: "workbench/thread-state/title/set" | "workbench/thread-state/title/dismiss";
  }>) {
    const state = await this.getProject(request.projectId);
    const key = getThreadDisplayThreadKey(request.threadId);
    const candidate = state.entries.get(key);
    const heldQuestionnaire = request.method === "workbench/thread-state/questionnaire/hold"
      && isWorkbenchUserThreadActionable(candidate)
      && candidate.pendingQuestionnaire?.requestKey === request.requestKey
      ? candidate.pendingQuestionnaire : null;
    if (request.method === "workbench/thread-state/questionnaire/hold" && !heldQuestionnaire) {
      return { accepted: false, revision: state.revision };
    }
    const completionQuestionnaire = request.method === "workbench/thread-state/status/set"
      && request.status === "completed" && candidate
      && isWorkbenchSidebarThreadCompletionAvailable(candidate)
      && candidate.entryKind !== "draft" && candidate.lifecycle.kind === "needsAttention"
      ? candidate.pendingQuestionnaire ?? null
      : null;
    // Provider I/O must not hold the mutation queue: its interruption notification
    // uses that same queue. Revalidate the captured question after the await.
    const interruptedQuestionnaire = heldQuestionnaire ?? completionQuestionnaire;
    if (interruptedQuestionnaire) {
      this.assertActive();
      if (!this.options.interruptQuestionnaire) throw new Error("Questionnaire interruption is unavailable.");
      if (!await this.options.interruptQuestionnaire(request.projectId, request.threadId, interruptedQuestionnaire)) {
        return { accepted: false, revision: state.revision };
      }
    }
    // Children only forwarded subagents may hold move to the parent first; their daemons' calls stay off the mutation queue.
    if (request.method === "workbench/thread-state/forward/set" && !request.forwarded
      && candidate?.entryKind === "subagent" && candidate.forwarded && this.options.adoptChildren) {
      await this.options.adoptChildren(request.projectId, candidate.threadId);
    }
    const mutate = async () => await this.enqueue(`${request.projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (!entry || entry.entryKind === "draft") return { accepted: false, revision: state.revision };
      if (interruptedQuestionnaire && (
        !isWorkbenchUserThreadActionable(entry)
        || entry.pendingQuestionnaire?.requestKey !== interruptedQuestionnaire.requestKey
        || entry.pendingQuestionnaire.itemId !== interruptedQuestionnaire.itemId
        || (entry.lifecycle.kind === "working"
          && getWorkbenchLifecycleTurnId(entry.lifecycle) !== getWorkbenchLifecycleTurnId(
            candidate && candidate.entryKind !== "draft" ? candidate.lifecycle : null,
          ))
      )) return { accepted: false, revision: state.revision };
      if (request.method === "workbench/thread-state/status/set" && (
        !isWorkbenchUserThreadActionable(entry)
        || (isWorkbenchThreadStatusProviderOwned(entry.lifecycle)
          && !(request.status === "completed" && completionQuestionnaire))
      )) {
        return { accepted: false, revision: state.revision };
      }
      const canSettle = entry.lifecycle.kind === "completed"
        || entry.lifecycle.kind === "stopped"
        || (isWorkbenchFamilyRoot(entry) && entry.lifecycle.kind === "needsAttention" && !isWorkbenchThreadStatusProviderOwned(entry.lifecycle));
      if (request.method === "workbench/thread-state/settle" && !canSettle) {
        return { accepted: false, revision: state.revision };
      }
      // The Git gate parks dirt stashes as it passes, so it runs last, once nothing else can refuse.
      if (
        request.method === "workbench/thread-state/settle"
        && (await this.options.settlementHold?.(entry.threadId)
          || !await this.options.settleGitArc(request.projectId, entry.threadId))
      ) {
        return { accepted: false, revision: state.revision };
      }
      let next = entry;
      if (heldQuestionnaire && isWorkbenchFamilyRoot(entry)) {
        next = withWorkbenchThreadLifecycle(entry, {
          kind: "needsAttention", reason: "pendingInput", requestKey: heldQuestionnaire.requestKey, settled: false,
        });
      }
      if (request.method === "workbench/thread-state/forward/set") {
        if (entry.entryKind !== "subagent" || entry.lifecycle.settled) return { accepted: false, revision: state.revision };
        next = { ...entry, forwarded: request.forwarded };
      }
      if (request.method === "workbench/thread-state/settle") {
        // A settled subagent stays forwarded: unforwarding would hand its parent children only forwarded subagents may hold.
        next = withWorkbenchThreadLifecycle(entry, reduceWorkbenchThreadLifecycle(entry.lifecycle, { kind: "settle", entryKind: entry.entryKind }));
      }
      if (request.method === "workbench/thread-state/restore" && (entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped")) {
        const restored = withWorkbenchThreadLifecycle(entry, reduceWorkbenchThreadLifecycle(entry.lifecycle, { kind: "restore" }));
        next = restored.entryKind === "thread" && restored.metadata.archived
          ? { ...restored, metadata: { archived: false as const, pinned: false, snoozed: false } } : restored;
      }
      if (isWorkbenchFamilyRoot(entry) && request.method === "workbench/thread-state/status/set" && entry.lifecycle.kind !== request.status) {
        // Questionnaire completion has stopped its owning turn. Do not retain
        // that turn's agent marker and let a late provider event reopen it.
        const lifecycle = reduceWorkbenchThreadLifecycle(
          completionQuestionnaire ? null : entry.lifecycle,
          request.status === "needsAttention"
            ? { kind: "userNeedsAttention" }
            : request.status === "stopped"
              ? { kind: "userStopped" }
              : { kind: "userCompleted" },
        );
        // Completing dismisses a questionnaire exactly as stopping does.
        next = withWorkbenchThreadLifecycle(entry, lifecycle);
      }
      if (entry.entryKind === "thread" && request.method === "workbench/thread-state/archive/set" && (entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped")) next = { ...entry, metadata: { archived: request.archived, pinned: false, snoozed: false } };
      if (request.method === "workbench/thread-state/stop") {
        // The caller must have seen the questionnaire it dismisses, including seeing none.
        if (entry.pendingQuestionnaire && entry.pendingQuestionnaire.requestKey !== request.requestKey) {
          return { accepted: false, revision: state.revision };
        }
        // Stopping finished work would erase its outcome; only live or interrupted work becomes stopped.
        const finished = entry.lifecycle.settled || entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped";
        if (entry.pendingQuestionnaire || !finished) {
          // Stop owns this lifecycle; dropping the agent marker keeps late provider events from reopening it.
          const lifecycle = reduceWorkbenchThreadLifecycle(null, { kind: "userStopped" });
          next = { ...entry, pendingQuestionnaire: null, lifecycle };
        }
      }
      const parsed = safeParseWorkbenchThreadStateEntry(next);
      if (!parsed.success) return { accepted: false, revision: state.revision };
      if (areDeeplyEqual(entry, parsed.data)) return { accepted: true, revision: state.revision };
      state.entries.set(key, parsed.data);
      await this.persist(request.projectId, state, [key]); this.publish(request.projectId, state, state.entries.get(key));
      return { accepted: true, revision: state.revision };
    });
    return request.method === "workbench/thread-state/settle"
      ? await this.options.runGitArcOwnershipTransition(request.threadId, mutate)
      : await mutate();
  }

  /**
   * One way: an unsettled subagent becomes a top-level thread, keeping its turn, Git work, questions and agent name. The
   * subagent's forwarding is dropped, since a top-level thread is always the user's; ending the parent relationship is the
   * caller's.
   */
  async promoteSubagent(projectId: ProjectId, threadId: WorkbenchThreadId) {
    projectId = this.canonicalProjectId(projectId);
    const state = await this.getProject(projectId);
    const key = getThreadDisplayThreadKey(threadId);
    return await this.enqueue(`${projectId}:thread:${key}`, async () => {
      const entry = state.entries.get(key);
      if (entry?.entryKind !== "subagent" || entry.lifecycle.settled) return { accepted: false };
      const parsed = safeParseWorkbenchThreadStateEntry(topLevelFromSubagent(entry));
      if (!parsed.success) return { accepted: false };
      state.entries.set(key, parsed.data);
      await this.persist(projectId, state, [key], { promotedThreadIds: [threadId] });
      this.publish(projectId, state, state.entries.get(key));
      return { accepted: true };
    });
  }

  /**
   * Loading and reconciling normally change a few threads; rewriting most of a project holds the database writer, so a
   * bulk rewrite names where the first rewritten thread differed.
   */
  private logBulkRewrite(projectId: ProjectId, source: string,
    previous: ReadonlyMap<string, WorkbenchThreadStateEntry>, state: ProjectState, changed: readonly string[]) {
    if (changed.length < BULK_REWRITE_THREADS) return;
    const first = changed.find(key => previous.has(key));
    const at = first ? firstDeepDifference(previous.get(first), state.entries.get(first)) : "new threads";
    this.options.log?.({
      source: "THREAD", subject: `project ${projectId} bulk rewrite`, status: "warning",
      detail: `${changed.length} threads; ${source}; first ${sanitizeLogValue(first ?? "none")} at ${sanitizeLogValue(at ?? "none")}`,
    });
  }

  private changedEntryKeys(previous: ReadonlyMap<string, WorkbenchThreadStateEntry>, state: ProjectState) {
    return state.changedEntryKeys(previous);
  }

  private persist(
    projectId: ProjectId,
    state: ProjectState,
    keys: Iterable<string>,
    options: { layout?: boolean; profile?: boolean; promotedThreadIds?: readonly WorkbenchThreadId[] } = {},
  ) {
    return state.commit(projectId, keys, options, {
      beforeWrite: () => this.assertActive(),
      prepare: () => {
        this.synchronizeSettlementTimestamps(state);
        state.displayOrder = reconcileWorkbenchThreadDisplayOrder(
          this.naturallyOrderedEntries(state),
          state.displayOrder,
        );
      },
      write: async (changes) => {
        await this.options.threadStateStore.writeChanges(projectId, changes);
        this.archives.reschedule();
      },
    });
  }

  private writeSelectedState(
    projectId: ProjectId, state: ProjectState, keys: Iterable<string>,
    options: { layout?: boolean; profile?: boolean } = {},
  ) {
    return state.writeSelected(projectId, keys, options, {
      beforeWrite: () => this.assertActive(),
      write: async (changes) => {
        await this.options.threadStateStore.writeChanges(projectId, changes);
      },
    });
  }
}

function recordFromStoredMetadata(candidate: StoredThreadMetadata, projectId: ProjectId) {
  return conformStoredWorkbenchThreadStateRecord({
    activityAt: candidate?.orderAt,
    entryKind: "thread",
    provider: candidate?.harness,
    threadId: candidate?.threadId,
    lifecycle: candidate?.lifecycle,
    mcpGeneration: typeof candidate.mcpGeneration === "string" ? candidate.mcpGeneration : null,
    metadata: { archived: candidate?.archived, pinned: candidate?.pinned, snoozed: candidate?.snoozed },
    orderAt: candidate?.orderAt,
    pendingQuestionnaire: candidate?.pendingQuestionnaire,
    providerObserved: false,
    title: candidate?.titleFallback,
  }, projectId);
}
