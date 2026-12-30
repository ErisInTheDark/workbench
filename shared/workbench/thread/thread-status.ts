/*
 * Exports:
 * - ThreadStatusEntry: a provider thread's or subagent's row, or a pinned thread summary: anything a thread status reads.
 * - ThreadStatusKind/ThreadStatus/describeThreadStatus: a thread's displayed status (waits, resumes or an attended-only provider's usage return, proposed commit, lifecycle) and
 *   whether it counts as waiting, shared by every app display and agent tool so both name it alike.
 * - THREAD_STATUS_LABELS: each status kind's plain label.
 * - usageLimitWaitKind: whether a provider's usage-limit wait resumes the thread or only names when usage returns.
 * - threadAttentionLabel: what a needs-attention row waits on: its questionnaire's title, a live prompt or a task slice.
 * - ThreadRowCountId/ThreadRowCounts/threadRowCounts: the indicator counts a thread row shows: background questionnaires, held agent
 *   messages, required todos, feedback holding settlement, proposals, active claims (with subagents') and stash.
 * - threadRowCountLabel: one indicator count in words.
 */
import { attendedOnlyProviderKeys } from "../provider/provider-registrations.ts";
import type { ThreadDetailId } from "../settings/thread-details.ts";
import { getWorkbenchGitArcClaimCounts } from "./thread-git-arc-counts.ts";
import { getQuestionnaireTitle } from "./thread-questionnaire-transcript.ts";
import type { WorkbenchThreadSidebarRow } from "./thread-sidebar-row.ts";
import type { WorkbenchPinnedThreadSummaryEntry } from "./thread-state.ts";
import type { ThreadSummaryFacts } from "./thread-summary.ts";

export type ThreadStatusEntry = Exclude<WorkbenchThreadSidebarRow | WorkbenchPinnedThreadSummaryEntry, { entryKind: "draft" }>;

export const THREAD_STATUS_LABELS = {
  compacting: "Compacting",
  waitingForClaims: "Waiting for claims",
  waitingForEvents: "Waiting for events",
  waiting: "Waiting",
  resumes: "Resumes",
  returns: "Returns",
  reconnecting: "Reconnecting",
  proposedCommit: "Proposed commit",
  needsAttention: "Needs attention",
  working: "Working",
  stopped: "Stopped",
  committed: "Committed",
  done: "Done",
  completed: "Completed",
} as const;
export type ThreadStatusKind = keyof typeof THREAD_STATUS_LABELS;

export interface ThreadStatus {
  kind: ThreadStatusKind;
  /** The needs-attention label to show instead of the plain one, when the caller knows what the thread waits on. */
  attention: string;
  /** When a provider failure resumes the thread, for `resumes`, or when its usage returns, for `returns`. */
  resumeAt?: number;
  /** Any wait, resume or reconnect: the thread is busy without working. */
  waiting: boolean;
  /** A finished thread with a proposal still to review; only listening for events leaves it showing. */
  showProposedCommit: boolean;
}

/** An attended-only provider's resume goes ahead only with the user's held messages, so its wait promises only the usage's return. */
export function usageLimitWaitKind(provider: string): Extract<ThreadStatusKind, "resumes" | "returns"> {
  return attendedOnlyProviderKeys.has(provider) ? "returns" : "resumes";
}

