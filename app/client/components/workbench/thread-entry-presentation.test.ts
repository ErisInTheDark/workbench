/* No exports. Protect ordinary waiting, explicit compaction and completed commit status presentation. */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadSidebarRowSchema } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { describeThreadEntry } from "./thread-entry-presentation";

const base = {
  activityAt: 1,
  entryKind: "thread",
  identity: { harness: "codex", threadId: "00000000-0000-4000-8000-000000000001" },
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
