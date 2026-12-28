/*
 * Exports:
 * - WorkbenchHarnessSchema/WorkbenchHarnessId: stored provider identities, independent of installation.
 * - WorkbenchThreadDraft/WorkbenchThreadLifecycle/WorkbenchGitArcPlanState: draft, lifecycle, and inactive-plan types.
 * - WorkbenchGitArcLifecycleStateSchema/WorkbenchGitArcLifecycleState: active, stashed, and resolved Git work; whole legacy members read as member refs.
 * - WorkbenchGitArcMemberRefSchema/WorkbenchGitArcMemberRef: one repository root's part of an arc, by reference.
 * - WorkbenchSidebarGitArcSchema/WorkbenchSidebarGitArc: the lean Git work sidebar rows and pinned summaries carry.
 * - WorkbenchGitArcProposalState/WorkbenchGitArcProposalSummary: one observed lifecycle proposal and its Git-derived message and totals.
 * - WorkbenchDurableQuestionnaire/WorkbenchQuestionnaireHistoryEntryState: saved pending and answered questions.
 * - WorkbenchBackgroundQuestionnaireSchema/WorkbenchBackgroundQuestionnaire: a questionnaire asked without waiting, kept as a thread fact
 *   until its answer reaches the agent.
 * - WorkbenchQuestionnaireSetAsideSchema/WorkbenchQuestionnaireSetAside: how the user set a background questionnaire aside (dismissed or todo).
 * - CommandActionSchema: one parsed action of an approval's command.
 * - WorkbenchPendingApprovalSchema: a live, non-durable approval prompt.
 * - WorkbenchShellQueueEntrySchema/WorkbenchShellQueueEntry: one live wb shell's expensive-queue timing.
 * - WorkbenchShellOutputEntrySchema/WorkbenchShellOutputEntry: one running wb shell's newest output.
 * - WorkbenchBackgroundShellSchema/WorkbenchBackgroundShell: one running wb shell whose call already answered, with its command.
 * - ThreadRuntimeSchema/ThreadRuntime/ThreadRuntimeRecordSchema: per-thread live facts (token usage, auto-compaction, turn liveness, pending approval, shell queue, shell output, background shells, goal, skills, todos, background questionnaires, addressed feedback, network history, event subscriptions) on thread observations.
 * - WorkbenchThreadSidebarEntry/WorkbenchTopLevelThreadSidebarEntry/WorkbenchThreadSidebarGroup: row variants and display groups.
 * - WorkbenchThreadSidebarEntryVariants: unrefined entry variant schemas for derived row contracts, plus the subagent refinement they reapply.
 * - settleWorkbenchQuestionnaireWait/withWorkbenchThreadLifecycle: repair entries so a questionnaire exists only with its pendingInput wait, and move lifecycles under that rule.
 * - WorkbenchThreadWaitTargetSchema/WorkbenchThreadWaitTarget: project-qualified dependent-wait references.
 * - WorkbenchThreadWaitingFor: what a thread's live long wait waits on (subagents, events, sibling claims, anything else).
 * - WorkbenchThreadSidebarSnapshot/WorkbenchProjectThreadSidebars: project and aggregate sidebar types.
 * - WorkbenchReloadDirtSnapshotSchema: reload ownership and pending-scope diagnostics.
 * - WorkbenchProjectThreadSummaryCounts/WorkbenchProjectThreadSummaryEntry/WorkbenchPinnedThreadSummaryEntry/WorkbenchProjectThreadSummary: summary projection types.
 * - WorkbenchProjectThreadSummariesSchema/WorkbenchProjectThreadSummaries: cross-project summary collection.
 * - WorkbenchHomeThreadDisplayOrderSchema/WorkbenchHomeThreadDisplayOrder/WorkbenchHomeThreadDisplayOrderSnapshot: folder-free home order and revision.
 * - WorkbenchObservedThreadTargetSchema/WorkbenchObservedThreadTarget: provider and subagent observation targets.
 * - WorkbenchThreadObservationSnapshotSchema/WorkbenchThreadObservationSnapshot: revisioned full thread-family observation.
 * - WorkbenchThreadObservationResultSchema: initial observation acknowledgement.
 * - WorkbenchThreadDraftAttachmentSchema: typed persisted attachment identity and URL.
 * - DraftReferenceKindSchema/DraftReferenceKind: composer reference kinds an app draft can carry.
 * - WorkbenchThreadStateSnapshot/WorkbenchThreadStateRequest/WorkbenchThreadStateMutationResult/WorkbenchThreadTitleMutationResult: notification, intent, and acknowledgement types.
 * - WorkbenchLifecycleEvent/getWorkbenchLifecycleTurnId: lifecycle inputs, including provider failure text, and owning turn identity.
 * - WorkbenchAutoResumeArm: what a failed turn's auto resume waits for: a time, or the provider becoming reachable.
 * - getWorkbenchAutoResumeCause: why auto resume may continue a lifecycle, if it may.
 * - WorkbenchThreadTargetSchema/WorkbenchThreadTarget: canonical blank, draft, provider, and parent-owned subagent identity.
 * - fromLegacyThreadIdentity: read an older daemon's `identity: { harness, threadId }` as a thread id and its provider.
 * - fromLegacySidebarEntry: read an older daemon's entry or row, including a subagent's `pinned` lock as `forwarded`.
 * - getManagedSubagentName: the subagent name instructions and tools are built for; null once forwarded.
 * - isManagedSubagent: whether a thread is a subagent its parent manages, so parent-only tools and user asks refuse it.
 * - getWorkbenchLifecycleRole/WorkbenchLifecycleRole: whose turn rules a thread's lifecycle follows (managed subagent or user-facing thread).
 * - isWorkbenchFamilyRoot: whether a thread opens as its own family view (top-level threads and forwarded subagents).
 * - isWorkbenchUserThreadActionable: whether the user can still set a family root's status or hold its questionnaire (unarchived).
 * - getThreadEntryRouteTarget: where a thread opens: its own view, or a managed subagent's tab in its parent's view.
 * - withoutLegacyProvider: read an older sender's provider-stamped item or thread request as thread-keyed.
 * - WorkbenchThreadRouteTargetSchema/WorkbenchThreadRouteTarget: parsed route references or already-resolved targets.
 * - WorkbenchComposerProfileSlotSchema: strict target slot contract.
 * - WorkbenchComposerSettingsSchema/WorkbenchComposerProfileSelectionSchema and state types: re-export composer profile contracts.
 * - WorkbenchComposerProfileSlotInputSchema: unresolved thread references accepted at profile RPC ingress.
 * - WorkbenchThreadGitCommitRefSchema/workbenchThreadGitCommitKey: the per-commit facts that count and group accepted history, and their stable key.
 * - WorkbenchThreadGitCommitHistorySchema/getWorkbenchThreadGitCommitHistory: an entry's accepted-commit count and refs revision.
 * - getWorkbenchLiveCommittedGitCommitKeys: commits a live arc still shows as its own committed proposals.
 * - WorkbenchThreadDraftSchema/WorkbenchThreadLifecycleSchema/WorkbenchGitArcPlanStateSchema/WorkbenchThreadGitCommitSchema/WorkbenchUserInputRequestSchema/WorkbenchUserInputResponseSchema/WorkbenchDurableQuestionnaireSchema/WorkbenchQuestionnaireHistoryEntrySchema/WorkbenchThreadSidebarEntrySchema: strict wire and storage contracts.
 * - WorkbenchThreadSidebarSnapshotSchema/WorkbenchProjectThreadSidebarsSchema: current project and grouped sidebar facts.
 * - WorkbenchHomeThreadDisplayOrderSnapshotSchema: revisioned home-owned cross-project priority order.
 * - WorkbenchProjectThreadSummaryCountsSchema/WorkbenchProjectThreadSummaryEntrySchema/WorkbenchProjectThreadSummarySchema/createWorkbenchProjectThreadSummary: unsettled cross-project rows, counts, and activity.
 * - WorkbenchPinnedThreadSummaryEntrySchema/getWorkbenchProjectThreadSummaryStatus/createWorkbenchPinnedThreadSummaryEntry: one row's summary status, and the app's pinned summary row for it.
 * - WorkbenchThreadPrioritySchema/WorkbenchThreadPriority: exact pinned, main, and snoozed placement intent; all three are app-owned.
 * - WorkbenchThreadStateSnapshotSchema/WorkbenchThreadStateRequestSchema/WorkbenchThreadStateMutationResultSchema/WorkbenchThreadTitleMutationResultSchema: current thread-family snapshots and daemon-owned mutations.
 * - projectWorkbenchSidebarGitArc: strip a full arc to the lean arc sidebar rows and pinned summaries carry.
 * - gitArcPreventsThreadSettlement/isWorkbenchThreadSettlementAvailable: identify Git blockers and terminal settlement.
 * - gitArcHoldsSavedWork: whether an arc keeps saved work (arc or dirt stashes) that outlives settlement until evicted.
 * - WorkbenchThreadSettlementHold/getWorkbenchThreadSettlementHold: thread-owned settlement blockers (required todos, unhandled addressed feedback) and reading them from summary facts.
 * - getThreadSidebarGroup/groupWorkbenchThreadSidebarEntries/hasUnarchivedSidebarWork: classify project placement and ordered thread sections.
 * - isThreadTuckedForTurn: whether an active-list thread tucks into the Working section for its turn.
 * - WorkbenchThreadClaimIntersections/EMPTY_WORKBENCH_THREAD_CLAIM_INTERSECTIONS/getWorkbenchThreadClaimIntersections: sibling intersections for plan or stashed claims, derived from full entries.
 * - WorkbenchObservedClaimIntersectionsSchema/WorkbenchObservedClaimIntersections/projectWorkbenchThreadClaimIntersections: a thread observation's intersections by identity.
 * - normalizeWorkbenchTimestampMs: normalize provider second/millisecond timestamps at the sidebar boundary.
 * - resolveWorkbenchThreadTitle: choose a meaningful provider name, first-message preview, or neutral fallback.
 * - isWorkbenchThreadStatusProviderOwned/reduceWorkbenchThreadLifecycle: thread-owned status and provider-event fencing.
 * - isWorkbenchThreadSnoozeAvailable: permit placement snooze without hiding non-working collision claims or live approvals.
 * - isWorkbenchThreadPriorityAvailable: whether a row may take a sidebar priority; drag targets and app placement share it.
 * - isWorkbenchSidebarThreadCompletionAvailable: the user's manual completion of a top-level thread or forwarded subagent, including durable questionnaires; managed subagents never.
 * - hasWorkbenchThreadDraftContent/countDraftPromptTokens/createDraftTitle: durable draft content, materialization, and title rules.
 */

import { z } from "workbench-shared/schema";
import { WorkbenchReloadDirtSnapshotSchema } from "../../reload/workbench-reload.ts";
import { ThreadTokenUsageSchema } from "./thread-context-usage.ts";
import { ThreadAutoCompactCauseSchema } from "../settings/thread-auto-compact.ts";
import { WorkbenchThreadGoalSchema } from "./thread-goal.ts";
import { WorkbenchThreadTodoSchema } from "./thread-todo.ts";
import { WorkbenchThreadAddressedFeedbackSchema } from "./thread-addressed-feedback.ts";
import { WorkbenchTaskSliceSchema } from "./thread-task-slice.ts";
import { WorkbenchThreadSkillSchema } from "./thread-skill-state.ts";
import { ProviderKeySchema as WorkbenchHarnessSchema } from "../provider/provider-key.ts";
import {
  DaemonIdSchema, DraftIdSchema, ProjectIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema, type ProjectId, type WorkbenchThreadId,
  type WorkbenchTurnId,
} from "../identity.ts";
import { NetworkHistoryEntrySchema } from "../network/network-access.ts";
import { ThreadGrantSchema } from "./thread-grants.ts";
import { ThreadDelegateSchema } from "./thread-delegation.ts";
import { WorkbenchPermissionSubjectSchema } from "./thread-permission-subject.ts";
import { WorkbenchThreadEventSubscriptionSchema } from "./thread-event-subscription.ts";

