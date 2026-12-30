/*
 * Exports:
 * - ThreadGitApprovalPorts: the asking thread's standing grants and the user's permission ask, supplied by the agent command host.
 * - GitApprovalSubject: one gated Git action's permission subject.
 * - approveThreadGitAction: whether the user lets a thread take one gated Git action: a held grant skips the ask, Always records one.
 * - describeGitApproval: the one-line question a Git ask carries.
 */
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { GitGatedAction, ThreadGrantSubject } from "workbench-shared/workbench/thread/thread-grants";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";

export type GitApprovalSubject = Extract<WorkbenchPermissionSubject, { kind: "git" }>;
type GitGrant = Extract<ThreadGrantSubject, { kind: "git" }>;

export interface ThreadGitApprovalPorts {
  holds(threadId: string, grant: GitGrant): Promise<boolean>;
  grant(threadId: string, grant: GitGrant): Promise<void>;
  ask(caller: { threadId: string; cwd: string }, subject: GitApprovalSubject, ask: {
    reason: string; confirmBlockUntilUserAvailability?: true; signal: AbortSignal;
  }): Promise<McpToolRequestDecision>;
}

const ACTIONS: Record<GitGatedAction, string> = {
  push: "push to remote",
  commit: "commit directly",
  history: "edit unpushed history",
  clone: "copy this project to another device",
  submodule: "change submodules",
  worktree: "change worktrees",
};

/** `summary` already says where and how much, so the question only adds the action and what a push changes beyond commits. */
export function describeGitApproval(subject: GitApprovalSubject) {
  const effects = [subject.push?.createsBranch ? "new branch" : null, subject.push?.setsUpstream ? "sets upstream" : null].filter(Boolean);
  return `Let this agent ${ACTIONS[subject.action]}: ${subject.summary}${effects.length ? ` (${effects.join(", ")})` : ""}?`;
}

export async function approveThreadGitAction(ports: ThreadGitApprovalPorts, caller: { threadId: string; cwd: string }, subject: GitApprovalSubject, ask: {
  confirmBlockUntilUserAvailability?: true; signal: AbortSignal;
}) {
  const grant: GitGrant = { kind: "git", action: subject.action };
  if (await ports.holds(caller.threadId, grant)) return true;
  const decision = await ports.ask(caller, subject, { ...ask, reason: describeGitApproval(subject) });
  if (decision === "always") await ports.grant(caller.threadId, grant);
  return decision !== "deny";
}
