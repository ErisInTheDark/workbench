/*
 * Exports:
 * - RemoteCallerSchema/RemoteCaller: the thread behind a relayed call; daemon and hostname are stamped by the relaying app.
 * - SiblingRosterEntrySchema/SiblingRosterEntry: one child of a parent, as the parent last pushed it to a sibling's daemon.
 * - RemoteAdoptedChildSchema/RemoteAdoptionStepSchema/RemoteAdoptionReservationSchema (and types): a grandchild moving up to its
 *   grandparent when its forwarded parent is taken back: its record, each step on the adopting daemon, and the reserved place.
 * - RemoteCallSchema/RemoteCall: every call a daemon executes for another daemon's thread, mirror commands and removal
 *   included; anything else is refused.
 * - RemoteCallOutcomeSchema/RemoteCallOutcome: a call's text or data, a denial naming the grant it needs, or a failure.
 * - RemoteChildRowSchema/RemoteChildRow: a remote child's lifecycle, compaction, claim waits and asking descendants as its daemon reports them.
 * - RemoteChildActivitySchema/RemoteChildActivity: a remote child's live activity, derived by its own daemon.
 * - RemoteTakenBackChildSchema/RemoteTakenBackChild: a taken-back child's folder and profile, for the parent's record.
 * - RemoteChildApprovalSchema/RemoteChildApproval: one pending user decision of a remote child: a shown outside-sandbox request or a permission request.
 * - RemoteShellLimitRuleSchema: one parent shell policy rule resolved for a remote child, in match order.
 * - RemoteCommandAuditQuerySchema/RemoteCommandAuditQuery: one source's slice of a shell audit: a longest-first page or trend buckets.
 * - RemoteCommandAuditResultSchema/RemoteCommandAuditResult: that slice's rows or mergeable bucket sums, with expired-turn coverage.
 */
import { z } from "workbench-shared/schema";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "../identity";
import {
  WorkbenchHarnessSchema, WorkbenchThreadLifecycleSchema, WorkbenchUserInputRequestSchema, WorkbenchUserInputResponseSchema,
} from "../thread/thread-state";
import { WorkbenchApprovalDecisionSchema, WorkbenchApprovalSubjectSchema } from "../provider/provider-approval";
import { NetworkNeedSchema } from "./network-grants";
import { GitArcWaitSchema } from "../git/git-arc-wait";

const text = z.string().trim().min(1);
const json = z.record(z.string(), z.json());

export const RemoteCallerSchema = z.object({
  daemonId: DaemonIdSchema,
  hostname: z.string().max(512),
  threadId: WorkbenchThreadIdSchema,
  title: z.string().max(512),
}).strict();
export type RemoteCaller = z.infer<typeof RemoteCallerSchema>;

export const SiblingRosterEntrySchema = z.object({
  daemonId: DaemonIdSchema,
  threadId: WorkbenchThreadIdSchema,
  name: text,
}).strict();
export type SiblingRosterEntry = z.infer<typeof SiblingRosterEntrySchema>;

export const RemoteShellLimitRuleSchema = z.object({
  pattern: z.string().min(1).max(500).nullable(),
  limitMs: z.number().int().positive(),
  label: z.string().min(1).max(800),
}).strict();

const auditWindow = {
  pattern: z.string().min(1).max(500).nullable(),
  since: z.number().int().nonnegative().nullable(),
  until: z.number().int().nonnegative(),
};
export const RemoteCommandAuditQuerySchema = z.discriminatedUnion("view", [
  z.object({ view: z.literal("longest"), ...auditWindow, offset: z.number().int().nonnegative(), limit: z.number().int().min(1).max(50) }).strict(),
  z.object({
    view: z.literal("trend"), ...auditWindow, bucketMs: z.number().int().positive(),
    /** Added to timestamps before bucketing, so days start at the asking daemon's local midnight. */
    zoneOffsetMs: z.number().int(),
  }).strict(),
]);
export type RemoteCommandAuditQuery = z.infer<typeof RemoteCommandAuditQuerySchema>;