import GitArcPathSet from "../git/GitArcPathSet.ts";
import { GitArcChangeTotalsSchema } from "../git/git-arc-change-totals.ts";
import { readComposerSettings, WorkbenchComposerProfileSelectionSchema, WorkbenchComposerSettingsSchema } from "./composer-profile-selection.ts";
import { ThreadDisplayLayoutSchema } from "./thread-display-layout.ts";
import { WorkbenchThreadTitleHistoryEntrySchema } from "./thread-title-history.ts";
import type { WorkbenchThreadSidebarRow } from "./thread-sidebar-row.ts";
import { WorkbenchThreadDisplayOrderSchema } from "./thread-display-order.ts";
import { getWorkbenchGitArcClaimCounts, type WorkbenchGitArcClaimFacts } from "./thread-git-arc-counts.ts";

export { ProviderKeySchema as WorkbenchHarnessSchema } from "../provider/provider-key.ts";
export { WorkbenchReloadDirtSnapshotSchema } from "../../reload/workbench-reload.ts";
export {
  WorkbenchComposerProfileSelectionSchema,
  WorkbenchComposerSettingsSchema,
  type WorkbenchComposerProfileSelectionState,
  type WorkbenchComposerSettingsState,
} from "./composer-profile-selection.ts";
export type WorkbenchHarnessId = z.infer<typeof WorkbenchHarnessSchema>;
export const WorkbenchThreadPrioritySchema = z.enum(["pinned", "main", "snoozed"]);
export type WorkbenchThreadPriority = z.infer<typeof WorkbenchThreadPrioritySchema>;

export const WorkbenchComposerProfileSlotSchema = z.discriminatedUnion("kind", [
  z.object({ draftId: DraftIdSchema, kind: z.literal("draft"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("new-thread"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("thread"), projectId: ProjectIdSchema, threadId: WorkbenchThreadIdSchema }).strict(),
  z.object({ kind: z.literal("task-slice"), projectId: ProjectIdSchema }).strict(),
]);
export const WorkbenchComposerProfileSlotInputSchema = z.preprocess(withoutLegacyProvider, z.discriminatedUnion("kind", [
  WorkbenchComposerProfileSlotSchema.options[0],
  WorkbenchComposerProfileSlotSchema.options[1],
  WorkbenchComposerProfileSlotSchema.options[2].extend({ threadId: ThreadReferenceSchema }),
  WorkbenchComposerProfileSlotSchema.options[3],
]));

type JsonPrimitive = null | boolean | number | string;
type JsonArray = Array<JsonValue>;
interface JsonObject { [key: string]: JsonValue }
type JsonValue = JsonPrimitive | JsonArray | JsonObject;
const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number(),
  z.string(),
  z.array(JsonValueSchema),
  z.record(z.string(), JsonValueSchema),
]));

const CanonicalUuidSchema = z.uuid();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Daemons that keyed threads by provider sent `identity: { harness, threadId }`; it reads as the thread id and its provider. */
export function fromLegacyThreadIdentity(value: unknown) {
  if (!isRecord(value) || !isRecord(value.identity) || "threadId" in value) return value;
  const { identity, ...rest } = value;
  return { ...rest, threadId: identity.threadId, ...(identity.harness === undefined ? {} : { provider: identity.harness }) };
}

/** Daemons before forwarding sent a subagent's forwarded fact as `pinned` (its old "locked" name). */
function fromLegacyLockedSubagent(value: unknown) {
  if (!isRecord(value) || value.entryKind !== "subagent" || !("pinned" in value) || "forwarded" in value) return value;
  const { pinned, ...rest } = value;
  return { ...rest, forwarded: pinned };
}

/** Reads an older daemon's sidebar entry or row: its legacy thread identity and a subagent's legacy lock. */
export function fromLegacySidebarEntry(value: unknown) {
  return fromLegacyLockedSubagent(fromLegacyThreadIdentity(value));
}

/**
 * Those daemons also stamped Git arc members and claim matches with a provider, which names no thread. Clients and
 * packages still send `identity: { harness, threadId }` or a bare `harness` on thread requests while older daemons run.
 */
export function withoutLegacyProvider(value: unknown) {
  if (!isRecord(value) || !("harness" in value || (isRecord(value.identity) && !("threadId" in value)))) return value;
  const { harness: _harness, ...rest } = value;
  if (!isRecord(rest.identity) || "threadId" in rest) return rest;
  const { identity, ...request } = rest;
  return { ...request, threadId: identity.threadId };
}

/** The provider a thread runs on now, from its running provider session; shown and dispatched to, never part of its identity. */
const ThreadProviderSchema = WorkbenchHarnessSchema;

export const WorkbenchThreadWaitTargetSchema = z.preprocess(value => {
  const legacy = fromLegacyThreadIdentity(value);
  if (!isRecord(legacy)) return legacy;
  const { provider: _provider, ...target } = legacy;
  return target;
}, z.object({
  projectId: ProjectIdSchema,
  threadId: WorkbenchThreadIdSchema,
  title: z.string(),
}).strict());
export type WorkbenchThreadWaitTarget = z.infer<typeof WorkbenchThreadWaitTargetSchema>;
const DefaultedWaitTargetsSchema = z.array(WorkbenchThreadWaitTargetSchema).optional()
  .overwrite(value => value ?? []);

export const WorkbenchThreadTargetSchema = z.discriminatedUnion("kind", [
  z.object({ folderId: CanonicalUuidSchema.brand<"FolderId">().optional(), kind: z.literal("new") }).strict(),
  z.object({ draftId: CanonicalUuidSchema.brand<"DraftId">(), kind: z.literal("draft") }).strict(),
  z.object({ kind: z.literal("provider"), threadId: WorkbenchThreadIdSchema }).strict(),
  z.object({ kind: z.literal("subagent"), parentThreadId: WorkbenchThreadIdSchema, threadId: WorkbenchThreadIdSchema }).strict(),
]);
export type WorkbenchThreadTarget = z.infer<typeof WorkbenchThreadTargetSchema>;
export const WorkbenchThreadRouteTargetSchema = z.discriminatedUnion("kind", [
  WorkbenchThreadTargetSchema.options[0],
  WorkbenchThreadTargetSchema.options[1],
  WorkbenchThreadTargetSchema.options[2].extend({ threadId: ThreadReferenceSchema }),
  WorkbenchThreadTargetSchema.options[3].extend({ parentThreadId: ThreadReferenceSchema, threadId: ThreadReferenceSchema }),
]);
export type WorkbenchThreadRouteTarget =
  | Extract<WorkbenchThreadTarget, { kind: "new" | "draft" }>
  | { kind: "provider"; threadId: WorkbenchThreadTargetId }
  | { kind: "subagent"; parentThreadId: WorkbenchThreadTargetId; threadId: WorkbenchThreadTargetId };

type WorkbenchThreadTargetId = Extract<WorkbenchThreadTarget, { kind: "provider" }>["threadId"]
  | Extract<z.infer<typeof WorkbenchThreadRouteTargetSchema>, { kind: "provider" }>["threadId"];
export const WorkbenchObservedThreadTargetSchema = z.discriminatedUnion("kind", [
  WorkbenchThreadTargetSchema.options[2],
  WorkbenchThreadTargetSchema.options[3],
]);
export type WorkbenchObservedThreadTarget = z.infer<typeof WorkbenchObservedThreadTargetSchema>;

export const DraftReferenceKindSchema = z.enum(["feedback", "updateIssue"]);
export type DraftReferenceKind = z.infer<typeof DraftReferenceKindSchema>;

/** A sidebar draft's attachment; no `kind` is an image; `url` is empty for a project file, which has no stored content. */
export const WorkbenchThreadDraftAttachmentSchema = z.object({
  id: z.string(),
  url: z.string(),
  kind: z.enum(["image", "file", "projectFile"]).optional(),
}).strict();

const WorkbenchThreadDraftInputSchema = z.object({
  agent: z.string().nullable().optional(),
  attachments: z.array(WorkbenchThreadDraftAttachmentSchema),
  clientUpdatedAt: z.number().int().nonnegative(),
  composerSettings: z.union([WorkbenchComposerSettingsSchema, z.record(z.string(), JsonValueSchema)]),
  createdAt: z.number().int().nonnegative(),
  draftId: CanonicalUuidSchema.brand<"DraftId">(),
  harness: WorkbenchHarnessSchema.optional(),
  /** An app draft whose send is in flight; it stands in for its thread until the launch is accepted. */
  launching: z.literal(true).optional(),
  /** A launching draft whose files are still being delivered to its new thread. */
  uploading: z.literal(true).optional(),
  model: z.string().nullable().optional(),
  profileId: z.string().nullable(),
  projectId: ProjectIdSchema,
  prompt: z.string(),
  reasoningEffort: z.string().nullable().optional(),
  /** Composer reference kinds an app draft carries, for its sidebar glyphs. */
  referenceKinds: z.array(DraftReferenceKindSchema).optional(),
  serviceTier: z.string().nullable().optional(),
  updatedAt: z.number().int().nonnegative(),
}).strict();

export const WorkbenchThreadDraftSchema = WorkbenchThreadDraftInputSchema.transform((draft, context) => {
  const settings = readComposerSettings(draft.composerSettings);
  if (!settings && !draft.harness) {
    context.addIssue({ code: "custom", message: "Draft requires composer settings or a legacy harness.", path: ["composerSettings"] });
    return z.NEVER;
  }
  const { agent, harness, model, reasoningEffort, serviceTier, ...body } = draft;
  return {
    ...body,
    composerSettings: settings ?? {
        agentPath: agent ?? null,
        harness: harness!,
        model: model ?? "",
        reasoningEffort: reasoningEffort ?? null,
        serviceTier: serviceTier === "fast" ? "fast" as const : null,
      },
  };
});
export type WorkbenchThreadDraft = z.infer<typeof WorkbenchThreadDraftSchema>;

export function hasWorkbenchThreadDraftContent(draft: { attachments: readonly unknown[]; prompt: string; references?: readonly unknown[] }) {
  return Boolean(draft.prompt.trim() || draft.attachments.length || draft.references?.length);
}

const WORKBENCH_THREAD_ERROR_MAX_LENGTH = 500;
const MISSING_PROVIDER_ERROR = "The provider turn failed without an error message.";

function boundThreadError(error: string | undefined) {
  return error?.trim().slice(0, WORKBENCH_THREAD_ERROR_MAX_LENGTH).trim() || MISSING_PROVIDER_ERROR;
}

const AgentTurnSchema = z.object({
  agentStatus: z.enum(["working", "completed", "blocked"]),
  turnId: z.string().trim().min(1).brand<"WorkbenchTurnId">(),
}).strict();
const AgentStatusSchema = AgentTurnSchema.partial({ turnId: true });

const WorkingLifecycleSchema = z.object({
  agent: AgentStatusSchema,
  kind: z.literal("working"),
  reason: z.literal("acceptedIntent"),
  settled: z.literal(false),
}).strict();

const CanonicalNeedsAttentionLifecycleSchema = z.discriminatedUnion("reason", [
  z.object({
    kind: z.literal("needsAttention"), reason: z.literal("pendingInput"), requestKey: z.string().min(1),
    settled: z.literal(false), turnId: z.string().min(1).brand<"WorkbenchTurnId">().optional(),
    agent: z.object({ agentStatus: z.enum(["completed", "blocked"]) }).strict().optional(),
  }).strict(),
  z.object({ kind: z.literal("needsAttention"), reason: z.literal("noActiveTurn"), settled: z.literal(false) }).strict(),
  z.object({ kind: z.literal("needsAttention"), reason: z.literal("interrupted"), settled: z.literal(false), turnId: z.string().min(1).brand<"WorkbenchTurnId">() }).strict(),
  z.object({
    error: z.string().trim().min(1).max(WORKBENCH_THREAD_ERROR_MAX_LENGTH), kind: z.literal("needsAttention"), reason: z.literal("providerFailed"),
    settled: z.literal(false), turnId: z.string().min(1).brand<"WorkbenchTurnId">(),
    /** Set once the failure is attributed to a usage limit: when auto resume continues this thread, in ms. */
    resumeAt: z.number().int().nonnegative().optional(),
    /** Set once the failure is attributed to a lost connection or temporary outage: auto resume continues once the provider is reachable. */
    resumeWhenReachable: z.literal(true).optional(),
  }).strict(),
  z.object({ agent: AgentStatusSchema.extend({ agentStatus: z.literal("blocked") }), kind: z.literal("needsAttention"), reason: z.literal("agentBlocked"), settled: z.literal(false) }).strict(),
  /** The live turn waits only on a task slice the user must run. */
  z.object({
    kind: z.literal("needsAttention"), reason: z.literal("taskSlice"), settled: z.literal(false),
    sliceId: z.uuid(), turnId: z.string().min(1).brand<"WorkbenchTurnId">(),
  }).strict(),
  /** The live turn's Git push or fetch has waited long enough that a credential window likely needs the user. */
  z.object({
    kind: z.literal("needsAttention"), reason: z.literal("gitSignIn"), settled: z.literal(false),
    turnId: z.string().min(1).brand<"WorkbenchTurnId">(),
  }).strict(),
]);

