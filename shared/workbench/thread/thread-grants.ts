/*
 * Exports:
 * - DELEGATED_ACTIONS/DelegatedAction: what a personal agent may do for the user once allowed.
 * - DELEGATED_MANAGE_OPERATIONS/DelegatedManageOperation: what its `manage` action may do to a thread.
 * - GIT_GATED_ACTIONS/GitGatedAction: the Git actions an agent asks the user before taking: push, commit, rewrite unpushed
 *   history, copy its project into a new folder on another device, add, populate or remove submodules, add or remove
 *   linked worktrees.
 * - ThreadGrantSubjectSchema/ThreadGrantSubject: what one standing grant allows its thread: one event subscription, one delegated
 *   action, or one gated Git action.
 * - ThreadGrantSchema/ThreadGrant: a grant the user's Always answer gave one thread, with its revocation.
 * - ThreadGrant: subject keys, labels and lookup shared by the store, the asking owners and the status row.
 */
import { z } from "workbench-shared/schema";

export const DELEGATED_ACTIONS = ["answer", "approve", "message", "review", "manage", "launch"] as const;
export type DelegatedAction = typeof DELEGATED_ACTIONS[number];
/** What `manage` does to a thread: the sidebar's lifecycle actions and the statuses the user sets. */
export const DELEGATED_MANAGE_OPERATIONS = ["archive", "restore", "settle", "stop", "done", "needs-attention"] as const;
export type DelegatedManageOperation = typeof DELEGATED_MANAGE_OPERATIONS[number];
export const GIT_GATED_ACTIONS = ["push", "commit", "history", "clone", "submodule", "worktree"] as const;
export type GitGatedAction = typeof GIT_GATED_ACTIONS[number];

export const ThreadGrantSubjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("eventSubscription"), server: z.string().min(1), event: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("delegation"), action: z.enum(DELEGATED_ACTIONS) }).strict(),
  z.object({ kind: z.literal("git"), action: z.enum(GIT_GATED_ACTIONS) }).strict(),
]);
export type ThreadGrantSubject = z.infer<typeof ThreadGrantSubjectSchema>;

export const ThreadGrantSchema = z.object({
  id: z.string().min(1),
  subject: ThreadGrantSubjectSchema,
  grantedAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
}).strict();
export type ThreadGrant = z.infer<typeof ThreadGrantSchema>;

const ACTION_LABELS: Record<DelegatedAction, string> = {
  answer: "Answer questionnaires for you",
  approve: "Decide approvals for you",
  message: "Message threads as you",
  review: "Accept or rescind proposals for you",
  manage: "Archive, restore, settle, stop and mark threads for you",
  launch: "Start tasks and chats for you",
};
const GIT_LABELS: Record<GitGatedAction, string> = {
  push: "Push to remote",
  commit: "Commit directly",
  history: "Edit unpushed history",
  clone: "Copy projects to other devices",
  submodule: "Add and remove submodules",
  worktree: "Add and remove worktrees",
};

export const ThreadGrant = {
  /** One key per subject, so a repeated Always reactivates its grant instead of adding another. */
  key(subject: ThreadGrantSubject) {
    switch (subject.kind) {
      case "eventSubscription": return `event:${subject.server}:${subject.event}`;
      case "delegation": return `delegation:${subject.action}`;
      case "git": return `git:${subject.action}`;
    }
  },
  label(subject: ThreadGrantSubject) {
    switch (subject.kind) {
      case "eventSubscription": return `Subscribe to ${subject.server}/${subject.event} without asking`;
      case "delegation": return ACTION_LABELS[subject.action];
      case "git": return GIT_LABELS[subject.action];
    }
  },
  holds(grants: readonly ThreadGrant[], subject: ThreadGrantSubject) {
    const key = ThreadGrant.key(subject);
    return grants.some(grant => grant.revokedAt === null && ThreadGrant.key(grant.subject) === key);
  },
};
