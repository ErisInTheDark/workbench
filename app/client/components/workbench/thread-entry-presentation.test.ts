/* No exports. Protect ordinary, listening and claim waits, explicit compaction, background questionnaire and completed commit status presentation. */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadSidebarRowSchema } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { describeThreadEntry } from "./thread-entry-presentation";

const base = {
  activityAt: 1,
  entryKind: "thread",
  provider: "codex", threadId: "00000000-0000-4000-8000-000000000001",
  metadata: { archived: false, pinned: false, snoozed: false },
  title: "Thread",
  waitingOnThreads: [],
} as const;

test("a compacting summary fact uses the waiting appearance without borrowing tool-wait state", () => {
  const entry = WorkbenchThreadSidebarRowSchema.parse({
    ...base,
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
  });
  const presentation = describeThreadEntry(entry, { facts: { compacting: true } });
  assert.equal(presentation.status, "Compacting");
  assert.equal(presentation.statusTone, "waiting");
  assert.equal(presentation.waiting, true);
  assert.equal(describeThreadEntry(entry).waiting, false, "without the summary the row reads as not compacting");
});

test("ordinary waits retain their existing label regardless of lifecycle shape", () => {
  const inactive = WorkbenchThreadSidebarRowSchema.parse({
    ...base,
    waitingFor: "other",
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
  });
  assert.equal(describeThreadEntry(inactive).status, "Waiting");
  const active = WorkbenchThreadSidebarRowSchema.parse({
    ...base,
    waitingFor: "other",
    lifecycle: {
      agent: { agentStatus: "working", turnId: "00000000-0000-4000-8000-000000000002" },
      kind: "working", reason: "acceptedIntent", settled: false,
    },
  });
  assert.equal(describeThreadEntry(active).status, "Waiting");
});

test("listening keeps the lifecycle's colour, claim waits turn pink, and other waits stay muted", () => {
  const completed = { kind: "completed", reason: "providerInactive", settled: false } as const;
  const listening = describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({ ...base, waitingFor: "events", lifecycle: completed }));
  assert.deepEqual([listening.status, listening.statusTone], ["Waiting for events", "completed"]);
  const attention = describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({
    ...base, waitingFor: "events", lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
  }));
  assert.equal(attention.statusTone, "needs-attention-active");
  const claims = describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({ ...base, waitingFor: "claims", lifecycle: completed }));
  assert.deepEqual([claims.status, claims.statusTone, claims.waiting], ["Waiting for claims", "claims", true]);
  assert.equal(describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({ ...base, waitingFor: "subagents", lifecycle: completed })).statusTone, "waiting");
  const proposed = describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({
    ...base, waitingFor: "events", lifecycle: completed,
    gitArc: { checkpointCommit: "a".repeat(40), claimedPaths: [], phase: "resolved", proposals: [{ proposalId: "next", status: "proposed" }] },
  }));
  assert.deepEqual([proposed.status, proposed.statusTone], ["Proposed commit", "completed"]);
});

test("background questionnaires tint working, waiting and finished threads without changing their status, and count only background questions", () => {
  const working = WorkbenchThreadSidebarRowSchema.parse({
    ...base,
    lifecycle: {
      agent: { agentStatus: "working", turnId: "00000000-0000-4000-8000-000000000002" },
      kind: "working", reason: "acceptedIntent", settled: false,
    },
  });
  const asking = describeThreadEntry(working, { facts: { backgroundQuestionnaireCount: 2 } });
  assert.equal(asking.status, "Working");
  assert.equal(asking.statusTone, "asking");
  assert.equal(asking.questionnaireCount, 2);
  assert.equal(describeThreadEntry(working).statusTone, "working");
  const waiting = WorkbenchThreadSidebarRowSchema.parse({ ...working, waitingFor: "subagents" });
  assert.equal(describeThreadEntry(waiting, { facts: { backgroundQuestionnaireCount: 1 } }).statusTone, "asking");
  const done = WorkbenchThreadSidebarRowSchema.parse({ ...base, lifecycle: { kind: "completed", reason: "providerInactive", settled: false } });
  assert.equal(describeThreadEntry(done, { facts: { backgroundQuestionnaireCount: 1 } }).statusTone, "asking");

  const blocked = WorkbenchThreadSidebarRowSchema.parse({
    ...base,
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false },
    pendingQuestionnaire: {
      itemId: null, requestKey: "request", turnId: null,
      request: { id: "request", questions: [{ allowOther: true, header: "", id: "q", isSecret: false, options: [], question: "Go?" }], submitLabel: "Send", summary: "", title: "Go?" },
    },
  });
  const urgent = describeThreadEntry(blocked, { facts: { backgroundQuestionnaireCount: 1 } });
  assert.equal(urgent.statusTone, "needs-attention-active", "a blocking question keeps its own urgency");
  assert.equal(urgent.questionnaireCount, 1, "the blocking question shows in the status, not the count");
  assert.equal(describeThreadEntry(blocked).questionnaireCount, 0);
});

test("completed threads read as committed only with accepted commits, without outranking other statuses", () => {
  const completed = { ...base, lifecycle: { kind: "completed", reason: "providerInactive", settled: false } } as const;
  assert.equal(describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse(completed)).status, "Done");
  assert.equal(describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({ ...completed, hasAcceptedCommits: true })).status, "Committed");
  assert.equal(describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({
    ...completed,
    gitArc: { checkpointCommit: "a".repeat(40), claimedPaths: [], phase: "resolved", proposals: [{ proposalId: "next", status: "proposed" }] },
    hasAcceptedCommits: true,
  })).status, "Proposed commit");
  assert.equal(describeThreadEntry(WorkbenchThreadSidebarRowSchema.parse({
    ...base, hasAcceptedCommits: true, lifecycle: { kind: "stopped", reason: "userMarkedStopped", settled: false },
  })).status, "Stopped");
});