const LegacyNeedsAttentionLifecycleSchema = z.discriminatedUnion("reason", [
  z.object({ agent: AgentTurnSchema, kind: z.literal("needsAttention"), reason: z.literal("turnEnded"), settled: z.literal(false) }).strict(),
  z.object({ kind: z.literal("needsAttention"), reason: z.literal("restartRecoveryFailed"), settled: z.literal(false) }).strict(),
  z.object({ kind: z.literal("needsAttention"), reason: z.literal("providerSystemError"), settled: z.literal(false) }).strict(),
]);

const CompletedLifecycleSchema = z.discriminatedUnion("reason", [
  z.object({ agent: AgentStatusSchema.extend({ agentStatus: z.literal("completed") }), kind: z.literal("completed"), reason: z.literal("agentCompleted"), settled: z.boolean() }).strict(),
  z.object({ agent: AgentStatusSchema.optional(), kind: z.literal("completed"), reason: z.literal("userCompleted"), settled: z.boolean() }).strict(),
  z.object({ kind: z.literal("completed"), reason: z.literal("providerInactive"), settled: z.boolean() }).strict(),
]);

const StoppedLifecycleSchema = z.object({
  agent: AgentStatusSchema.optional(), kind: z.literal("stopped"), reason: z.literal("userMarkedStopped"), settled: z.boolean(),
}).strict();

/** Interrupts were once stored as stops; old daemons may still send this shape. */
const LegacyInterruptedLifecycleSchema = z.object({
  kind: z.literal("stopped"), reason: z.literal("providerInterrupted"), settled: z.boolean(), turnId: z.string().min(1).brand<"WorkbenchTurnId">(),
}).strict();

export const WorkbenchThreadLifecycleSchema = z.union([
  WorkingLifecycleSchema,
  CanonicalNeedsAttentionLifecycleSchema,
  LegacyNeedsAttentionLifecycleSchema,
  CompletedLifecycleSchema,
  StoppedLifecycleSchema,
  LegacyInterruptedLifecycleSchema,
]).transform((lifecycle) => {
  if (lifecycle.kind === "stopped" && lifecycle.reason === "providerInterrupted") {
    return lifecycle.settled
      ? { kind: "completed" as const, reason: "userCompleted" as const, settled: true }
      : { kind: "needsAttention" as const, reason: "interrupted" as const, settled: false as const, turnId: lifecycle.turnId };
  }
  return lifecycle.kind === "needsAttention" && (
    lifecycle.reason === "turnEnded"
    || lifecycle.reason === "restartRecoveryFailed"
    || lifecycle.reason === "providerSystemError"
  )
    ? { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const }
    : lifecycle;
});
export type WorkbenchThreadLifecycle = z.infer<typeof WorkbenchThreadLifecycleSchema>;

/** A proposal's message and change totals as Git currently records them; per-file changes load with the proposal. */
const WorkbenchGitArcProposalSummarySchema = z.object({
  /** ISO acceptance time of a committed proposal; absent while proposed or when unrecorded. */
  committedAt: z.iso.datetime().optional(),
  committedSha: z.string().regex(/^[a-f0-9]{40,64}$/u).nullable(),
  description: z.string(),
  mode: z.enum(["amend", "commit"]),
  /** Pre-amend commit an accepted amend replaced; permanent history drops its row. Never cached in SQLite. */
  replacedSha: z.string().regex(/^[a-f0-9]{40,64}$/u).optional(),
  title: z.string(),
  /** Null on proposals written before change totals were recorded, and in startup-cache rows not yet re-observed. */
  totals: GitArcChangeTotalsSchema.nullable(),
}).strict();
export type WorkbenchGitArcProposalSummary = z.infer<typeof WorkbenchGitArcProposalSummarySchema>;

const WorkbenchGitArcProposalStateSchema = z.object({
  proposalId: z.string().min(1),
  rootId: z.string().min(1).optional(),
  status: z.enum(["committed", "proposed"]),
  /** Absent until observed from Git: older daemons and SQLite startup-cache reads omit it. */
  summary: WorkbenchGitArcProposalSummarySchema.optional(),
}).strict();
export type WorkbenchGitArcProposalState = z.infer<typeof WorkbenchGitArcProposalStateSchema>;

export const WorkbenchThreadGitCommitSchema = z.object({
  /** ISO commit time; absent until recorded or backfilled from Git. */
  committedAt: z.iso.datetime().optional(),
  commitSha: z.string().regex(/^[a-f0-9]{40,64}$/u),
  description: z.string(),
  historyIndex: z.number().int().nonnegative(),
  rootId: z.string().min(1),
  sourceProposalId: z.string().min(1),
  title: z.string(),
}).strict();
export type WorkbenchThreadGitCommit = z.infer<typeof WorkbenchThreadGitCommitSchema>;
/** What a thread's entry carries per accepted commit: enough to count and group it; details load on demand. */
export const WorkbenchThreadGitCommitRefSchema = WorkbenchThreadGitCommitSchema.pick({
  committedAt: true, commitSha: true, historyIndex: true, rootId: true,
}).strict();
export type WorkbenchThreadGitCommitRef = z.infer<typeof WorkbenchThreadGitCommitRefSchema>;
export const workbenchThreadGitCommitKey = (commit: Pick<WorkbenchThreadGitCommitRef, "commitSha" | "rootId">) =>
  `${commit.rootId}\0${commit.commitSha}`;
/** Keys of accepted commits a live arc still shows as its own committed proposals; accepted history leaves them out. */
export function getWorkbenchLiveCommittedGitCommitKeys(proposals: readonly WorkbenchGitArcProposalState[]): ReadonlySet<string> {
  return new Set(proposals.flatMap(({ rootId, status, summary }) => (
    status === "committed" && rootId && summary?.committedSha ? [workbenchThreadGitCommitKey({ rootId, commitSha: summary.committedSha })] : []
  )));
}
/** What a thread's entry says about its accepted commits; the refs themselves load on demand. */
export const WorkbenchThreadGitCommitHistorySchema = z.object({
  /** Recorded commits the entry's live arc does not already show as committed proposals. */
  count: z.number().int().nonnegative(),
  /** Changes whenever the recorded refs do (a new or replacing commit, a learned time), so views know to re-read them. */
  revision: z.string().min(1),
}).strict();
export type WorkbenchThreadGitCommitHistory = z.infer<typeof WorkbenchThreadGitCommitHistorySchema>;
/** Recorded refs change only by growing, by an amend replacing one with a later index, or by learning a time. */
export function getWorkbenchThreadGitCommitHistory(
  refs: readonly WorkbenchThreadGitCommitRef[],
  liveProposals: readonly WorkbenchGitArcProposalState[],
): WorkbenchThreadGitCommitHistory {
  const live = getWorkbenchLiveCommittedGitCommitKeys(liveProposals);
  let latestIndex = -1;
  let timed = 0;
  for (const ref of refs) {
    latestIndex = Math.max(latestIndex, ref.historyIndex);
    if (ref.committedAt) timed += 1;
  }
  return {
    count: refs.filter(ref => !live.has(workbenchThreadGitCommitKey(ref))).length,
    revision: `${refs.length}.${latestIndex}.${timed}`,
  };
}

/** Own sealed stack layers, bottom first; proposals listed here render inside their layer. Absent means none. */
const WorkbenchGitArcStackLayersSchema = z.array(z.object({
  layerId: z.string().min(1),
  proposalIds: z.array(z.string().min(1)),
  sealedAt: z.string().min(1),
  title: z.string().min(1),
}).strict()).optional();

