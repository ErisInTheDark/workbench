/*
 * Exports:
 * - WorkbenchThreadMessageSchema/WorkbenchThreadMessage: user intent submitted to a WB thread.
 * - WorkbenchThreadMessageResultSchema/WorkbenchThreadMessageResult: accepted start or steer.
 * - WorkbenchThreadMessageSubmitResultSchema/WorkbenchThreadMessageSubmitResult: user submission outcome, including a message queued behind
 *   compaction, or bounced because compaction is due but the sender expected none.
 * - WorkbenchThreadCreateSchema/WorkbenchThreadCreate: project/profile selection for creation.
 * - WorkbenchThreadTargetSchema/WorkbenchThreadTarget: existing WB thread selection.
 * - WorkbenchThreadPageSchema/WorkbenchThreadPage: opaque history continuation.
 * - WorkbenchThreadReconciliationTargetSchema/WorkbenchThreadReconciliationTarget: demanded native recovery window.
 * - WorkbenchThreadReconcileSchema/WorkbenchThreadReconcile: explicit canonical reconciliation intent.
 * - WorkbenchThreadReconcileResultSchema/WorkbenchThreadReconcileResult: recorded recovery outcome, never native content.
 * - WORKBENCH_TRANSCRIPT_RECOVERY_REQUIRED/WorkbenchTranscriptRecoveryRequiredError: a valid requested window needs explicit reconciliation.
 * - WorkbenchThreadStopSchema/WorkbenchThreadStop: user stop of a live turn and its seen questionnaire.
 * - WorkbenchThreadInterruptSchema/WorkbenchThreadInterrupt: interrupt that keeps a questionnaire waiting.
 * - WorkbenchThreadSteerTargetSchema/WorkbenchThreadSteerTarget: one held steer to resend or dismiss.
 * - WorkbenchThreadRunningItemTargetSchema/WorkbenchThreadRunningItemTarget: one running wb shell or stoppable call item for the user to stop.
 * - WorkbenchThreadPromotedChildTargetSchema/WorkbenchThreadPromotedChildTarget: a child a promote item names, to take back.
 * - WorkbenchThreadHistoryReadSchema: thread history read, optionally narrowed to some turns.
 * - WorkbenchThreadGitCommitsReadSchema: accepted-commit details for named commit refs.
 * - WorkbenchThreadPayloadSchema: validate the public metadata envelope.
 * - WorkbenchThreadPageResult/WorkbenchThreadPageResultSchema: WB page and domain-history facts.
 * - workbenchThreadActions/WorkbenchThreadActionMap: shared request and result contract registry (including whole accepted-commit ref reads); actions route by thread unless they name another route.
 */
import { z } from "workbench-shared/schema";
import { SkillComponentTargetSchema, SkillExtensionsSchema } from "../skills/skill-component-contract";
import type {
  ThreadPayload, WorkbenchBrowseResultEntry, WorkbenchQuestionnaireHistoryEntry,
  WorkbenchSteerHistoryEntry, WorkbenchThreadContextEntryScope, WorkbenchPendingUserInputRequest,
} from "../../types.ts";
import type { Turn } from "./workbench-thread-turn.ts";
import { WorkbenchThreadCreationProfileSchema } from "./thread-profile.ts";
import { WorkbenchMessageContextSchema, WorkbenchUserInputSchema } from "../provider/provider-input.ts";
import { WorkbenchThreadGoalObjectiveSchema, WorkbenchThreadGoalSchema } from "./thread-goal.ts";
import { WorkbenchThreadTodoSchema, WorkbenchThreadTodoTextSchema } from "./thread-todo.ts";
import { WORKBENCH_APPROVAL_OUTCOMES, type WorkbenchApprovalOutcomeEntry } from "../provider/provider-approval.ts";
import { ThreadDelegateSchema } from "./thread-delegation.ts";
import {
  WorkbenchDurableQuestionnaireSchema, WorkbenchQuestionnaireHistoryEntrySchema,
  WorkbenchThreadGitCommitRefSchema, WorkbenchThreadGitCommitSchema,
} from "./thread-state.ts";
import { WorkbenchThreadSkillSchema } from "./thread-skill-state.ts";
import { threadComponentImageSourceKind } from "./thread-component-tree.ts";
import { VisControlIdSchema, VisControlValueSchema } from "../vis/vis-contract.ts";