export const RemoteCommandAuditResultSchema = z.object({
  rows: z.array(z.object({
    threadId: WorkbenchThreadIdSchema, title: z.string().max(300), command: z.string().max(4000), durationMs: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(), state: z.string().max(40),
  })).max(50),
  buckets: z.array(z.object({
    start: z.number().int(), count: z.number().int().positive(), sumMs: z.number().int().nonnegative(),
    minMs: z.number().int().nonnegative(), maxMs: z.number().int().nonnegative(),
  })).max(5000),
  /** Turns of the selected threads whose stored items retention removed, so their commands are missing. */
  expiredTurns: z.number().int().nonnegative(),
});
export type RemoteCommandAuditResult = z.infer<typeof RemoteCommandAuditResultSchema>;

/** A grandchild moving up, as its new parent records it: where it lives and what its relationship shows. */
export const RemoteAdoptedChildSchema = z.object({
  threadId: WorkbenchThreadIdSchema, daemonId: DaemonIdSchema, hostname: z.string().max(512), projectId: ProjectIdSchema,
  cwd: z.string().min(1), title: z.string(), profileId: z.string(), profileName: z.string(), createdAt: z.number().int().nonnegative(),
}).strict();
export type RemoteAdoptedChild = z.infer<typeof RemoteAdoptedChildSchema>;

export const RemoteAdoptionStepSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("reserve"), name: text, child: RemoteAdoptedChildSchema }).strict(),
  z.object({ phase: z.literal("commit"), reservationId: z.uuid(), name: text, directSubagentIndex: z.number().int().nonnegative(), child: RemoteAdoptedChildSchema }).strict(),
  z.object({ phase: z.literal("cancel"), reservationId: z.uuid() }).strict(),
]);
export type RemoteAdoptionStep = z.infer<typeof RemoteAdoptionStepSchema>;

/** A reserved place under the adopting parent; `local` when the child lives in that parent's own folder. */
export const RemoteAdoptionReservationSchema = z.object({
  reservationId: z.uuid(), name: text, directSubagentIndex: z.number().int().nonnegative(), local: z.boolean(),
}).strict();
export type RemoteAdoptionReservation = z.infer<typeof RemoteAdoptionReservationSchema>;

