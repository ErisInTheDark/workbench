/*
 * Exports:
 * - default WorkbenchThreadDetailsSum: one badge row summing several threads' row details, minus those the details
 *   setting hides on folders for the given status.
 * - SummedThreadEntry: a sidebar entry it can sum: a thread, draft or pinned summary.
 */
"use client";

import type { WorkbenchPinnedThreadSummaryEntry } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { ThreadDetails, type ThreadDetailStatus } from "workbench-shared/workbench/settings/thread-details";
import { threadRowCounts, type ThreadRowCounts } from "workbench-shared/workbench/thread/thread-status";
import { useSettings } from "./use-settings";
import { useThread } from "./use-thread";
import WorkbenchThreadEntryBadge from "./WorkbenchThreadEntryBadge";

export type SummedThreadEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> | WorkbenchPinnedThreadSummaryEntry;

export default function WorkbenchThreadDetailsSum ({ entries, status }: {
  entries: readonly SummedThreadEntry[];
  status: ThreadDetailStatus | null;
}) {
  const threads = entries.flatMap(entry => entry.entryKind === "thread" ? [entry] : []);
  const summaries = useThread.summaries(threads.map(entry => entry.threadId));
  const hidden = ThreadDetails.hiddenFor(useSettings().get("threadDetailsHidden"), "folders", status);
  const sum = threads.reduce<ThreadRowCounts>((total, entry, index) => {
    const counts = threadRowCounts(entry, summaries[index]?.summary.facts);
    return {
      questionnaires: total.questionnaires + counts.questionnaires, heldAgentMessages: total.heldAgentMessages + counts.heldAgentMessages,
      todos: total.todos + counts.todos, feedback: total.feedback + counts.feedback, proposals: total.proposals + counts.proposals,
      claims: total.claims + counts.claims, stash: total.stash + counts.stash,
    };
  }, { questionnaires: 0, heldAgentMessages: 0, todos: 0, feedback: 0, proposals: 0, claims: 0, stash: 0 });
  const drafts = entries.filter(entry => entry.entryKind === "draft").length;
  return (
    <WorkbenchThreadEntryBadge
      claimedCount={sum.claims} feedbackCount={sum.feedback} hasComposerDraft={drafts > 0} heldAgentMessageCount={sum.heldAgentMessages}
      hidden={hidden} proposalCount={sum.proposals} questionnaireCount={sum.questionnaires} requiredTodoCount={sum.todos} stashedCount={sum.stash}
    />
  );
}