const threadId = z.string().trim().min(1);
export const WORKBENCH_TRANSCRIPT_RECOVERY_REQUIRED = -32011;
export class WorkbenchTranscriptRecoveryRequiredError extends Error {}
const turnEnvelope = z.object({
  id: z.string().min(1),
  status: z.enum(["completed", "interrupted", "failed", "inProgress"]),
  items: z.array(z.object({ id: z.string().min(1), type: z.string().min(1) }).passthrough()),
}).passthrough();
const turn = z.custom<Turn>(value => turnEnvelope.safeParse(value).success);

export const WorkbenchThreadTargetSchema = z.object({ threadId });
export type WorkbenchThreadTarget = z.infer<typeof WorkbenchThreadTargetSchema>;
export const WorkbenchThreadReconciliationTargetSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("latest") }),
  z.object({ mode: z.literal("previous"), beforeTurnId: z.string().min(1) }),
  z.object({ mode: z.literal("exact"), turnId: z.string().min(1) }),
]);
export type WorkbenchThreadReconciliationTarget = z.infer<typeof WorkbenchThreadReconciliationTargetSchema>;
export const WorkbenchThreadReconcileSchema = WorkbenchThreadTargetSchema.extend({
  target: WorkbenchThreadReconciliationTargetSchema,
  refresh: z.boolean().default(false),
}).transform(({ threadId, target, refresh }): WorkbenchThreadReconcile => ({ threadId, target, refresh }));
export type WorkbenchThreadReconcile = {
  threadId: string;
  target: WorkbenchThreadReconciliationTarget;
  refresh: boolean;
  /** Daemon-internal: a caller demanded this window by name, so retention-expired turns are recovered too. */
  explicit?: true;
};
export const WorkbenchThreadReconcileResultSchema = z.object({
  turnIds: z.array(z.string()),
  exhausted: z.boolean().default(false),
  /** False when no transcript commit for the thread landed during reconciliation; absent (older daemons) means unknown. */
  changed: z.boolean().optional(),
});
export type WorkbenchThreadReconcileResult = z.infer<typeof WorkbenchThreadReconcileResultSchema>;
const message = {
  threadId,
  clientMessageId: z.string().min(1),
  input: z.array(WorkbenchUserInputSchema),
  context: WorkbenchMessageContextSchema.optional(),
  skipAutoCompact: z.boolean().optional(),
  /** Whether the sender showed that this send compacts first; false bounces a send that is due to. Absent never bounces. */
  expectAutoCompact: z.boolean().optional(),
};
export const WorkbenchThreadMessageSchema = z.discriminatedUnion("intent", [
  z.object({ ...message, intent: z.literal("continue") }),
  z.object({ ...message, intent: z.literal("newTurn") }),
  z.object({ ...message, intent: z.literal("steer"), expectedTurnId: z.string().min(1) }),
]);
export type WorkbenchThreadMessage = z.infer<typeof WorkbenchThreadMessageSchema>;
export const WorkbenchThreadMessageResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("started"), turn, warning: z.string().optional() }),
  z.object({ kind: z.literal("steered"), turnId: z.string().min(1), warning: z.string().optional() }),
]);
export type WorkbenchThreadMessageResult = z.infer<typeof WorkbenchThreadMessageResultSchema>;
export const WorkbenchThreadMessageSubmitResultSchema = z.union([
  WorkbenchThreadMessageResultSchema,
  z.object({ kind: z.literal("queued"), warning: z.string().optional() }),
  z.object({ kind: z.literal("autoCompactDue") }),
]);
export type WorkbenchThreadMessageSubmitResult = z.infer<typeof WorkbenchThreadMessageSubmitResultSchema>;