export const RemoteCallSchema = z.discriminatedUnion("kind", [
  /** `wb thread recall [search]` against one granted thread; `query` is the recall URL's search string. */
  z.object({ kind: z.literal("recall"), threadId: WorkbenchThreadIdSchema, search: z.boolean(), query: z.string(), body: z.string().nullable() }).strict(),
  /** One `wb transcript` command whose thread ids all belong to the target. */
  z.object({ kind: z.literal("transcript"), threadIds: z.array(WorkbenchThreadIdSchema).min(1), body: json }).strict(),
  z.object({ kind: z.literal("feedbackStats"), projectId: ProjectIdSchema.nullable(), body: json }).strict(),
  z.object({
    kind: z.literal("message"), threadId: WorkbenchThreadIdSchema, senderName: text, message: text, userVisibleSimpleVersion: text,
  }).strict(),
  z.object({ kind: z.literal("subagentProfiles"), projectId: ProjectIdSchema }).strict(),
  z.object({
    kind: z.literal("subagentCreate"), projectId: ProjectIdSchema, profileId: text, name: text, title: text, message: text,
    userVisibleSimpleVersion: text, directSubagentIndex: z.number().int().nonnegative(), siblings: z.array(SiblingRosterEntrySchema),
  }).strict(),
  z.object({ kind: z.literal("childRead"), threadIds: z.array(WorkbenchThreadIdSchema).min(1) }).strict(),
  z.object({ kind: z.literal("childStop"), threadIds: z.array(WorkbenchThreadIdSchema).min(1) }).strict(),
  /** The parent stopped or ran out of usage: the child's daemon stops those that would run again and halts the rest's children. */
  z.object({ kind: z.literal("childHalt"), threadIds: z.array(WorkbenchThreadIdSchema).min(1) }).strict(),
  z.object({ kind: z.literal("childSettle"), threadId: WorkbenchThreadIdSchema }).strict(),
  z.object({ kind: z.literal("siblingRoster"), threadId: WorkbenchThreadIdSchema, siblings: z.array(SiblingRosterEntrySchema) }).strict(),
  /** The parent's shell policy resolved for one child, in match order; replaces what the child's daemon held. */
  z.object({ kind: z.literal("childShellPolicy"), threadId: WorkbenchThreadIdSchema, rules: z.array(RemoteShellLimitRuleSchema).max(50) }).strict(),
  /** One page of the children's recorded shell commands, answered from the child's daemon's own transcripts. */
  z.object({ kind: z.literal("childCommandAudit"), threadIds: z.array(WorkbenchThreadIdSchema).min(1), query: RemoteCommandAuditQuerySchema }).strict(),
  /** The children's live activity, answered from their own daemon's stored transcript and workflow facts; only `list` asks. */
  z.object({ kind: z.literal("childActivity"), threadIds: z.array(WorkbenchThreadIdSchema).min(1) }).strict(),
  /**
   * The parent forwards the child to the user or takes it back, on the child's own daemon; taking back a child with its own
   * subagents moves them to the parent, and only with `adoptChildren`.
   */
  z.object({
    kind: z.literal("childForward"), threadId: WorkbenchThreadIdSchema, forwarded: z.boolean(), adoptChildren: z.literal(true).optional(),
  }).strict(),
  /**
   * A forwarded child being taken back moves its own subagent to its parent (`parentThreadId`, on the target): `reserve` picks
   * a free name and tab slot, `commit` records a grandchild living elsewhere, `cancel` frees a reservation that never moved.
   */
  z.object({ kind: z.literal("childAdopt"), parentThreadId: WorkbenchThreadIdSchema, step: RemoteAdoptionStepSchema }).strict(),
  /**
   * The caller, the child's parent, hands the child to its own parent: the child takes `name` and `directSubagentIndex` under
   * it; `reservationId` is that parent's reservation when it lives on the child's daemon.
   */
  z.object({
    kind: z.literal("childReparent"), threadId: WorkbenchThreadIdSchema,
    parent: z.object({ threadId: WorkbenchThreadIdSchema, daemonId: DaemonIdSchema, hostname: z.string().max(512) }).strict(),
    name: text, directSubagentIndex: z.number().int().nonnegative(), reservationId: z.uuid().optional(), siblings: z.array(SiblingRosterEntrySchema),
  }).strict(),
  /** The user takes a promoted thread back: it becomes its former parent's subagent again. */
  z.object({
    kind: z.literal("childTakeBack"), threadId: WorkbenchThreadIdSchema, name: text,
    directSubagentIndex: z.number().int().nonnegative(), siblings: z.array(SiblingRosterEntrySchema),
  }).strict(),
  /** The child's pending user decisions (approvals and permission requests), for its parent to forward or deny. */
  z.object({ kind: z.literal("childApprovals"), threadId: WorkbenchThreadIdSchema }).strict(),
  z.object({
    kind: z.literal("childApprovalDecide"), threadId: WorkbenchThreadIdSchema, requestKey: text, decision: WorkbenchApprovalDecisionSchema,
  }).strict(),
  /** Answers the child's permission request as the user would. */
  z.object({
    kind: z.literal("childPermissionAnswer"), threadId: WorkbenchThreadIdSchema, requestKey: text, response: WorkbenchUserInputResponseSchema,
  }).strict(),
  /** A remote child tells its parent's daemon that its lifecycle changed, waking the parent's waits. */
  z.object({ kind: z.literal("childChanged") }).strict(),
  /** A forwarded remote child is blocked on the user; its parent's daemon writes the parent's quiet notice from its own records. */
  z.object({ kind: z.literal("childBlocked"), asks: z.string().max(200).nullable() }).strict(),
  /** The user promotes a forwarded remote child: its parent's daemon ends the relationship before the child becomes a top-level thread. */
  z.object({ kind: z.literal("childPromoted") }).strict(),
  /** A remote child's `wb subagent queue|dequeue`, executed by its parent's daemon. */
  z.object({ kind: z.literal("queue"), parentThreadId: WorkbenchThreadIdSchema, body: json }).strict(),
  /** The caller settled: drop every grant it holds on the target, and every replica it mirrors there. */
  z.object({ kind: z.literal("release") }).strict(),
  /**
   * A mirrored thread's command, run in its replica folder under the target's own sandbox and queue; `workdir` is
   * relative to the folder root. `approved` means the caller's user already approved it outside the sandbox.
   */
  z.object({
    kind: z.literal("mirrorShell"), projectId: ProjectIdSchema, runId: z.uuid(), command: z.string().min(1).max(100_000),
    workdir: z.string().max(4096), login: z.boolean().optional(), timeoutMs: z.number().int().positive().optional(),
    expensive: z.boolean(), approved: z.boolean(),
  }).strict(),
  /** Answers once the command printed past these offsets or finished, so the caller follows its output without polling. */
  z.object({
    kind: z.literal("mirrorShellTail"), runId: z.uuid(),
    stdoutFrom: z.number().int().nonnegative(), stderrFrom: z.number().int().nonnegative(),
  }).strict(),
  z.object({ kind: z.literal("mirrorShellStop"), runId: z.uuid() }).strict(),
  /** The caller stopped mirroring into this folder: drop its replica, returning its paths to this folder's HEAD. */
  z.object({ kind: z.literal("mirrorRemove"), projectId: ProjectIdSchema }).strict(),
]);
export type RemoteCall = z.infer<typeof RemoteCallSchema>;

