/*
 * No production exports. Node tests protect the internal-record/sidebar-projection boundary.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  conformStoredWorkbenchThreadStateRecord,
  parseWorkbenchThreadStateEntry,
  projectWorkbenchThreadStateEntry,
} from "./workbench-thread-state-record";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

const fixtureIdentityValues = {
  ProjectId: {
    "project": fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  },
};

const entry = {
  activityAt: 10,
  entryKind: "thread" as const,
  provider: "codex" as const, threadId: "thread",
  lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false },
  metadata: { archived: false as const, pinned: false, snoozed: false },
  title: "Thread",
};

test("internal MCP freshness and Git retention timing never leak into the sidebar projection", () => {
  const record = parseWorkbenchThreadStateEntry({ ...entry, gitHistoryCleanedAt: 456, mcpGeneration: "epoch:2", providerObserved: true, settledAt: 123 });
  assert.equal(record.entryKind === "thread" ? record.gitHistoryCleanedAt : null, 456);
  assert.equal(record.entryKind === "thread" ? record.mcpGeneration : null, "epoch:2");
  assert.equal(record.entryKind === "thread" ? record.settledAt : null, 123);
  assert.deepEqual(projectWorkbenchThreadStateEntry(record), { ...entry, previousTitles: [], waitingOnThreads: [] });
});

test("a live accepted commit latches onto the entry and survives its arc being replaced", () => {
  const arc = {
    checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "work", phase: "resolved" as const,
    updatedAt: "2026-11-09T00:00:00.000Z",
  };
  const proposed = parseWorkbenchThreadStateEntry({ ...entry, gitArc: { ...arc, proposals: [{ proposalId: "p", status: "proposed" }] } });
  assert.equal("hasAcceptedCommits" in proposed, false);
  const committed = parseWorkbenchThreadStateEntry({ ...proposed, gitArc: { ...arc, proposals: [{ proposalId: "p", status: "committed" }] } });
  const cleaned = parseWorkbenchThreadStateEntry({ ...committed, gitArc: null });
  const projected = projectWorkbenchThreadStateEntry(cleaned);
  assert.equal(projected?.entryKind === "thread" && projected.hasAcceptedCommits, true);
});

test("provider omission preserves saved top-level visibility", () => {
  for (const metadata of [
    { archived: false, pinned: false, snoozed: false },
    { archived: true, pinned: false, snoozed: false },
  ]) {
    const record = parseWorkbenchThreadStateEntry({ ...entry, metadata, providerObserved: false });
    const projected = projectWorkbenchThreadStateEntry(record);
    assert.ok(projected?.entryKind === "thread");
    assert.deepEqual(projected.metadata, metadata);
    assert.deepEqual(projected.lifecycle, entry.lifecycle);
  }
  const settled = parseWorkbenchThreadStateEntry({
    ...entry, providerObserved: false,
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
  });
  assert.ok(projectWorkbenchThreadStateEntry(settled));
});

test("subagent visibility still requires provider observation", () => {
  const { metadata: _metadata, ...common } = entry;
  const record = parseWorkbenchThreadStateEntry({
    ...common, entryKind: "subagent", providerObserved: false,
    createdAt: 1, updatedAt: 10, cwd: "C:/project", directSubagentIndex: 0,
    name: "lily", parentThreadId: "parent", forwarded: false,
    profileId: "profile", profileName: "profile", projectId: "project",
  });
  assert.ok(record.entryKind === "subagent");
  assert.equal(projectWorkbenchThreadStateEntry(record), null);
  assert.ok(projectWorkbenchThreadStateEntry({ ...record, providerObserved: true }));
});

test("stored-record conformance preserves lifecycle truth when an optional projection is invalid", () => {
  const conformed = conformStoredWorkbenchThreadStateRecord({
    ...entry,
    gitArc: {
      checkpointCommit: "invalid",
      claimedPaths: ["webapp"],
      intentDescription: "",
      intentName: "work",
      phase: "active",
      proposals: [],
      updatedAt: "now",
    },
    mcpGeneration: "epoch:2",
    providerObserved: true,
  }, fixtureIdentityValues.ProjectId["project"]);

  assert.equal(conformed.success, true);
  if (!conformed.success) return;
  assert.deepEqual(projectWorkbenchThreadStateEntry(conformed.data), { ...entry, previousTitles: [], waitingOnThreads: [] });
  assert.deepEqual(conformed.repairedPaths, [["gitArc"]]);

  // A stored running acceptance is a crash leftover: the lifecycle survives without it.
  const gitArc = {
    checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "work",
    phase: "resolved", proposals: [{ proposalId: "one", status: "proposed" }], updatedAt: "now",
  };
  const stale = conformStoredWorkbenchThreadStateRecord({
    ...entry, gitArc: { ...gitArc, acceptance: { landingId: "one", queuedIds: [] } },
  }, fixtureIdentityValues.ProjectId["project"]);
  assert.deepEqual(stale.success && stale.data.entryKind === "thread" ? stale.data.gitArc : null, { ...gitArc, stashedPaths: [] });
});

test("stored-record conformance repairs malformed lifecycle to a non-terminal state", () => {
  const conformed = conformStoredWorkbenchThreadStateRecord({
    ...entry,
    lifecycle: { kind: "completed", reason: "futureReason", settled: "yes" },
  }, fixtureIdentityValues.ProjectId["project"]);

  assert.equal(conformed.success, true);
  if (!conformed.success) return;
  assert.deepEqual(conformed.data.lifecycle, { kind: "completed", reason: "userCompleted", settled: false });
  assert.ok(conformed.repairedPaths.length > 0);
  assert.ok(conformed.repairedPaths.every(([owner]) => owner === "lifecycle"));
});

test("stored-record conformance rejects a record whose identity cannot be recovered", () => {
  const { threadId: _threadId, provider: _provider, ...anonymous } = entry;
  const conformed = conformStoredWorkbenchThreadStateRecord({ ...anonymous, identity: { harness: "codex" } }, fixtureIdentityValues.ProjectId["project"]);
  assert.equal(conformed.success, false);
});