export const WorkbenchThreadCreateSchema = z.object({
  projectId: z.string().min(1),
  profile: WorkbenchThreadCreationProfileSchema,
  context: WorkbenchMessageContextSchema.optional(),
  additionalWritableRoots: z.array(z.string().min(1)).optional(),
});
export type WorkbenchThreadCreate = z.infer<typeof WorkbenchThreadCreateSchema>;
export const WorkbenchThreadPageSchema = WorkbenchThreadTargetSchema.extend({
  cursor: z.string().min(1).nullable(),
  readScope: z.literal("subagentBackground").optional(),
  recoveryAware: z.boolean().optional(),
});
export type WorkbenchThreadPage = z.infer<typeof WorkbenchThreadPageSchema>;
export const WorkbenchThreadStopSchema = WorkbenchThreadTargetSchema.extend({
  // Kept so either reload order works with daemons that still require it.
  intent: z.literal("stop"),
  turnId: z.string().min(1).optional(),
  requestKey: z.string().min(1).optional(),
});
export type WorkbenchThreadStop = z.infer<typeof WorkbenchThreadStopSchema>;
/** Interrupt the turn holding this questionnaire, keeping the questionnaire; the app snoozes the thread itself. */
export const WorkbenchThreadInterruptSchema = WorkbenchThreadTargetSchema.extend({
  requestKey: z.string().min(1),
});
export type WorkbenchThreadInterrupt = z.infer<typeof WorkbenchThreadInterruptSchema>;
export const WorkbenchThreadSteerTargetSchema = WorkbenchThreadTargetSchema.extend({
  itemId: z.string().min(1),
});
export type WorkbenchThreadSteerTarget = z.infer<typeof WorkbenchThreadSteerTargetSchema>;
/** One live wb shell or stoppable call item, for the user to stop, or (shells) start now past the expensive queue. */
export const WorkbenchThreadRunningItemTargetSchema = WorkbenchThreadTargetSchema.extend({
  itemId: z.string().min(1),
});
export type WorkbenchThreadRunningItemTarget = z.infer<typeof WorkbenchThreadRunningItemTargetSchema>;
/** A child this thread's `subagent_promote` item promoted, for the user to make its subagent again. */
export const WorkbenchThreadPromotedChildTargetSchema = WorkbenchThreadTargetSchema.extend({
  turnId: z.string().min(1),
  itemId: z.string().min(1),
  childThreadId: z.string().min(1),
});
export type WorkbenchThreadPromotedChildTarget = z.infer<typeof WorkbenchThreadPromotedChildTargetSchema>;