/** One repository root's part of an arc, by reference: its paths, proposals and layers live on the arc once. */
export const WorkbenchGitArcMemberRefSchema = z.object({
  checkpointCommit: z.string().regex(/^[a-f0-9]{40,64}$/u),
  intentDescription: z.string(),
  intentName: z.string().min(1),
  phase: z.enum(["active", "stashed", "resolved"]),
  repoRoot: z.string().min(1),
  rootId: z.string().min(1),
  rootIds: z.array(z.string().min(1)).min(1),
  threadId: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict();
export type WorkbenchGitArcMemberRef = z.infer<typeof WorkbenchGitArcMemberRefSchema>;
const memberRefFields = Object.keys(WorkbenchGitArcMemberRefSchema.shape);

/**
 * Older daemons, stored arcs and the arc controller's aggregate list whole `members`, each repeating the arc's paths
 * and proposals; readers keep only each member's refs.
 */
function withGitArcMemberRefs(value: unknown) {
  if (!isRecord(value) || !("members" in value)) return value;
  const { members, ...arc } = value;
  if (arc.memberRefs !== undefined || !Array.isArray(members)) return arc;
  return { ...arc, memberRefs: members.map((member: unknown) => {
    const read = withoutLegacyProvider(member);
    return isRecord(read) ? Object.fromEntries(memberRefFields.filter(field => field in read).map(field => [field, read[field]])) : read;
  }) };
}

const workbenchGitArcLifecycleState = {
  /** A running batched acceptance: the proposal landing now and those still queued, in order. Absent when idle; never persisted. */
  acceptance: z.object({
    landingId: z.string().min(1).nullable(),
    queuedIds: z.array(z.string().min(1)),
  }).strict().optional(),
  stackLayers: WorkbenchGitArcStackLayersSchema,
  stashedPaths: z.array(z.string().min(1)).default([]).optional(),
  /** Names of the thread's dirt stashes; they never hold settlement and leave 14 days after it. Absent means none. */
  dirtStashes: z.array(z.string().min(1)).optional(),
  checkpointCommit: z.string().regex(/^[a-f0-9]{40,64}$/u),
  intentDescription: z.string(),
  intentName: z.string().min(1),
  memberRefs: z.array(WorkbenchGitArcMemberRefSchema).min(1).optional(),
  proposals: z.array(WorkbenchGitArcProposalStateSchema),
  updatedAt: z.string().min(1),
};

export const WorkbenchGitArcLifecycleStateSchema = z.preprocess(withGitArcMemberRefs, z.discriminatedUnion("phase", [
  z.object({
    ...workbenchGitArcLifecycleState,
    claimedPaths: z.array(z.string().min(1)).min(1),
    phase: z.literal("active"),
  }).strict(),
  z.object({
    ...workbenchGitArcLifecycleState,
    claimedPaths: z.array(z.string().min(1)).length(0),
    phase: z.literal("stashed"),
    stashedPaths: z.array(z.string().min(1)).min(1),
  }).strict(),
  z.object({
    ...workbenchGitArcLifecycleState,
    claimedPaths: z.array(z.string().min(1)).length(0),
    phase: z.literal("resolved"),
  }).strict(),
]));
export type WorkbenchGitArcLifecycleState = z.infer<typeof WorkbenchGitArcLifecycleStateSchema>;

/** Only live claims hold settlement; saved work survives it until eviction. */
export function gitArcPreventsThreadSettlement(gitArc: WorkbenchGitArcClaimFacts | null | undefined) {
  return getWorkbenchGitArcClaimCounts(gitArc).claimed > 0;
}

/** Whether an arc still holds saved work (an arc stash or dirt stashes) that settlement leaves for later eviction. */
export function gitArcHoldsSavedWork(gitArc: (WorkbenchGitArcClaimFacts & { dirtStashes?: readonly string[]; phase: string }) | null | undefined) {
  return Boolean(getWorkbenchGitArcClaimCounts(gitArc).stashed || gitArc?.phase === "stashed" || gitArc?.dirtStashes?.length);
}

export const WorkbenchGitArcPlanStateSchema = z.object({
  checkpointCommit: z.string().regex(/^[a-f0-9]{40,64}$/u),
  intentDescription: z.string(),
  intentName: z.string().min(1),
  members: z.array(z.preprocess(withoutLegacyProvider, z.object({
    checkpointCommit: z.string().regex(/^[a-f0-9]{40,64}$/u),
    intentDescription: z.string(),
    intentName: z.string().min(1),
    repoRoot: z.string().min(1),
    rootId: z.string().min(1),
    rootIds: z.array(z.string().min(1)).min(1),
    scopePaths: z.array(z.string().min(1)),
    threadId: z.string().min(1),
    updatedAt: z.string().min(1),
  }).strict())).min(1).optional(),
  scopePaths: z.array(z.string().min(1)),
  updatedAt: z.string().min(1),
}).strict();
export type WorkbenchGitArcPlanState = z.infer<typeof WorkbenchGitArcPlanStateSchema>;

const WorkbenchUserInputOptionSchema = z.object({
  description: z.string(),
  label: z.string(),
}).strict();
const WorkbenchUserInputQuestionSchema = z.object({
  allowOther: z.boolean(),
  header: z.string(),
  id: z.string().min(1),
  isSecret: z.boolean(),
  options: z.array(WorkbenchUserInputOptionSchema),
  question: z.string(),
  reaction: z.literal(true).optional(),
}).strict();
export const WorkbenchUserInputRequestSchema = z.object({
  id: z.string().min(1),
  permission: WorkbenchPermissionSubjectSchema.optional(),
  questions: z.array(WorkbenchUserInputQuestionSchema).min(1),
  submitLabel: z.string(),
  summary: z.string(),
  title: z.string(),
}).strict();
export const WorkbenchUserInputResponseSchema = z.object({
  answers: z.record(z.string(), z.object({ answers: z.array(z.string()) }).strict()),
}).strict();

export const WorkbenchDurableQuestionnaireSchema = z.object({
  itemId: z.string().nullable(),
  request: WorkbenchUserInputRequestSchema,
  requestKey: z.string().min(1),
  turnId: z.string().brand<"WorkbenchTurnId">().nullable(),
}).strict();
export type WorkbenchDurableQuestionnaire = z.infer<typeof WorkbenchDurableQuestionnaireSchema>;

/** A questionnaire the agent asked without waiting: a thread fact, never pending input. */
export const WorkbenchBackgroundQuestionnaireSchema = z.object({
  /** Serial within its thread, as agents name it. */
  id: z.number().int().positive(),
  requestKey: z.string().min(1),
  request: WorkbenchUserInputRequestSchema,
  /** The newest narrative item when it was asked (the agent's lead-in); null when the thread had none. */
  askedAfterItemId: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
  /** The agent waits on it now, so it is also the thread's pending questionnaire under the same request key. */
  waiting: z.boolean(),
  /** The user answered it; it stays until the input carrying the answer reaches the agent. */
  answer: z.object({
    response: WorkbenchUserInputResponseSchema,
    delegate: ThreadDelegateSchema.optional(),
    answeredAt: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();
export type WorkbenchBackgroundQuestionnaire = z.infer<typeof WorkbenchBackgroundQuestionnaireSchema>;

export const CommandActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("read"), command: z.string(), name: z.string(), path: z.string() }).strict(),
  z.object({ type: z.literal("listFiles"), command: z.string(), path: z.string().nullable() }).strict(),
  z.object({ type: z.literal("search"), command: z.string(), query: z.string().nullable(), path: z.string().nullable() }).strict(),
  z.object({ type: z.literal("unknown"), command: z.string() }).strict(),
]);
/** A live approval prompt: never durable, it exists only while its provider request waits. */
export const WorkbenchPendingApprovalSchema = z.object({
  itemId: z.string().nullable(),
  request: WorkbenchUserInputRequestSchema.extend({
    approval: z.object({
      command: z.object({
        command: z.string(), commandActions: z.array(CommandActionSchema), cwd: z.string(),
        justification: z.string().optional(), networkTarget: z.string().optional(),
      }).strict().optional(),
      files: z.object({ action: z.enum(["claim", "write"]), paths: z.array(z.string()) }).strict().optional(),
      review: z.discriminatedUnion("outcome", [
        z.object({ outcome: z.literal("manual"), assessment: z.string(), rationale: z.string().nullable() }).strict(),
        z.object({ outcome: z.literal("failed"), error: z.string() }).strict(),
      ]).optional(),
      requester: z.string().min(1).optional(),
    }).strict().optional(),
  }).strict(),
  requestKey: z.string().min(1),
  turnId: z.string().nullable(),
}).strict();

/** A live wb shell that waited for an expensive slot: queue start, and admission once it starts. */
export const WorkbenchShellQueueEntrySchema = z.object({
  admittedAt: z.number().nullable(),
  /** Every transcript reference naming the shell's item. */
  itemReferences: z.array(z.string()),
  queuedAt: z.number(),
}).strict();
export type WorkbenchShellQueueEntry = z.infer<typeof WorkbenchShellQueueEntrySchema>;

/** A running wb shell's newest output; its completed item carries all of it. */
export const WorkbenchShellOutputEntrySchema = z.object({
  /** Every transcript reference naming the shell's item. */
  itemReferences: z.array(z.string()),
  tail: z.string(),
}).strict();
export type WorkbenchShellOutputEntry = z.infer<typeof WorkbenchShellOutputEntrySchema>;

/** A running wb shell whose call already answered, by one transcript reference naming its item. */
export const WorkbenchBackgroundShellSchema = z.object({
  reference: z.string(),
  /** Null for shells that yielded before their command was kept. */
  command: z.string().nullable(),
}).strict();
export type WorkbenchBackgroundShell = z.infer<typeof WorkbenchBackgroundShellSchema>;

/** Live provider facts per family thread that thread state does not own; unknown keys are dropped so older browsers survive newer servers. */
export const ThreadRuntimeSchema = z.object({
  tokenUsage: ThreadTokenUsageSchema.nullable(),
  /** Why the thread's next send compacts first, null when it will not; absent from daemons that predate it. */
  autoCompactCause: ThreadAutoCompactCauseSchema.nullable().optional(),
  /** Whether the provider runs the thread's latest turn; absent from daemons that predate it. */
  turnLive: z.boolean().optional(),
  pendingApproval: WorkbenchPendingApprovalSchema.nullable().optional(),
  /** Live shells that waited in the expensive queue; absent from daemons that predate it. */
  shellQueue: z.array(WorkbenchShellQueueEntrySchema).optional(),
  /** Running shells' newest output; absent from daemons that predate it. */
  shellOutput: z.array(WorkbenchShellOutputEntrySchema).optional(),
  /** Every transcript reference naming a running shell whose call already answered, with its command; absent from daemons that predate it. */
  backgroundShells: z.array(WorkbenchBackgroundShellSchema).optional(),
  /** The user-set Workbench goal; absent from daemons that predate goals. */
  goal: WorkbenchThreadGoalSchema.nullable().optional(),
  skills: z.array(WorkbenchThreadSkillSchema).optional(),
  /** Follow-up todos; absent from daemons that predate todos. */
  todos: z.array(WorkbenchThreadTodoSchema).optional(),
  /** Questionnaires the agent asked without waiting, by serial; absent from daemons that predate them. */
  backgroundQuestionnaires: z.array(WorkbenchBackgroundQuestionnaireSchema).optional(),
  /** Feedback the thread was launched to address; absent from daemons that predate it. */
  addressedFeedback: z.array(WorkbenchThreadAddressedFeedbackSchema).optional(),
  /** Tasks the thread sliced up to the user, pending first; absent from daemons that predate them. */
  taskSlices: z.array(WorkbenchTaskSliceSchema).optional(),
  /** Remote threads, folders and feedback sources the user approved for this thread, including revoked ones. */
  networkHistory: z.array(NetworkHistoryEntrySchema).optional(),
  /** Standing permissions the user's Always answers gave this thread, including revoked ones; absent from daemons that predate them. */
  grants: z.array(ThreadGrantSchema).optional(),
  /** MCP event subscriptions the thread holds; absent from daemons that predate them. */
  eventSubscriptions: z.array(WorkbenchThreadEventSubscriptionSchema).optional(),
});
export type ThreadRuntime =z.infer<typeof ThreadRuntimeSchema>;
export const ThreadRuntimeRecordSchema = z.record(z.string().min(1), ThreadRuntimeSchema);

/** How the user set a background questionnaire aside unanswered: thrown away, or kept as a thread todo. */
export const WorkbenchQuestionnaireSetAsideSchema = z.enum(["dismissed", "todo"]);
export type WorkbenchQuestionnaireSetAside = z.infer<typeof WorkbenchQuestionnaireSetAsideSchema>;

export const WorkbenchQuestionnaireHistoryEntrySchema = WorkbenchDurableQuestionnaireSchema.extend({
  insertAfterItemId: z.string().nullable(),
  insertAfterItemIndex: z.number().int().nonnegative().nullable(),
  resolvedAt: z.number().int().nonnegative(),
  response: WorkbenchUserInputResponseSchema,
  threadId: z.string().min(1),
  turnId: z.string().min(1).brand<"WorkbenchTurnId">(),
  /** The personal agent thread that answered for the user; absent when the user answered. */
  delegate: ThreadDelegateSchema.optional(),
  /** A background questionnaire's lead-in: the agent message it was asked after. */
  askedAfterItemId: z.string().min(1).optional(),
  /** A background questionnaire the user set aside unanswered. */
  setAside: WorkbenchQuestionnaireSetAsideSchema.optional(),
}).strict();
export type WorkbenchQuestionnaireHistoryEntryState = z.infer<typeof WorkbenchQuestionnaireHistoryEntrySchema>;

type PendingInputLifecycle = Extract<WorkbenchThreadLifecycle, { reason: "pendingInput" }>;
/** A durable questionnaire exists only while its thread waits on it in pendingInput. */
type WorkbenchQuestionnaireWait =
  | { lifecycle: PendingInputLifecycle; pendingQuestionnaire: WorkbenchDurableQuestionnaire }
  | { lifecycle: WorkbenchThreadLifecycle; pendingQuestionnaire?: null };
type WithQuestionnaireWait<Entry> = Entry extends unknown
  ? Omit<Entry, "lifecycle" | "pendingQuestionnaire"> & WorkbenchQuestionnaireWait
  : never;
/** Lifecycle is optional only because non-strict consumers (the daemon) see every zod field as optional. */
type QuestionnaireWaitSource = { lifecycle?: WorkbenchThreadLifecycle; pendingQuestionnaire?: WorkbenchDurableQuestionnaire | null };

function dismissQuestionnaire<Entry extends QuestionnaireWaitSource>(entry: Entry, lifecycle: WorkbenchThreadLifecycle) {
  return { ...entry, lifecycle, pendingQuestionnaire: null } as unknown as WithQuestionnaireWait<Entry>;
}

/**
 * Repairs any stored or received entry into a legal questionnaire wait. Other attention keeps waiting on the
 * question; working, completed and stopped mean a new turn, completion or stop already dismissed it.
 */
export function settleWorkbenchQuestionnaireWait<Entry extends QuestionnaireWaitSource>(entry: Entry): WithQuestionnaireWait<Entry> {
  const { lifecycle, pendingQuestionnaire } = entry;
  if (!pendingQuestionnaire || !lifecycle || (lifecycle.kind === "needsAttention" && lifecycle.reason === "pendingInput")) {
    return entry as unknown as WithQuestionnaireWait<Entry>;
  }
  if (lifecycle.kind !== "needsAttention") return dismissQuestionnaire(entry, lifecycle);
  const turnId = getWorkbenchLifecycleTurnId(lifecycle) ?? pendingQuestionnaire.turnId;
  return {
    ...entry,
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: pendingQuestionnaire.requestKey, settled: false, ...(turnId ? { turnId } : {}) },
  } as unknown as WithQuestionnaireWait<Entry>;
}

/** Moves an entry to `lifecycle`; its questionnaire survives only while that lifecycle still waits on it. */
export function withWorkbenchThreadLifecycle<Entry extends QuestionnaireWaitSource>(
  entry: Entry, lifecycle: WorkbenchThreadLifecycle,
): WithQuestionnaireWait<Entry> {
  const question = entry.pendingQuestionnaire;
  return !question || (lifecycle.kind === "needsAttention" && lifecycle.reason === "pendingInput" && lifecycle.requestKey === question.requestKey)
    ? { ...entry, lifecycle } as unknown as WithQuestionnaireWait<Entry>
    : dismissQuestionnaire(entry, lifecycle);
}

const VisibleMetadataSchema = z.object({ archived: z.literal(false), pinned: z.boolean(), snoozed: z.boolean() }).strict();
const ArchivedMetadataSchema = z.object({ archived: z.literal(true), pinned: z.literal(false), snoozed: z.literal(false) }).strict();
const TopLevelMetadataSchema = z.union([VisibleMetadataSchema, ArchivedMetadataSchema]);

const SidebarCommonSchema = z.object({ activityAt: z.number().int().nonnegative(), title: z.string() }).strict();
/** Live projection of what an idle-looking thread waits on: subagents, MCP events, or another long wait. */
const WorkbenchThreadWaitingForSchema = z.enum(["subagents", "events", "claims", "other"]);
export type WorkbenchThreadWaitingFor = z.infer<typeof WorkbenchThreadWaitingForSchema>;
const DraftEntrySchema = SidebarCommonSchema.extend({
  draft: WorkbenchThreadDraftSchema,
  entryKind: z.literal("draft"),
  metadata: VisibleMetadataSchema,
}).strict();
const TopLevelEntrySchema = SidebarCommonSchema.extend({
  profile: WorkbenchComposerProfileSelectionSchema.nullable().optional(),
  previousTitles: z.array(WorkbenchThreadTitleHistoryEntrySchema).max(4).default([]).optional(),
  entryKind: z.literal("thread"),
  gitArc: WorkbenchGitArcLifecycleStateSchema.nullable().optional(),
  gitArcPlan: WorkbenchGitArcPlanStateSchema.nullable().optional(),
  gitCommitHistory: WorkbenchThreadGitCommitHistorySchema.optional(),
  /** The agent's name, as subagent entries carry theirs; absent until the agent names itself. */
  name: z.string().trim().min(1).optional(),
  /** The thread it was a subagent of until promoted, on any daemon; apps place it beside that parent once. */
  promotedFrom: WorkbenchThreadIdSchema.optional(),
  /** Derived from accepted history on read and latched from live committed proposals; never stored. */
  hasAcceptedCommits: z.literal(true).optional(),
  provider: ThreadProviderSchema,
  threadId: WorkbenchThreadIdSchema,
  /** The app draft launch that created this thread, while the daemon remembers it; that draft lists in its place until accepted. */
  launchId: CanonicalUuidSchema.optional(),
  lifecycle: WorkbenchThreadLifecycleSchema,
  metadata: TopLevelMetadataSchema,
  orderAt: z.number().int().nonnegative().optional(),
  pendingQuestionnaire: WorkbenchDurableQuestionnaireSchema.nullable().optional(),
  waitingFor: WorkbenchThreadWaitingForSchema.optional(),
  /** Live projection: the thread holds MCP event subscriptions, so events start its turns. */
  listening: z.literal(true).optional(),
  waitingOnThreads: DefaultedWaitTargetsSchema,
}).strict();
const SubagentEntryBaseSchema = SidebarCommonSchema.extend({
  profile: WorkbenchComposerProfileSelectionSchema.nullable().optional(),
  previousTitles: z.array(WorkbenchThreadTitleHistoryEntrySchema).max(4).default([]).optional(),
  createdAt: z.number().int().nonnegative(),
  cwd: z.string().min(1),
  directSubagentIndex: z.number().int().nonnegative(),
  entryKind: z.literal("subagent"),
  gitArc: WorkbenchGitArcLifecycleStateSchema.nullable().optional(),
  gitArcPlan: WorkbenchGitArcPlanStateSchema.nullable().optional(),
  gitCommitHistory: WorkbenchThreadGitCommitHistorySchema.optional(),
  lifecycle: WorkbenchThreadLifecycleSchema,
  name: z.string().trim().min(1),
  parentThreadId: WorkbenchThreadIdSchema,
  /** Set when the parent lives on another daemon; absent for same-daemon children. */
  parentDaemonId: DaemonIdSchema.optional(),
  parentHostname: z.string().max(512).optional(),
  /** The user follows it in the sidebar and works with it directly; its parent may only message or settle it. */
  forwarded: z.boolean(),
  profileId: z.string(),
  profileName: z.string(),
  projectId: z.string().min(1).brand<"ProjectId">(),
  pendingQuestionnaire: WorkbenchDurableQuestionnaireSchema.nullable().optional(),
  provider: ThreadProviderSchema,
  threadId: WorkbenchThreadIdSchema,
  updatedAt: z.number().int().nonnegative(),
  waitingFor: WorkbenchThreadWaitingForSchema.optional(),
}).strict();
const SubagentEntrySchema = SubagentEntryBaseSchema.transform(settleWorkbenchQuestionnaireWait);

/**
 * Untransformed entry variants, so derived row contracts can omit fields; reapply `settleWorkbenchQuestionnaireWait` to every
 * thread and subagent derivative.
 */
export const WorkbenchThreadSidebarEntryVariants = {
  draft: DraftEntrySchema, thread: TopLevelEntrySchema, subagent: SubagentEntryBaseSchema,
};

export const WorkbenchThreadSidebarEntrySchema = z.preprocess(fromLegacySidebarEntry, z.discriminatedUnion("entryKind", [
  DraftEntrySchema, TopLevelEntrySchema.transform(settleWorkbenchQuestionnaireWait), SubagentEntrySchema,
]));
export type WorkbenchThreadSidebarEntry = z.infer<typeof WorkbenchThreadSidebarEntrySchema>;
export type WorkbenchTopLevelThreadSidebarEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>;

export const WorkbenchThreadSidebarSnapshotSchema = z.object({
  displayOrder: WorkbenchThreadDisplayOrderSchema.optional(),
  entries: z.array(WorkbenchThreadSidebarEntrySchema),
  error: z.string().max(500).nullable(),
  freshness: z.enum(["loading", "fresh", "partial"]),
  projectId: z.string().min(1).brand<"ProjectId">(),
  reloadDirt: WorkbenchReloadDirtSnapshotSchema.optional(),
  revision: z.number().int().nonnegative(),
}).strict();
export type WorkbenchThreadSidebarSnapshot = z.infer<typeof WorkbenchThreadSidebarSnapshotSchema>;

export const WorkbenchProjectThreadSidebarsSchema = z.object({
  projects: z.array(WorkbenchThreadSidebarSnapshotSchema),
}).strict();
export type WorkbenchProjectThreadSidebars = z.infer<typeof WorkbenchProjectThreadSidebarsSchema>;

export const WorkbenchProjectThreadSummaryCountsSchema = z.object({
  completed: z.number().int().nonnegative(),
  needsAttention: z.number().int().nonnegative(),
  needsAttentionActive: z.number().int().nonnegative(),
  proposedCommit: z.number().int().nonnegative(),
  stopped: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative().optional(),
  working: z.number().int().nonnegative(),
}).strict();
export type WorkbenchProjectThreadSummaryCounts = z.infer<typeof WorkbenchProjectThreadSummaryCountsSchema>;

const WorkbenchProjectThreadSummaryStatusSchema = z.enum(["completed", "needsAttention", "needsAttentionActive", "proposedCommit", "stopped", "waiting", "working"]);

export const WorkbenchProjectThreadSummaryEntrySchema = z.preprocess(fromLegacyThreadIdentity, z.object({
  activityAt: z.number().int().nonnegative(),
  provider: ThreadProviderSchema,
  status: WorkbenchProjectThreadSummaryStatusSchema,
  threadId: WorkbenchThreadIdSchema,
  title: z.string(),
}).strict());
export type WorkbenchProjectThreadSummaryEntry = z.infer<typeof WorkbenchProjectThreadSummaryEntrySchema>;

const PinnedMetadataSchema = z.object({
  archived: z.literal(false),
  pinned: z.literal(true),
  snoozed: z.literal(false),
}).strict();
const PinnedDraftSummaryEntrySchema = SidebarCommonSchema.extend({
  draftId: CanonicalUuidSchema.brand<"DraftId">(),
  entryKind: z.literal("draft"),
  hasImages: z.boolean().default(false),
  /** Attached non-image files, shown beside the paperclip. */
  fileCount: z.number().int().nonnegative().default(0),
  referenceKinds: z.array(DraftReferenceKindSchema).optional(),
  metadata: PinnedMetadataSchema,
  status: z.literal("draft"),
}).strict();
const sidebarArcCommit = z.string().regex(/^[a-f0-9]{40,64}$/u);
const sidebarArcCount = z.number().int().nonnegative().optional();
/** Older daemons send paths instead of counts; rows accept both and read them through getWorkbenchGitArcClaimCounts. */
const sidebarArcPaths = z.array(z.string().min(1)).optional();
const sidebarArcProposals = z.array(z.object({
  proposalId: z.string().min(1), rootId: z.string().min(1).optional(), status: z.enum(["committed", "proposed"]),
}).strict());
export const WorkbenchSidebarGitArcSchema = z.object({
  phase: z.enum(["active", "stashed", "resolved"]), checkpointCommit: sidebarArcCommit, proposals: sidebarArcProposals,
  claimCount: sidebarArcCount, claimedPaths: sidebarArcPaths, stashCount: sidebarArcCount, stashedPaths: sidebarArcPaths,
}).strict();
export type WorkbenchSidebarGitArc = z.infer<typeof WorkbenchSidebarGitArcSchema>;

/** Rows carry counts, never paths: a busy arc's paths would dominate every sidebar push. Already-lean arcs are returned as-is. */
export function projectWorkbenchSidebarGitArc(arc: WorkbenchGitArcLifecycleState | WorkbenchSidebarGitArc): WorkbenchSidebarGitArc {
  if (!("intentName" in arc)) return arc;
  const { claimed, stashed } = getWorkbenchGitArcClaimCounts(arc);
  return {
    phase: arc.phase, checkpointCommit: arc.checkpointCommit, claimCount: claimed, ...(stashed ? { stashCount: stashed } : {}),
    proposals: arc.proposals.map(({ proposalId, rootId, status }) => (rootId ? { proposalId, rootId, status } : { proposalId, status })),
  };
}
/** Built by the app from a pinned thread's lean row, so it carries the row's lean Git work. */
const PinnedTopLevelSummaryEntrySchema = SidebarCommonSchema.extend({
  canCompleteQuestionnaire: z.boolean().default(false),
  entryKind: z.literal("thread"),
  gitArc: WorkbenchSidebarGitArcSchema.nullable().optional(),
  hasAcceptedCommits: z.literal(true).optional(),
  lifecycle: WorkbenchThreadLifecycleSchema,
  metadata: PinnedMetadataSchema,
  provider: ThreadProviderSchema,
  status: WorkbenchProjectThreadSummaryStatusSchema,
  threadId: WorkbenchThreadIdSchema,
  waitingFor: WorkbenchThreadWaitingForSchema.optional(),
  waitingOnThreads: DefaultedWaitTargetsSchema,
}).strict();
export const WorkbenchPinnedThreadSummaryEntrySchema = z.discriminatedUnion("entryKind", [
  PinnedDraftSummaryEntrySchema,
  PinnedTopLevelSummaryEntrySchema,
]);
export type WorkbenchPinnedThreadSummaryEntry = z.infer<typeof WorkbenchPinnedThreadSummaryEntrySchema>;

export const WorkbenchProjectThreadSummarySchema = z.object({
  counts: WorkbenchProjectThreadSummaryCountsSchema,
  lastThreadUpdateAt: z.number().int().nonnegative().nullable(),
  projectId: z.string().min(1).brand<"ProjectId">(),
  revision: z.number().int().nonnegative(),
  unsettledThreads: z.array(WorkbenchProjectThreadSummaryEntrySchema),
}).strict();
export type WorkbenchProjectThreadSummary = z.infer<typeof WorkbenchProjectThreadSummarySchema>;

export const WorkbenchProjectThreadSummariesSchema = z.object({
  projects: z.array(WorkbenchProjectThreadSummarySchema),
}).strict();
export type WorkbenchProjectThreadSummaries = z.infer<typeof WorkbenchProjectThreadSummariesSchema>;

export const WorkbenchHomeThreadDisplayOrderSchema = ThreadDisplayLayoutSchema;
export type WorkbenchHomeThreadDisplayOrder = z.infer<typeof WorkbenchHomeThreadDisplayOrderSchema>;

export const WorkbenchHomeThreadDisplayOrderSnapshotSchema = z.object({
  displayOrder: WorkbenchHomeThreadDisplayOrderSchema,
  revision: z.number().int().nonnegative(),
  updateKind: z.literal("homeThreadDisplayOrder"),
}).strict();
export type WorkbenchHomeThreadDisplayOrderSnapshot = z.infer<typeof WorkbenchHomeThreadDisplayOrderSnapshotSchema>;

const observedClaimMatches = z.array(z.preprocess(withoutLegacyProvider, z.object({
  threadId: WorkbenchThreadIdSchema, paths: z.array(z.string().min(1)),
}).strict()));
const observedClaimScope = z.object({ active: observedClaimMatches, planned: observedClaimMatches }).strict().nullable();
/** Null scopes mean the thread has no plan, or no stash. */
export const WorkbenchObservedClaimIntersectionsSchema = z.object({ plan: observedClaimScope, stashed: observedClaimScope }).strict();
export type WorkbenchObservedClaimIntersections = z.infer<typeof WorkbenchObservedClaimIntersectionsSchema>;

export const WorkbenchThreadObservationSnapshotSchema = z.object({
  /** The root's intersections with other top-level threads' claims and plans; older daemons omit it. */
  claimIntersections: WorkbenchObservedClaimIntersectionsSchema.optional(),
  entries: z.array(WorkbenchThreadSidebarEntrySchema),
  /** Settled subagents left out by the query's `settledSince`; absent when none were. */
  olderSettledSubagents: z.number().int().positive().optional(),
  error: z.string().max(500).nullable(),
  freshness: z.enum(["loading", "fresh", "partial"]),
  projectId: z.string().min(1).brand<"ProjectId">(),
  revision: z.number().int().nonnegative(),
  /** Live provider facts per listed thread, keyed by thread id; the app adds them from its observation's runtime. */
  runtime: ThreadRuntimeRecordSchema.optional(),
  /** The root's children on other daemons; the app merges their entries in from their own daemons. */
  remoteSubagents: z.array(z.object({ daemonId: DaemonIdSchema, threadId: WorkbenchThreadIdSchema }).strict()).optional(),
  subscriptionId: CanonicalUuidSchema,
  target: z.preprocess(withoutLegacyProvider, WorkbenchObservedThreadTargetSchema),
  updateKind: z.literal("threadObservation"),
  version: z.literal(2),
}).strict().superRefine((observation, context) => {
  if (!observation.entries.length) return;
  const rootId = observation.target.kind === "subagent" ? observation.target.parentThreadId : observation.target.threadId;
  const roots = observation.entries.filter(isWorkbenchFamilyRoot);
  const root = roots.find(entry => entry.threadId === rootId);
  if (!root || roots.some(entry => entry !== root && !(entry.entryKind === "subagent" && entry.parentThreadId === rootId))) {
    context.addIssue({ code: "custom", message: "Observation must contain its requested root.", path: ["entries"] });
  }
  const identities = new Set<string>();
  for (const [index, entry] of observation.entries.entries()) {
    if (entry.entryKind === "draft" || (entry !== root && (entry.entryKind !== "subagent" || entry.parentThreadId !== rootId))) {
      context.addIssue({ code: "custom", message: "Entry does not belong to the observed family.", path: ["entries", index] });
      continue;
    }
    if (identities.has(entry.threadId)) context.addIssue({ code: "custom", message: "Duplicate observed thread identity.", path: ["entries", index] });
    identities.add(entry.threadId);
  }
  if (observation.target.kind === "subagent" && !observation.entries.some(entry => entry.entryKind === "subagent"
    && entry.threadId === observation.target.threadId)) {
    context.addIssue({ code: "custom", message: "Observation must contain its requested subagent.", path: ["entries"] });
  }
});
export type WorkbenchThreadObservationSnapshot = z.infer<typeof WorkbenchThreadObservationSnapshotSchema>;
export const WorkbenchThreadObservationResultSchema = z.object({
  observation: WorkbenchThreadObservationSnapshotSchema,
}).strict();

export const WorkbenchThreadStateSnapshotSchema = WorkbenchThreadObservationSnapshotSchema;
export type WorkbenchThreadStateSnapshot = z.infer<typeof WorkbenchThreadStateSnapshotSchema>;

export const WorkbenchThreadStateMutationResultSchema = z.object({
  accepted: z.boolean(),
  revision: z.number().int().nonnegative(),
}).strict();
export type WorkbenchThreadStateMutationResult = z.infer<typeof WorkbenchThreadStateMutationResultSchema>;

export const WorkbenchThreadTitleMutationResultSchema = z.object({
  ok: z.literal(true),
  threadId: WorkbenchThreadIdSchema,
  title: z.string().trim().min(1),
}).strict();
export type WorkbenchThreadTitleMutationResult = z.infer<typeof WorkbenchThreadTitleMutationResultSchema>;

const ProjectRequestBase = z.object({ projectId: ProjectIdSchema }).strict();
/** Apps before forwarding sent `pin/set` with `pinned` (the old subagent lock). */
function fromLegacyLockRequest(value: unknown) {
  if (!isRecord(value) || value.method !== "workbench/thread-state/pin/set") return value;
  const { pinned, ...rest } = value;
  return { ...rest, method: "workbench/thread-state/forward/set", forwarded: pinned };
}

export const WorkbenchThreadStateRequestSchema = z.preprocess(value => fromLegacyLockRequest(withoutLegacyProvider(value)), z.discriminatedUnion("method", [
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/title/set"), title: z.string().trim().min(1) }),
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/title/dismiss"), title: z.string().trim().min(1) }),
  /** Forwards a subagent to the user or takes it back; sidebar-thread pins are app-owned and never reach daemons. */
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/forward/set"), forwarded: z.boolean() }),
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/settle") }),
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/restore") }),
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/status/set"), status: z.enum(["needsAttention", "completed", "stopped"]) }),
  /** Mark stopped and dismiss the pending questionnaire, which must be the one `requestKey` names. */
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/stop"), requestKey: z.string().min(1).optional() }),
  /** Interrupt the turn holding this questionnaire and keep waiting on it. */
  ProjectRequestBase.extend({ threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/questionnaire/hold"), requestKey: z.string().min(1) }),
  ProjectRequestBase.extend({ archived: z.boolean(), threadId: WorkbenchThreadIdSchema, method: z.literal("workbench/thread-state/archive/set") }),
]));
export type WorkbenchThreadStateRequest = z.infer<typeof WorkbenchThreadStateRequestSchema>;

export type WorkbenchThreadSidebarGroup = "pinned" | "main" | "snoozed" | "settled" | "archived" | "hidden";

export function normalizeWorkbenchTimestampMs(timestamp: number) {
  return Math.trunc(timestamp < 100_000_000_000 ? timestamp * 1000 : timestamp);
}

const UUID_TITLE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DEFAULT_THREAD_TITLE_PATTERN = /^new thread$/iu;

function normalizeThreadTitleCandidate(value: string | null | undefined, maxLength = 80) {
  const firstLine = value?.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? "";
  const title = firstLine.replace(/\s+/gu, " ");
  return title.length <= maxLength ? title : `${title.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function resolveWorkbenchThreadTitle({
  fallback = "New thread",
  id,
  name,
  preview,
}: {
  fallback?: string;
  id: string;
  name: string | null | undefined;
  preview: string | null | undefined;
}) {
  const normalizedId = id.trim();
  const normalizedName = normalizeThreadTitleCandidate(name);
  if (normalizedName && normalizedName !== normalizedId && !UUID_TITLE_PATTERN.test(normalizedName) && !DEFAULT_THREAD_TITLE_PATTERN.test(normalizedName)) {
    return normalizedName;
  }
  const normalizedPreview = normalizeThreadTitleCandidate(preview);
  return normalizedPreview && normalizedPreview !== normalizedId ? normalizedPreview : fallback;
}

// List helpers read only row fields; full entries are structurally assignable to lean rows.
type SidebarRow = WorkbenchThreadSidebarRow;
type TopLevelSidebarRow = Extract<SidebarRow, { entryKind: "thread" }>;

/**
 * The name a managed subagent's instructions and tools are built for; null for threads and forwarded subagents, which work
 * with the user under a top-level agent's instructions and tools.
 */
export function getManagedSubagentName(entry: SidebarRow | WorkbenchThreadSidebarEntry | null | undefined) {
  return isManagedSubagent(entry) ? entry.name : null;
}

/** A subagent its parent manages: every subagent until it is forwarded to the user. */
export function isManagedSubagent<Entry extends { entryKind: string; forwarded?: boolean }>(
  entry: Entry | null | undefined,
): entry is Extract<Entry, { entryKind: "subagent" }> {
  return entry?.entryKind === "subagent" && !entry.forwarded;
}

/** Whose turn rules a thread's lifecycle follows: a managed subagent's parent reads its ends, everyone else works with the user. */
export function getWorkbenchLifecycleRole(entry: { entryKind: string; forwarded?: boolean }): WorkbenchLifecycleRole {
  return isManagedSubagent(entry) ? "subagent" : "thread";
}
export type WorkbenchLifecycleRole = "thread" | "subagent";

/** A thread that opens as its own family view: a top-level thread or a forwarded subagent; managed subagents live in their parent's. */
export function isWorkbenchFamilyRoot<Entry extends { entryKind: string; forwarded?: boolean }>(
  entry: Entry | null | undefined,
): entry is Exclude<Entry, { entryKind: "draft" }> {
  return Boolean(entry && entry.entryKind !== "draft" && !isManagedSubagent(entry));
}

/** A thread the user works with directly and can still act on (status, questionnaire holds): an unarchived family root. */
export function isWorkbenchUserThreadActionable<Entry extends { entryKind: string; forwarded?: boolean; metadata?: { archived: boolean } }>(
  entry: Entry | null | undefined,
): entry is Exclude<Entry, { entryKind: "draft" }> {
  return isWorkbenchFamilyRoot(entry) && !(entry.entryKind === "thread" && entry.metadata?.archived);
}

/** Where a thread opens: its own view, or a managed subagent's tab in its parent's view. */
export function getThreadEntryRouteTarget(
  entry: { entryKind: "thread" | "subagent"; threadId: WorkbenchThreadId; forwarded?: boolean; parentThreadId?: WorkbenchThreadId },
): Extract<WorkbenchThreadTarget, { kind: "provider" | "subagent" }> {
  return entry.entryKind === "subagent" && !entry.forwarded && entry.parentThreadId
    ? { kind: "subagent", parentThreadId: entry.parentThreadId, threadId: entry.threadId }
    : { kind: "provider", threadId: entry.threadId };
}

export function getThreadSidebarGroup(entry: SidebarRow): WorkbenchThreadSidebarGroup {
  if (entry.entryKind !== "subagent" && entry.metadata.archived) return "archived";
  if (entry.entryKind !== "draft" && entry.lifecycle.settled) return "settled";
  if (entry.entryKind === "subagent") return "main";
  if (entry.metadata.snoozed) return "snoozed";
  return entry.metadata.pinned ? "pinned" : "main";
}

/**
 * An active-list thread tucked into the Working section for its turn: working and unpinned, with no forwarded subagent
 * needing attention under it.
 */
export function isThreadTuckedForTurn(entry: SidebarRow | undefined) {
  return entry?.entryKind === "thread" && entry.lifecycle.kind === "working" && getThreadSidebarGroup(entry) === "main"
    && !entry.forwardedAttention;
}

export function hasUnarchivedSidebarWork(entries: readonly SidebarRow[]) {
  return entries.some(entry => entry.entryKind !== "subagent" && !entry.metadata.archived);
}

/** Thread-owned work that holds settlement like live claims: required todos, addressed feedback not yet resolved or detached, and pending task slices. */
export type WorkbenchThreadSettlementHold = "requiredTodos" | "addressedFeedback" | "taskSlices";
/** The counts a thread's summary facts carry for its settlement holds. */
type SettlementHoldFacts = { addressedFeedbackCount?: number; pendingTaskSliceCount?: number; requiredTodoCount?: number };

export function getWorkbenchThreadSettlementHold(facts: SettlementHoldFacts = {}): WorkbenchThreadSettlementHold | null {
  return facts.requiredTodoCount ? "requiredTodos" : facts.addressedFeedbackCount ? "addressedFeedback"
    : facts.pendingTaskSliceCount ? "taskSlices" : null;
}

/** `facts` are the thread's summary facts. */
export function isWorkbenchThreadSettlementAvailable(entry: SidebarRow, facts: SettlementHoldFacts = {}) {
  return entry.entryKind !== "draft"
    && !entry.waitingFor
    && !entry.lifecycle.settled
    && (entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped")
    && !gitArcPreventsThreadSettlement(entry.gitArc)
    && !getWorkbenchThreadSettlementHold(facts);
}


export function groupWorkbenchThreadSidebarEntries<Entry extends SidebarRow>(entries: readonly Entry[]) {
  const visibleEntries = entries.filter((entry): entry is Exclude<Entry, { entryKind: "subagent" }> =>
    getThreadSidebarGroup(entry) !== "hidden" && entry.entryKind !== "subagent");
  return {
    archivedEntries: visibleEntries.filter((entry) => getThreadSidebarGroup(entry) === "archived"),
    mainEntries: visibleEntries.filter((entry) => getThreadSidebarGroup(entry) === "main"),
    pinnedEntries: visibleEntries.filter((entry) => getThreadSidebarGroup(entry) === "pinned"),
    settledEntries: visibleEntries.filter((entry) => getThreadSidebarGroup(entry) === "settled"),
    snoozedEntries: visibleEntries.filter((entry) => getThreadSidebarGroup(entry) === "snoozed"),
  };
}

export interface WorkbenchThreadClaimIntersections<Entry = Extract<WorkbenchThreadSidebarRow, { entryKind: "thread" }>> {
  activeEntries: Array<{ entry: Entry; paths: string[] }>;
  hasScope: boolean;
  plannedEntries: Array<{ entry: Entry; paths: string[] }>;
}

export const EMPTY_WORKBENCH_THREAD_CLAIM_INTERSECTIONS: WorkbenchThreadClaimIntersections<never> = {
  activeEntries: [],
  hasScope: false,
  plannedEntries: [],
};

type TopLevelSidebarEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>;

function orderWorkbenchTopLevelThreadEntries<Entry extends SidebarRow>(entries: readonly Entry[]) {
  const grouped = groupWorkbenchThreadSidebarEntries(entries);
  return [...grouped.pinnedEntries, ...grouped.mainEntries, ...grouped.snoozedEntries, ...grouped.settledEntries];
}

/** Needs full entries, so it runs on the daemon: rows carry only claim counts. */
export function getWorkbenchThreadClaimIntersections(
  entries: readonly WorkbenchThreadSidebarEntry[],
  threadId: string,
  scope: "plan" | "stashed",
): WorkbenchThreadClaimIntersections<TopLevelSidebarEntry> {
  // A forwarded subagent's own view shows its intersections with top-level threads, like a top-level thread's does.
  const owner = entries.find(entry => isWorkbenchFamilyRoot(entry) && entry.threadId === threadId) as Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> | undefined;
  const scopePaths = scope === "stashed"
    ? owner?.gitArc?.stashedPaths ?? []
    : owner?.gitArcPlan?.scopePaths ?? [];
  if (!scopePaths.length) return EMPTY_WORKBENCH_THREAD_CLAIM_INTERSECTIONS;
  const scopeIndex = new GitArcPathSet(scopePaths);
  const candidates = entries.filter((entry): entry is TopLevelSidebarEntry => entry.entryKind === "thread" && entry.threadId !== threadId);
  const intersect = (selectPaths: (entry: TopLevelSidebarEntry) => readonly string[]) => (
    orderWorkbenchTopLevelThreadEntries(candidates).flatMap((entry) => {
      const paths = [...new Set(selectPaths(entry).flatMap((candidatePath) => (
        scopeIndex.overlapping(candidatePath)
          .map((scopePath) => candidatePath.length >= scopePath.length ? candidatePath : scopePath)
      )))];
      return paths.length ? [{ entry, paths }] : [];
    })
  );
  return {
    activeEntries: intersect((entry) => entry.gitArc?.claimedPaths ?? []),
    hasScope: true,
    plannedEntries: scope === "stashed" ? [] : intersect((entry) => entry.gitArcPlan?.scopePaths ?? []),
  };
}

/** A thread's plan and stash intersections, for its thread observation; other threads' paths never reach rows. */
export function projectWorkbenchThreadClaimIntersections(
  entries: readonly WorkbenchThreadSidebarEntry[],
  threadId: string,
): WorkbenchObservedClaimIntersections {
  const scoped = (scope: "plan" | "stashed") => {
    const found = getWorkbenchThreadClaimIntersections(entries, threadId, scope);
    const ids = ({ entry, paths }: (typeof found.activeEntries)[number]) => ({ threadId: entry.threadId, paths });
    return found.hasScope ? { active: found.activeEntries.map(ids), planned: found.plannedEntries.map(ids) } : null;
  };
  return { plan: scoped("plan"), stashed: scoped("stashed") };
}

export type WorkbenchAutoResumeArm = number | "whenReachable";

export type WorkbenchLifecycleEvent =
  | { kind: "acceptedIntent"; turnId: WorkbenchTurnId }
  | { kind: "userInputDelivered"; turnId: WorkbenchTurnId }
  | { kind: "pendingInput"; requestKey: string; turnId?: WorkbenchTurnId }
  | { kind: "inputResolved"; requestKey: string; turnId?: WorkbenchTurnId; answered?: true }
  | { kind: "agentStatus"; status: "completed" | "blocked"; turnId?: WorkbenchTurnId }
  /** The live turn's wait now targets only this pending task slice, or no longer does. */
  | { kind: "taskSliceWaiting"; sliceId: string; turnId: WorkbenchTurnId }
  | { kind: "taskSliceWaitEnded"; sliceId: string }
  /** The live turn's Git network call is likely waiting on a credential window, or has ended. */
  | { kind: "gitSignInWaiting"; turnId: WorkbenchTurnId }
  | { kind: "gitSignInWaitEnded"; turnId: WorkbenchTurnId }
  | {
    kind: "turnCompleted"; status: "completed" | "interrupted" | "failed"; turnId: WorkbenchTurnId; error?: string;
    /** The provider's own word that this failure hit a usage limit; auto resume attributes it, the lifecycle ignores it. */
    usageLimit?: { resumeAt: number | null };
    /** The provider's own word that this failure was a lost connection or temporary provider outage; auto resume attributes it. */
    transient?: true;
    /** The thread holds MCP event subscriptions: ending without a status leaves it waiting for events, as a subagent's completes. */
    listening?: true;
  }
  /** Auto resume armed this failed turn for a usage limit (a time) or for the provider becoming reachable, or gave up on it (null). */
  | { kind: "autoResumeScheduled"; turnId: WorkbenchTurnId; resume: WorkbenchAutoResumeArm | null }
  /** Live provider items arrived in this running turn. */
  | { kind: "providerTurnActive"; turnId: WorkbenchTurnId }
  | { kind: "recoveryFailed" }
  | { kind: "providerSystemError" }
  | { kind: "userNeedsAttention" }
  /** An agent message waits for the user's next turn instead of compacting their thread. */
  | { kind: "agentMessageHeld" }
  | { kind: "userCompleted" }
  | { kind: "userStopped" }
  | { kind: "settle"; entryKind: "thread" | "subagent" }
  | { kind: "restore" };

/** Why auto resume may continue this lifecycle. User controls leave a question or `stopped`, so a bare interrupt means its process ended. */
export function getWorkbenchAutoResumeCause(lifecycle: WorkbenchThreadLifecycle | null) {
  if (lifecycle?.kind !== "needsAttention") return null;
  if (lifecycle.reason === "interrupted") return "interrupted" as const;
  if (lifecycle.reason !== "providerFailed") return null;
  if (lifecycle.resumeAt !== undefined) return "usageLimit" as const;
  return lifecycle.resumeWhenReachable ? "transient" as const : null;
}

export function getWorkbenchLifecycleTurnId(lifecycle: WorkbenchThreadLifecycle | null) {
  if (!lifecycle) return null;
  if ("turnId" in lifecycle && typeof lifecycle.turnId === "string") return lifecycle.turnId;
  return "agent" in lifecycle && lifecycle.agent && "turnId" in lifecycle.agent ? lifecycle.agent.turnId ?? null : null;
}

export function isWorkbenchThreadStatusProviderOwned(lifecycle: WorkbenchThreadLifecycle) {
  return lifecycle.kind === "working" || (lifecycle.kind === "needsAttention" && lifecycle.reason === "pendingInput");
}

export function isWorkbenchThreadSnoozeAvailable(entry: SidebarRow | WorkbenchPinnedThreadSummaryEntry) {
  if (entry.entryKind === "subagent" || entry.metadata.archived) return false;
  if (entry.entryKind === "draft") return true;
  if (entry.lifecycle.settled) return false;
  if (entry.lifecycle.kind === "working") return true;
  if (getWorkbenchGitArcClaimCounts(entry.gitArc).claimed) return false;
  if (entry.lifecycle.kind !== "needsAttention" || entry.lifecycle.reason !== "pendingInput") return true;
  return "canCompleteQuestionnaire" in entry
    ? entry.canCompleteQuestionnaire
    : entry.pendingQuestionnaire?.requestKey === entry.lifecycle.requestKey;
}

/** Settled is lifecycle, not priority, so settled rows take none. */
export function isWorkbenchThreadPriorityAvailable(
  entry: SidebarRow | WorkbenchPinnedThreadSummaryEntry, priority: WorkbenchThreadPriority,
) {
  if (priority === "snoozed") return isWorkbenchThreadSnoozeAvailable(entry);
  if (entry.entryKind === "subagent" || entry.metadata.archived) return false;
  return entry.entryKind === "draft" || !entry.lifecycle.settled;
}

export function isWorkbenchSidebarThreadCompletionAvailable(entry: SidebarRow | WorkbenchPinnedThreadSummaryEntry) {
  if (!isWorkbenchUserThreadActionable(entry)) return false;
  if (entry.lifecycle.kind === "stopped") return true;
  if (entry.lifecycle.kind !== "needsAttention") return false;
  if ("canCompleteQuestionnaire" in entry) return entry.lifecycle.reason !== "pendingInput" || entry.canCompleteQuestionnaire;
  return entry.lifecycle.reason !== "pendingInput" || entry.pendingQuestionnaire?.requestKey === entry.lifecycle.requestKey;
}

export function reduceWorkbenchThreadLifecycle(
  current: WorkbenchThreadLifecycle | null,
  event: WorkbenchLifecycleEvent,
  role: WorkbenchLifecycleRole = "thread",
): WorkbenchThreadLifecycle {
  const currentTurnId = getWorkbenchLifecycleTurnId(current);
  switch (event.kind) {
    case "acceptedIntent":
      // Its agent may already have reported a status in it: admission publishes after the provider starts the turn.
      if (current?.kind === "working" && currentTurnId === event.turnId) return current;
      return { agent: { agentStatus: "working", turnId: event.turnId }, kind: "working", reason: "acceptedIntent", settled: false };
    case "userInputDelivered":
      if (
        (current?.kind === "completed" && current.reason === "userCompleted")
        || current?.kind === "stopped"
        || (current?.kind === "needsAttention" && (
          current.reason === "pendingInput" || current.reason === "taskSlice" || current.reason === "gitSignIn"
          || ((current.reason === "interrupted" || current.reason === "providerFailed") && current.turnId === event.turnId)
        ))
      ) return current;
      return { agent: { agentStatus: "working", turnId: event.turnId }, kind: "working", reason: "acceptedIntent", settled: false };
    case "pendingInput": {
      if (event.turnId && currentTurnId && currentTurnId !== event.turnId) return current!;
      const turnId = event.turnId ?? (role === "thread" ? currentTurnId : null);
      return {
        kind: "needsAttention", reason: "pendingInput", requestKey: event.requestKey, settled: false,
        ...(turnId ? { turnId } : {}),
        ...(role === "thread" && current && "agent" in current && current.agent
          && current.agent.agentStatus !== "working" ? { agent: { agentStatus: current.agent.agentStatus } } : {}),
      };
    }
    case "inputResolved":
      if (event.answered && (
        current?.kind === "completed"
        || (current?.kind === "needsAttention" && current.reason === "agentBlocked")
      ) && (!event.turnId || !currentTurnId || event.turnId === currentTurnId)) {
        return { agent: { agentStatus: "working", ...(currentTurnId ? { turnId: currentTurnId } : {}) }, kind: "working", reason: "acceptedIntent", settled: false };
      }
      if (current?.kind !== "needsAttention" || current.reason !== "pendingInput" || current.requestKey !== event.requestKey
        || (event.turnId && current.turnId !== event.turnId)) return current!;
      return { agent: { agentStatus: "working", ...(currentTurnId ? { turnId: currentTurnId } : {}) }, kind: "working", reason: "acceptedIntent", settled: false };
    case "taskSliceWaiting":
      if (current?.kind !== "working" || currentTurnId !== event.turnId) return current!;
      return { kind: "needsAttention", reason: "taskSlice", settled: false, sliceId: event.sliceId, turnId: event.turnId };
    case "taskSliceWaitEnded":
      if (current?.kind !== "needsAttention" || current.reason !== "taskSlice" || current.sliceId !== event.sliceId) return current!;
      return { agent: { agentStatus: "working", turnId: current.turnId }, kind: "working", reason: "acceptedIntent", settled: false };
    case "gitSignInWaiting":
      if (current?.kind !== "working" || currentTurnId !== event.turnId) return current!;
      return { kind: "needsAttention", reason: "gitSignIn", settled: false, turnId: event.turnId };
    case "gitSignInWaitEnded":
      if (current?.kind !== "needsAttention" || current.reason !== "gitSignIn" || current.turnId !== event.turnId) return current!;
      return { agent: { agentStatus: "working", turnId: current.turnId }, kind: "working", reason: "acceptedIntent", settled: false };
    case "agentStatus": {
      if (event.turnId && currentTurnId !== event.turnId) {
        // The status names the canonical live turn, so that turn was accepted even if its acceptance has not landed yet.
        if (current?.kind === "stopped" || (current?.kind === "completed" && current.reason === "userCompleted")) return current;
        return reduceWorkbenchThreadLifecycle(reduceWorkbenchThreadLifecycle(current, { kind: "acceptedIntent", turnId: event.turnId }, role), event, role);
      }
      if (current?.kind === "working") return { ...current, agent: { ...current.agent, agentStatus: event.status } };
      if (current?.kind === "needsAttention" && current.reason === "pendingInput") {
        return { ...current, agent: { agentStatus: event.status } };
      }
      const turn = event.turnId ?? currentTurnId;
      const placement = turn ? { turnId: turn } : {};
      return event.status === "completed"
        ? { agent: { agentStatus: "completed", ...placement }, kind: "completed", reason: "agentCompleted", settled: false }
        : { agent: { agentStatus: "blocked", ...placement }, kind: "needsAttention", reason: "agentBlocked", settled: false };
    }
    case "turnCompleted": {
      if (current?.kind === "completed" && current.reason === "agentCompleted") return current;
      if (current?.kind === "needsAttention" && current.reason === "agentBlocked") return current;
      // Stop marks the thread before its interrupt lands; the late event must not undo that.
      if (current?.kind === "stopped") return current;
      if (currentTurnId !== event.turnId) return current!;
      if (event.status === "interrupted") return { kind: "needsAttention", reason: "interrupted", settled: false, turnId: event.turnId };
      if (event.status === "failed") {
        return { kind: "needsAttention", reason: "providerFailed", settled: false, turnId: event.turnId, error: boundThreadError(event.error) };
      }
      if (current?.kind === "needsAttention" && current.reason === "pendingInput") return current;
      if (current?.kind === "working" && current.agent.agentStatus !== "working") {
        return current.agent.agentStatus === "completed"
          ? { agent: { agentStatus: "completed", turnId: event.turnId }, kind: "completed", reason: "agentCompleted", settled: false }
          : { agent: { agentStatus: "blocked", turnId: event.turnId }, kind: "needsAttention", reason: "agentBlocked", settled: false };
      }
      return role === "subagent" || event.listening
        ? { agent: { agentStatus: "completed", turnId: event.turnId }, kind: "completed", reason: "agentCompleted", settled: false }
        : { kind: "needsAttention", reason: "noActiveTurn", settled: false };
    }
    case "autoResumeScheduled": {
      if (current?.kind !== "needsAttention" || current.reason !== "providerFailed" || current.turnId !== event.turnId) return current!;
      const { resumeAt: _previousAt, resumeWhenReachable: _previousReachable, ...failed } = current;
      if (event.resume === null) return failed;
      return event.resume === "whenReachable" ? { ...failed, resumeWhenReachable: true } : { ...failed, resumeAt: event.resume };
    }
    case "providerTurnActive": {
      if (current?.kind === "working" && currentTurnId === event.turnId) return current;
      // Moving items outrank only a turn end or provider snapshot; agent status, questions and user decisions stand.
      const revivable = current?.kind === "working"
        || (current?.kind === "completed" && current.reason === "providerInactive")
        || (current?.kind === "needsAttention" && (
          current.reason === "noActiveTurn"
          // A restart ends the Git call without its wait-ended event; the turn moving on proves nothing waits.
          || (current.reason === "gitSignIn" && current.turnId === event.turnId)
          || ((current.reason === "interrupted" || current.reason === "providerFailed") && current.turnId !== event.turnId)
        ));
      return revivable
        ? { agent: { agentStatus: "working", turnId: event.turnId }, kind: "working", reason: "acceptedIntent", settled: false }
        : current!;
    }
    case "recoveryFailed": return { kind: "needsAttention", reason: "noActiveTurn", settled: false };
    case "providerSystemError": return { kind: "needsAttention", reason: "noActiveTurn", settled: false };
    case "userNeedsAttention":
      if (current?.kind !== "completed" && current?.kind !== "stopped") return current!;
      return { kind: "needsAttention", reason: "noActiveTurn", settled: false };
    case "agentMessageHeld":
      return current?.kind === "completed" ? { kind: "needsAttention", reason: "noActiveTurn", settled: false } : current!;
    case "userCompleted": {
      const agent = current && "agent" in current && current.agent
        ? current.agent
        : undefined;
      return { ...(agent ? { agent } : {}), kind: "completed", reason: "userCompleted", settled: false };
    }
    case "userStopped": {
      const agent = current && "agent" in current && current.agent
        ? current.agent
        : undefined;
      return { ...(agent ? { agent } : {}), kind: "stopped", reason: "userMarkedStopped", settled: false };
    }
    case "settle":
      if (current?.kind === "needsAttention") {
        return current.reason !== "pendingInput"
          ? { kind: "completed", reason: "userCompleted", settled: true }
          : current;
      }
      if (current?.kind !== "completed" && current?.kind !== "stopped") return current!;
      if (current.kind === "stopped" && event.entryKind === "subagent") {
        const agent = "agent" in current ? current.agent : undefined;
        return { ...(agent ? { agent } : {}), kind: "completed", reason: "userCompleted", settled: true };
      }
      return { ...current, settled: true };
    case "restore":
      if (current?.kind !== "completed" && current?.kind !== "stopped") return current!;
      return { ...current, settled: false };
  }
}

/** An unsettled thread's summary status; null when its placement keeps it out of the summary. */
export function getWorkbenchProjectThreadSummaryStatus(
  entry: TopLevelSidebarRow,
  proposedThreadIds?: ReadonlySet<string>,
): WorkbenchProjectThreadSummaryEntry["status"] | null {
  if (entry.metadata.archived || entry.lifecycle.settled
    || (entry.metadata.snoozed && entry.lifecycle.kind !== "needsAttention")) return null;
  return entry.waitingFor && !entry.metadata.snoozed
    ? "waiting"
    : entry.lifecycle.kind === "working"
      ? "working"
      : entry.lifecycle.kind === "needsAttention"
        ? entry.metadata.snoozed ? "needsAttention" : "needsAttentionActive"
        : entry.lifecycle.kind === "stopped"
          ? "stopped"
          : (proposedThreadIds?.has(entry.threadId)
            ?? entry.gitArc?.proposals.some(({ status: proposalStatus }) => proposalStatus === "proposed"))
            ? "proposedCommit"
            : "completed";
}

/** A pinned thread's summary row; null when it is not shown as pinned (settled, archived or snoozed). */
export function createWorkbenchPinnedThreadSummaryEntry(
  entry: TopLevelSidebarRow,
): Extract<WorkbenchPinnedThreadSummaryEntry, { entryKind: "thread" }> | null {
  const status = getWorkbenchProjectThreadSummaryStatus(entry);
  if (!status || entry.metadata.snoozed) return null;
  return {
    activityAt: entry.activityAt,
    canCompleteQuestionnaire: Boolean(entry.pendingQuestionnaire) && isWorkbenchSidebarThreadCompletionAvailable(entry),
    entryKind: "thread",
    ...(entry.gitArc !== undefined ? { gitArc: entry.gitArc && projectWorkbenchSidebarGitArc(entry.gitArc) } : {}),
    ...(entry.hasAcceptedCommits ? { hasAcceptedCommits: true as const } : {}),
    lifecycle: entry.lifecycle,
    metadata: { archived: false, pinned: true, snoozed: false },
    provider: entry.provider,
    status,
    threadId: entry.threadId,
    title: entry.title,
    ...(entry.waitingFor ? { waitingFor: entry.waitingFor } : {}),
    ...(entry.waitingOnThreads?.length ? { waitingOnThreads: entry.waitingOnThreads } : {}),
  };
}

export function createWorkbenchProjectThreadSummary(
  projectId: ProjectId,
  entries: readonly WorkbenchThreadSidebarEntry[],
  revision: number,
  proposedThreadIds?: ReadonlySet<string>,
): WorkbenchProjectThreadSummary {
  const counts: WorkbenchProjectThreadSummaryCounts = {
    completed: 0,
    needsAttention: 0,
    needsAttentionActive: 0,
    proposedCommit: 0,
    stopped: 0,
    waiting: 0,
    working: 0,
  };
  const unsettledThreads: WorkbenchProjectThreadSummaryEntry[] = [];
  for (const entry of entries) {
    const status = entry.entryKind === "thread" ? getWorkbenchProjectThreadSummaryStatus(entry, proposedThreadIds) : null;
    if (entry.entryKind !== "thread" || !status) continue;
    counts[status] += 1;
    unsettledThreads.push({
      activityAt: entry.activityAt,
      provider: entry.provider,
      status,
      threadId: entry.threadId,
      title: entry.title,
    });
  }
  const lastThreadUpdateAt = entries.reduce<number | null>(
    (latest, entry) => entry.entryKind === "draft" ? latest : Math.max(latest ?? 0, entry.activityAt),
    null,
  );
  const { waiting, ...countsWithoutWaiting } = counts;
  return {
    counts: waiting ? counts : countsWithoutWaiting,
    lastThreadUpdateAt,
    projectId,
    revision,
    unsettledThreads,
  };
}

export function countDraftPromptTokens(text: string) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
}

/** A draft's rename, else its prompt's first line. */
export function createDraftTitle(draft: { prompt: string; title?: string | null }) {
  return draft.title || normalizeThreadTitleCandidate(draft.prompt) || "Draft";
}
