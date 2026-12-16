/* No exports. Protect shared thread status kinds, attention labels and row counts that app rows and agent tools both read. */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadSidebarRowSchema } from "./thread-sidebar-row.ts";
import { describeThreadStatus, threadAttentionLabel, threadRowCounts } from "./thread-status.ts";

const base = {
  activityAt: 1, entryKind: "thread", provider: "codex", threadId: "00000000-0000-4000-8000-000000000001",
  metadata: { archived: false, pinned: false, snoozed: false }, title: "Thread", waitingOnThreads: [],
} as const;
const completed = { kind: "completed", reason: "providerInactive", settled: false } as const;
const proposedArc = { checkpointCommit: "a".repeat(40), claimCount: 3, phase: "active", proposals: [
  { proposalId: "one", status: "proposed" }, { proposalId: "two", status: "committed" },
] } as const;
const row = (fields: object) => WorkbenchThreadSidebarRowSchema.parse({ ...base, ...fields }) as Exclude<
  ReturnType<typeof WorkbenchThreadSidebarRowSchema.parse>, { entryKind: "draft" }
>;

test("a wait outranks a proposed commit, and a provider resume outranks an ordinary needs-attention", () => {
  assert.equal(describeThreadStatus(row({ lifecycle: completed, gitArc: proposedArc })).kind, "proposedCommit");
  const waiting = describeThreadStatus(row({ lifecycle: completed, gitArc: proposedArc, waitingFor: "events" }));
  assert.equal(waiting.kind, "waitingForEvents");
  assert.equal(waiting.showProposedCommit, false);
  const failed = row({ lifecycle: { kind: "needsAttention", reason: "providerFailed", settled: false, resumeAt: 5, error: "limit", turnId: "turn" } });
  assert.deepEqual([describeThreadStatus(failed).kind, describeThreadStatus(failed).resumeAt], ["resumes", 5]);
});

test("needs attention carries what the thread waits on only while it needs attention", () => {
  const asking = row({
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false },
    pendingQuestionnaire: {
      itemId: null, requestKey: "request", turnId: null,
      request: { id: "request", questions: [{ allowOther: true, header: "", id: "q", isSecret: false, options: [], question: "Ship it?" }], submitLabel: "Send", summary: "", title: "Plan" },
    },
  });
  assert.equal(threadAttentionLabel(asking), "Ship it?");
  assert.equal(describeThreadStatus(asking, {}, threadAttentionLabel(asking)).attention, "Ship it?");
  assert.equal(describeThreadStatus(row({ lifecycle: completed }), {}, "Ship it?").attention, "");
  assert.equal(threadAttentionLabel(row({ lifecycle: { kind: "needsAttention", reason: "taskSlice", settled: false, sliceId: "00000000-0000-4000-8000-000000000003", turnId: "turn" } })),
    "Waiting on your task slice");
});

test("row counts roll subagent claims up, count only open proposals, and show feedback once the thread finished", () => {
  const facts = { addressedFeedbackCount: 2, backgroundQuestionnaireCount: 1, requiredTodoCount: 4 };
  const working = row({
    gitArc: proposedArc,
    lifecycle: { agent: { agentStatus: "working", turnId: "00000000-0000-4000-8000-000000000002" }, kind: "working", reason: "acceptedIntent", settled: false },
  });
  assert.deepEqual(threadRowCounts(working, facts, 2), {
    questionnaires: 1, heldAgentMessages: 0, todos: 4, feedback: 0, proposals: 1, claims: 5, stash: 0,
  });
  assert.equal(threadRowCounts(row({ lifecycle: completed }), facts).feedback, 2);
});