const threadEnvelope = z.object({
  id: threadId,
  harness: z.string().min(1),
  isDraft: z.literal(false),
  cwd: z.string(),
  status: z.string(),
  turns: z.array(turn),
  turnHistory: z.array(z.object({ turnId: z.string().min(1) }).passthrough()),
}).passthrough();
export const WorkbenchThreadPayloadSchema = z.custom<ThreadPayload>(
  value => threadEnvelope.safeParse(value).success,
);
export interface WorkbenchThreadPageResult {
  thread: ThreadPayload;
  nextCursor: string | null;
  questionnaireEntries: WorkbenchQuestionnaireHistoryEntry[];
  steerEntries: WorkbenchSteerHistoryEntry[];
  browseResultEntries: WorkbenchBrowseResultEntry[];
  /** Absent from daemons that predate per-item approval outcomes. */
  approvalEntries?: WorkbenchApprovalOutcomeEntry[];
  entryScope?: WorkbenchThreadContextEntryScope;
  recovery?: WorkbenchThreadReconciliationTarget | null;
}
const approvalOutcome = z.object({
  threadId, turnId: z.string().min(1), itemId: z.string().min(1),
  outcome: z.enum(WORKBENCH_APPROVAL_OUTCOMES), resolvedAt: z.number(), delegate: ThreadDelegateSchema.optional(),
});
const pageEnvelope = z.object({
  thread: WorkbenchThreadPayloadSchema,
  nextCursor: z.string().nullable(),
  questionnaireEntries: z.array(z.object({ threadId, turnId: z.string() }).passthrough()),
  steerEntries: z.array(z.object({ threadId, turnId: z.string() }).passthrough()),
  browseResultEntries: z.array(z.object({ threadId, turnId: z.string() }).passthrough()),
  approvalEntries: z.array(approvalOutcome).optional(),
  recovery: WorkbenchThreadReconciliationTargetSchema.nullable().default(null),
}).passthrough();
export const WorkbenchThreadPageResultSchema = z.custom<WorkbenchThreadPageResult>(
  value => pageEnvelope.safeParse(value).success,
);
const ok = z.object({ ok: z.literal(true) });
const goalResult = z.object({ goal: WorkbenchThreadGoalSchema.nullable() });
const skillsResult = z.object({ skills: z.array(WorkbenchThreadSkillSchema) });
const questionnaireRequest = WorkbenchDurableQuestionnaireSchema.shape.request.extend({
  questions: z.array(WorkbenchDurableQuestionnaireSchema.shape.request.shape.questions.element),
}).passthrough();
const pendingQuestionnaire = WorkbenchDurableQuestionnaireSchema.extend({
  harness: z.string(), threadId, request: questionnaireRequest,
}).passthrough() as z.ZodType<WorkbenchPendingUserInputRequest>;
const questionnaireHistory = WorkbenchQuestionnaireHistoryEntrySchema.extend({
  request: questionnaireRequest,
  // Compatibility history places a question before the first provider item at -1.
  insertAfterItemIndex: z.number().int().min(-1).nullable(),
}).passthrough() as z.ZodType<WorkbenchQuestionnaireHistoryEntry>;
const steerHistory = z.object({
  itemId: z.string().optional(), entryKey: z.string(), threadId, turnId: z.string(),
  input: z.array(WorkbenchUserInputSchema), status: z.enum(["pending", "sent", "interrupted", "failed", "dismissed"]),
  attemptedAt: z.number(), resolvedAt: z.number().nullable(), requestId: z.string().nullable(),
  canonicalItemId: z.string().nullable(), clientUserMessageId: z.string().nullable().optional(),
  dispatchSequence: z.number().nullable().optional(), error: z.string().nullable(),
}).passthrough() as z.ZodType<WorkbenchSteerHistoryEntry>;
const browseHistory = z.object({
  action: z.string(), actionIndex: z.number(), assetUrl: z.string().nullable(), commandItemId: z.string().nullable(),
  detailKind: z.enum(["error", "result", "text"]).nullable().optional(),
  detailLabel: z.string().nullable().optional(), detailText: z.string().nullable().optional(),
  durationMs: z.number().nullable(), entryKey: z.string(), recordedAt: z.number(), session: z.string().nullable(),
  state: z.enum(["completed", "failed", "inProgress", "queued"]), threadId, turnId: z.string(),
}).passthrough() as z.ZodType<WorkbenchBrowseResultEntry>;

/** `turnIds` narrows a history read to those turns; daemons that predate it, or cannot scope, read the whole thread. */
export const WorkbenchThreadHistoryReadSchema = WorkbenchThreadTargetSchema.extend({
  turnIds: z.array(z.string().min(1)).min(1).max(50).optional(),
});
/** Accepted-commit details for the refs one age group shows. */
export const WorkbenchThreadGitCommitsReadSchema = WorkbenchThreadTargetSchema.extend({
  commits: z.array(WorkbenchThreadGitCommitRefSchema.pick({ commitSha: true, rootId: true })).min(1).max(5_000),
});
/** `turnIds` is present only when the data covers just those turns; absent means the whole thread. */
const historyResult = <Entry extends z.ZodTypeAny>(entry: Entry) => z.object({
  data: z.array(entry), turnIds: z.array(z.string()).optional(),
});