export const RemoteChildRowSchema = z.object({
  claimWait: GitArcWaitSchema.nullable().optional(),
  threadId: WorkbenchThreadIdSchema,
  lifecycle: WorkbenchThreadLifecycleSchema,
  activityAt: z.number().int().nonnegative(),
  /** The child is forwarded; the wire keeps its old lock name so daemons on either side of forwarding still agree. */
  pinned: z.boolean(),
  /** The child's latest turn output or pending question, rendered by its own daemon once it stops working. */
  output: z.string().max(200_000).nullable(),
  /** The child waits on a questionnaire rather than having finished. */
  needsInteraction: z.boolean(),
  /** The child is compacting in a hidden turn, which moves no lifecycle, so its turn has not ended. */
  compacting: z.boolean().optional(),
  /** A forwarded subagent below the child, at any depth, needs the user. */
  descendantsAsking: z.literal(true).optional(),
}).strict();
export type RemoteChildRow = z.infer<typeof RemoteChildRowSchema>;

/** A taken-back child's facts, as its own daemon reports them for the parent's relationship record. */
export const RemoteTakenBackChildSchema = z.object({
  projectId: ProjectIdSchema,
  cwd: z.string().min(1),
  /** Sent by older daemons; a child's provider is its own daemon's concern. */
  harness: WorkbenchHarnessSchema.optional(),
  title: z.string(),
  profileId: z.string(),
  profileName: z.string(),
}).strict();
export type RemoteTakenBackChild = z.infer<typeof RemoteTakenBackChildSchema>;

export const RemoteChildApprovalSchema = z.union([
  /** Carries no `kind`, so daemons predating permission entries still read it. */
  z.object({ requestKey: text, subject: WorkbenchApprovalSubjectSchema }).strict(),
  z.object({ kind: z.literal("permission"), requestKey: text, request: WorkbenchUserInputRequestSchema }).strict(),
]);
export type RemoteChildApproval = z.infer<typeof RemoteChildApprovalSchema>;

/** A remote child's live activity, as its own daemon derives it from stored facts. */
export const RemoteChildActivitySchema = z.object({
  threadId: WorkbenchThreadIdSchema,
  runningCalls: z.array(z.object({
    itemId: z.string().min(1).max(200),
    kind: z.enum(["shell", "tool"]),
    label: z.string().max(200_000),
    since: z.number().int().nonnegative(),
  }).strict()).max(10),
  lastEditAt: z.number().int().nonnegative().nullable(),
  mode: z.object({ name: z.string().min(1).max(200), since: z.number().int().nonnegative() }).strict().nullable().optional(),
  lastParentMessageAt: z.number().int().nonnegative().nullable().optional(),
  modelWait: z.object({ since: z.number().int().nonnegative() }).strict().nullable().optional(),
}).strict();
export type RemoteChildActivity = z.infer<typeof RemoteChildActivitySchema>;

export const RemoteCallOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), text: z.string().nullable(), data: z.json().nullable() }).strict(),
  z.object({ kind: z.literal("denied"), need: NetworkNeedSchema.nullable(), failure: z.string().max(1024) }).strict(),
  z.object({ kind: z.literal("failed"), failure: z.string().max(4096) }).strict(),
]);
export type RemoteCallOutcome = z.infer<typeof RemoteCallOutcomeSchema>;