/** Compaction is a live summary fact; displays without the thread's summary read it as not compacting. */
export function describeThreadStatus(entry: ThreadStatusEntry, facts: ThreadSummaryFacts = {}, attention = ""): ThreadStatus {
  const lifecycle = entry.lifecycle;
  const compacting = Boolean(facts.compacting);
  const waitingFor = entry.waitingFor;
  const failed = lifecycle.kind === "needsAttention" && lifecycle.reason === "providerFailed" ? lifecycle : null;
  const resumeAt = failed?.resumeAt;
  const reconnecting = failed?.resumeWhenReachable === true;
  const waited = Boolean(waitingFor) || compacting;
  const waiting = waited || resumeAt !== undefined || reconnecting;
  const listening = waitingFor === "events" && !compacting;
  const showProposedCommit = (!waiting || listening) && lifecycle.kind === "completed"
    && Boolean(entry.gitArc?.proposals.some(({ status }) => status === "proposed"));
  const kind: ThreadStatusKind = resumeAt !== undefined && !waited ? usageLimitWaitKind(entry.provider)
    : reconnecting && !waited ? "reconnecting"
      : compacting ? "compacting"
        : showProposedCommit ? "proposedCommit"
          : listening ? "waitingForEvents"
            : waitingFor === "claims" ? "waitingForClaims"
              : waited ? "waiting"
                : lifecycle.kind === "needsAttention" ? "needsAttention"
                  : lifecycle.kind === "working" ? "working"
                    : lifecycle.kind === "stopped" ? "stopped"
                      : entry.entryKind === "thread" ? entry.hasAcceptedCommits ? "committed" : "done"
                        : "completed";
  return {
    kind, attention: kind === "needsAttention" ? attention.trim() : "", waiting, showProposedCommit,
    ...resumeAt !== undefined ? { resumeAt } : {},
  };
}

/** Pinned summaries carry no questionnaire, so they name no attention. */
export function threadAttentionLabel(entry: ThreadStatusEntry) {
  if ("pendingQuestionnaire" in entry && entry.pendingQuestionnaire) return getQuestionnaireTitle(entry.pendingQuestionnaire.request);
  if (entry.lifecycle.kind !== "needsAttention") return "";
  // Live approval prompts are not durable; their lifecycle still says the thread waits on input.
  if (entry.lifecycle.reason === "pendingInput") return "Questionnaire";
  if (entry.lifecycle.reason === "taskSlice") return "Waiting on your task slice";
  if (entry.lifecycle.reason === "gitSignIn") return "Waiting on a Git sign-in window";
  return "";
}

export type ThreadRowCountId = Exclude<ThreadDetailId, "time" | "draft" | "draftFiles">;
export type ThreadRowCounts = Record<ThreadRowCountId, number>;

/** Active claims include subagents' rolled-up claims; feedback counts only once the thread finished, when it holds settlement. */
export function threadRowCounts(entry: ThreadStatusEntry, facts: ThreadSummaryFacts = {}, subagentClaimCount = 0): ThreadRowCounts {
  const { claimed, stashed } = getWorkbenchGitArcClaimCounts(entry.gitArc ?? null);
  const finished = entry.entryKind === "thread" && (entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped");
  return {
    questionnaires: facts.backgroundQuestionnaireCount ?? 0,
    heldAgentMessages: facts.heldAgentMessageCount ?? 0,
    todos: facts.requiredTodoCount ?? 0,
    feedback: finished ? facts.addressedFeedbackCount ?? 0 : 0,
    proposals: entry.gitArc?.proposals.filter(({ status }) => status === "proposed").length ?? 0,
    claims: claimed + subagentClaimCount,
    stash: stashed,
  };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const COUNT_LABELS: Record<Exclude<ThreadDetailId, "time">, (count: number) => string> = {
  questionnaires: count => plural(count, "questionnaire", "questionnaires"),
  draft: () => "unsent draft",
  draftFiles: count => plural(count, "attached file", "attached files"),
  heldAgentMessages: count => `${count} waiting agent ${count === 1 ? "message" : "messages"}`,
  todos: count => plural(count, "required todo", "required todos"),
  feedback: count => plural(count, "addressed feedback report", "addressed feedback reports"),
  proposals: count => plural(count, "proposal", "proposals"),
  claims: count => plural(count, "claimed file", "claimed files"),
  stash: count => plural(count, "stashed file", "stashed files"),
};

export function threadRowCountLabel(id: Exclude<ThreadDetailId, "time">, count: number) {
  return COUNT_LABELS[id](count);
}