export const workbenchThreadActions = {
  "questionnaires/pending/read": { params: z.object({}), result: z.object({ data: z.array(pendingQuestionnaire) }), route: "installation" },
  "thread/questionnaires/read": { params: WorkbenchThreadHistoryReadSchema, result: historyResult(questionnaireHistory) },
  "thread/steers/read": { params: WorkbenchThreadHistoryReadSchema, result: historyResult(steerHistory) },
  "thread/browse/read": { params: WorkbenchThreadHistoryReadSchema, result: historyResult(browseHistory) },
  "thread/approvals/read": { params: WorkbenchThreadHistoryReadSchema, result: historyResult(approvalOutcome) },
  "thread/git-commits/read": { params: WorkbenchThreadGitCommitsReadSchema, result: z.object({ data: z.array(WorkbenchThreadGitCommitSchema) }) },
  /** Every recorded accepted-commit ref, in history order, for views that group the whole history. */
  "thread/git-commit-refs/read": { params: WorkbenchThreadTargetSchema, result: z.object({ data: z.array(WorkbenchThreadGitCommitRefSchema) }) },
  // Browser creation uses saved-draft launch, not daemon thread creation.
  "thread/create": { params: WorkbenchThreadCreateSchema, result: WorkbenchThreadPayloadSchema, route: "app" },
  "thread/metadata/read": { params: WorkbenchThreadTargetSchema, result: WorkbenchThreadPayloadSchema },
  "thread/page/read": { params: WorkbenchThreadPageSchema, result: WorkbenchThreadPageResultSchema },
  "thread/reconcile": { params: WorkbenchThreadReconcileSchema, result: WorkbenchThreadReconcileResultSchema },
  "thread/message/submit": { params: WorkbenchThreadMessageSchema, result: WorkbenchThreadMessageSubmitResultSchema },
  "thread/title/set": { params: WorkbenchThreadTargetSchema.extend({ title: z.string() }), result: ok },
  "thread/compact": { params: WorkbenchThreadTargetSchema, result: ok },
  "thread/provider/delete": { params: WorkbenchThreadTargetSchema, result: ok },
  "thread/stop": { params: WorkbenchThreadStopSchema, result: ok },
  "thread/interrupt": { params: WorkbenchThreadInterruptSchema, result: ok },
  "thread/steer/resend": { params: WorkbenchThreadSteerTargetSchema, result: WorkbenchThreadMessageSubmitResultSchema },
  "thread/steer/dismiss": { params: WorkbenchThreadSteerTargetSchema, result: ok },
  "thread/call/stop": { params: WorkbenchThreadRunningItemTargetSchema, result: ok },
  "thread/shell/start": { params: WorkbenchThreadRunningItemTargetSchema, result: ok },
  /** End the thread's steer-interruptible waits as a user steer would, for input that never ends them by itself. */
  "thread/waits/interrupt": { params: WorkbenchThreadTargetSchema, result: ok },
  "thread/subagent/take-back": { params: WorkbenchThreadPromotedChildTargetSchema, result: ok },
  /** The user promotes a forwarded subagent into a top-level thread; `threadId` names the subagent. */
  "thread/subagent/promote": { params: WorkbenchThreadTargetSchema, result: ok },
  "thread/goal/set": { params: WorkbenchThreadTargetSchema.extend({ objective: WorkbenchThreadGoalObjectiveSchema }), result: goalResult },
  "thread/goal/clear": { params: WorkbenchThreadTargetSchema, result: ok },
  "thread/todo/add": {
    params: WorkbenchThreadTargetSchema.extend({ text: WorkbenchThreadTodoTextSchema, required: z.boolean() }),
    result: z.object({ todo: WorkbenchThreadTodoSchema }),
  },
  "thread/todo/remove": { params: WorkbenchThreadTargetSchema.extend({ id: z.number().int().nonnegative() }), result: ok },
  "thread/todo/required/set": {
    params: WorkbenchThreadTargetSchema.extend({ id: z.number().int().nonnegative(), required: z.boolean() }), result: ok,
  },
  "thread/todo/text/set": {
    params: WorkbenchThreadTargetSchema.extend({ id: z.number().int().nonnegative(), text: WorkbenchThreadTodoTextSchema }), result: ok,
  },
  "thread/feedback/addressed/detach": {
    params: WorkbenchThreadTargetSchema.extend({
      reports: z.array(z.object({ daemonId: z.string().min(1), id: z.number().int().nonnegative() }).strict()).min(1).max(200),
    }),
    result: ok,
  },
  "thread/task-slice/start": {
    params: WorkbenchThreadTargetSchema.extend({ sliceId: z.uuid(), profileId: z.string().min(1), brief: z.string().trim().min(1) }),
    result: ok,
  },
  "thread/task-slice/stop-run": { params: WorkbenchThreadTargetSchema.extend({ sliceId: z.uuid() }), result: ok },
  "thread/task-slice/resolve": {
    params: WorkbenchThreadTargetSchema.extend({ sliceId: z.uuid(), outcome: z.enum(["doneByUser", "dropped"]) }),
    result: ok,
  },
  "thread/vis/end": { params: WorkbenchThreadTargetSchema.extend({ sessionId: z.uuid() }), result: ok },
  "thread/vis/control": {
    params: WorkbenchThreadTargetSchema.extend({ sessionId: z.uuid(), controlId: VisControlIdSchema, value: VisControlValueSchema }),
    result: ok,
  },
  /** The thread's active skills' compiled matchers, components and styles, in catalogue order, and why any failed. */
  "thread/skills/extensions": { params: WorkbenchThreadTargetSchema, result: SkillExtensionsSchema },
  /** The thread's kept MCP results for the names it has; missing names are absent. */
  "thread/components/results": {
    params: WorkbenchThreadTargetSchema.extend({ names: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u)).min(1).max(64) }),
    result: z.object({ results: z.record(z.string(), z.unknown()) }).strict(),
  },
  /** Image sources a component draws, as data URLs; null for any that failed, were not images, or were too big. */
  "thread/components/images": {
    params: WorkbenchThreadTargetSchema.extend({
      sources: z.array(z.string().max(4_096).refine(source => threadComponentImageSourceKind(source) !== null, "Not a component image source."))
        .min(1).max(32),
    }),
    result: z.object({ images: z.record(z.string(), z.string().nullable()) }).strict(),
  },
  /** Keep a component's tree on its item while its inputs live; the first kept tree stays. */
  "thread/components/keep": {
    params: WorkbenchThreadTargetSchema.extend({ target: SkillComponentTargetSchema, tree: z.unknown() }), result: ok,
  },
  "thread/components/kept": {
    params: WorkbenchThreadTargetSchema.extend({ target: SkillComponentTargetSchema }),
    result: z.object({ tree: z.unknown() }).strict(),
  },
  "thread/skills/read": { params: WorkbenchThreadTargetSchema, result: skillsResult },
  "thread/skills/deactivate": { params: WorkbenchThreadTargetSchema.extend({ path: z.string().min(1) }), result: skillsResult },
} as const;
export type WorkbenchThreadActionMap = {
  [Method in keyof typeof workbenchThreadActions]: {
    params: z.infer<typeof workbenchThreadActions[Method]["params"]>;
    result: z.infer<typeof workbenchThreadActions[Method]["result"]>;
  };
};
