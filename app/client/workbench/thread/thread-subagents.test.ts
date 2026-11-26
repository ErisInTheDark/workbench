/*
 * Exports: none. Node tests cover durable identity, labels, and stable hues.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import {
  getSubagentSummary,
  getSubagentThreadIds,
  getWorkbenchSubagentCommandTargetKey,
  filterSubagentsByParentThreadId,
  filterSubagentThreadSummaries,
  mergeWorkbenchSubagentSummaries,
  reconcileWorkbenchSubagentPage,
  collectWorkbenchSubagentIdentities,
  resolveWorkbenchSubagentCommandTargets,
  getThreadAgentAccentHue,
  getThreadAgentLabelParts,
  getThreadAgentTabLabel,
  getSubagentTabLayout,
  reconcileSubagentTabOrder,
  sortWorkbenchSubagents,
} from "./thread-subagents.ts";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

const fixtureIdentityValues = {
  ProjectId: {
    "project": fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  },
  WorkbenchThreadId: {
    "child": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child"),
    "parent": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent"),
  },
};

const subagent: WorkbenchSubagentSummary = {
  activityStatus: "inactive",
  createdAt: 1,
  cwd: "C:/workspace",
  directSubagentIndex: 0,
  lastActivityAt: 1,
  name: "Mimi",
  parentThreadId: fixtureIdentityValues.WorkbenchThreadId["parent"],
  profileId: "profile",
  profileName: "Lily INFINITE",
  projectId: fixtureIdentityValues.ProjectId["project"],
  threadId: fixtureIdentityValues.WorkbenchThreadId["child"],
  title: "Inspect code",
  updatedAt: 1,
};

test("derives child identity exclusively from durable summaries", () => {
  const summaries = [subagent];
  assert.deepEqual(getSubagentThreadIds(summaries), ["child"]);
  assert.equal(getSubagentSummary(summaries, "child"), subagent);
  assert.equal(getSubagentSummary(summaries, "other"), null);
  assert.deepEqual(
    filterSubagentThreadSummaries([
      { id: "parent" },
      { id: "child" },
    ] as never, new Set(["child"])).map(({ id }) => id),
    ["parent"],
  );
});

test("resolves command selectors without guessing reused subagent names", () => {
  const reusedName = { ...subagent, lifecycle: { kind: "completed" as const, reason: "userCompleted" as const, settled: true }, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("older-child") };
  const targets = [
    { kind: "id" as const, value: "child" },
    { kind: "id" as const, value: "unknown-child" },
    { kind: "name" as const, value: "MIMI" },
    { kind: "name" as const, value: "Missing" },
  ];

  const live = (subagents: typeof subagent[]) => ({ subagentIdentities: [], subagents });
  assert.deepEqual(resolveWorkbenchSubagentCommandTargets(live([subagent]), targets), [
    { fallbackName: null, identity: subagent, subagent, targetKey: "id:child", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child") },
    { fallbackName: null, identity: null, subagent: null, targetKey: "id:unknown-child", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("unknown-child") },
    { fallbackName: "MIMI", identity: subagent, subagent, targetKey: "name:mimi", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child") },
    { fallbackName: "Missing", identity: null, subagent: null, targetKey: "name:missing", threadId: null },
  ]);
  assert.deepEqual(resolveWorkbenchSubagentCommandTargets(live([subagent, reusedName]), [targets[2]!]), [
    { fallbackName: "MIMI", identity: null, subagent: null, targetKey: "name:mimi", threadId: null },
  ]);
  // A running command's name can only mean its current holder; settled namesakes gave the name back.
  assert.deepEqual(resolveWorkbenchSubagentCommandTargets(live([reusedName, subagent]), [targets[2]!], { live: true }), [
    { fallbackName: "MIMI", identity: subagent, subagent, targetKey: "name:mimi", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child") },
  ]);
  assert.equal(resolveWorkbenchSubagentCommandTargets(live([reusedName, { ...reusedName, threadId: subagent.threadId }]),
    [targets[2]!], { live: true })[0]?.subagent, null);
  assert.equal(getWorkbenchSubagentCommandTargetKey({ kind: "id", value: "Case-Sensitive" }), "id:Case-Sensitive");
});

test("a settled command's reused name shows as its newest namesake", () => {
  const first = { ...subagent, createdAt: 10, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("first-mimi") };
  const second = { ...subagent, createdAt: 50, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("second-mimi") };
  const name = [{ kind: "name" as const, value: "Mimi" }];
  assert.equal(resolveWorkbenchSubagentCommandTargets({ subagentIdentities: [], subagents: [second, first] }, name)[0]?.subagent, second);
  assert.equal(resolveWorkbenchSubagentCommandTargets({ subagentIdentities: [], subagents: [first, second] }, name)[0]?.subagent, second);
});

test("a child the live list dropped resolves through the identity its results recorded", () => {
  const recorded = (threadId: string, directSubagentIndex: number) => ({ directSubagentIndex, name: "Mira", parentThreadId: "parent", threadId });
  const scope = { subagentIdentities: [recorded("first-mira", 0), recorded("second-mira", 3)], subagents: [] };
  const [byId] = resolveWorkbenchSubagentCommandTargets(scope, [{ kind: "id", value: "first-mira" }]);
  assert.deepEqual([byId?.identity, byId?.subagent, byId?.threadId], [recorded("first-mira", 0), null, "first-mira"]);
  // A reused name means the newest child the transcript recorded under it.
  const [byName] = resolveWorkbenchSubagentCommandTargets(scope, [{ kind: "name", value: "mira" }]);
  assert.deepEqual([byName?.identity, byName?.threadId], [recorded("second-mira", 3), "second-mira"]);
  // The live list still wins while it holds the child.
  const [live] = resolveWorkbenchSubagentCommandTargets({ ...scope, subagents: [subagent] }, [{ kind: "id", value: "child" }]);
  assert.equal(live?.identity, subagent);
});

test("collects identities only from Workbench's own call results", () => {
  const identity = { directSubagentIndex: 1, name: "Juno", parentThreadId: "parent", threadId: "juno" };
  const call = (server: string) => ({
    arguments: {}, id: server, result: { content: [], structuredContent: { subagentIdentities: [identity] } }, server, status: "completed", tool: "subagent_settle", type: "mcpToolCall",
  }) as never;
  assert.deepEqual(collectWorkbenchSubagentIdentities([call("wb"), call("someone-else")]), [identity]);
});

test("filters durable summaries to direct children without changing their order", () => {
  const earlierChild = { ...subagent, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("earlier-child") };
  const siblingChild = { ...subagent, parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("other-parent"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("sibling-child") };
  const laterChild = { ...subagent, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("later-child") };

  assert.deepEqual(
    filterSubagentsByParentThreadId([earlierChild, siblingChild, laterChild], "parent"),
    [earlierChild, laterChild],
  );
});

test("merges active-project root summaries by durable child identity", () => {
  const earlier = { ...subagent, createdAt: 1, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("earlier") };
  const olderDuplicate = { ...subagent, createdAt: 2, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("duplicate"), title: "Older", updatedAt: 2 };
  const newerDuplicate = { ...olderDuplicate, title: "Newer", updatedAt: 3 };
  const later = { ...subagent, createdAt: 4, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("later") };

  const merged = mergeWorkbenchSubagentSummaries([
    [olderDuplicate, later],
    [earlier, newerDuplicate],
  ]);

  assert.deepEqual(merged.map(({ threadId }) => threadId), ["earlier", "duplicate", "later"]);
  assert.equal(merged[1]?.title, "Newer");
  assert.deepEqual(
    filterSubagentThreadSummaries([
      { id: "root" },
      { id: "earlier" },
      { id: "duplicate" },
      { id: "later" },
    ] as never, new Set(getSubagentThreadIds(merged))).map(({ id }) => id),
    ["root"],
  );
});

test("reuses subagent page state when metadata polling has no visible change", () => {
  const fallback = [subagent];
  assert.equal(reconcileWorkbenchSubagentPage({
    current: null,
    fallback,
    pageSubagents: [{ ...subagent }],
    preserveAdditionalPages: false,
  }), null);

  const current = [{ ...subagent }];
  assert.equal(reconcileWorkbenchSubagentPage({
    current,
    fallback: [],
    pageSubagents: [{ ...subagent }],
    preserveAdditionalPages: false,
  }), current);
});

test("replaces subagent page state when polled metadata changes", () => {
  const current = [{ ...subagent }];
  const reconciled = reconcileWorkbenchSubagentPage({
    current,
    fallback: [],
    pageSubagents: [{ ...subagent, activityStatus: "active", updatedAt: 2 }],
    preserveAdditionalPages: false,
  });

  assert.notEqual(reconciled, current);
  assert.deepEqual(reconciled, [{ ...subagent, activityStatus: "active", updatedAt: 2 }]);
});

test("preserves loaded older subagents when refreshing the first page", () => {
  const firstPageSubagent = { ...subagent, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("first-page") };
  const olderSubagent = { ...subagent, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("older-page") };
  const current = [firstPageSubagent, olderSubagent];
  assert.equal(reconcileWorkbenchSubagentPage({
    current,
    fallback: [],
    pageSubagents: [{ ...firstPageSubagent }],
    preserveAdditionalPages: true,
  }), current);

  assert.deepEqual(reconcileWorkbenchSubagentPage({
    current,
    fallback: [],
    pageSubagents: [{ ...firstPageSubagent, title: "Updated" }],
    preserveAdditionalPages: true,
  }), [
    { ...firstPageSubagent, title: "Updated" },
    olderSubagent,
  ]);
});

test("prefers the durable subagent name while preserving the agent role", () => {
  const thread = { agentNickname: "native nickname", agentRole: "reviewer" };
  assert.deepEqual(getThreadAgentLabelParts(thread, subagent), {
    nickname: "Mimi",
    role: "reviewer",
    text: "Mimi (reviewer)",
  });
  assert.equal(getThreadAgentTabLabel(thread, subagent), "Mimi (reviewer)");
  assert.equal(
    getThreadAgentAccentHue(subagent),
    getThreadAgentAccentHue({ directSubagentIndex: 0, parentThreadId: fixtureIdentityValues.WorkbenchThreadId["parent"] }),
  );
});

test("orders lifecycle deterministically and folds only settled children", () => {
  const working = { ...subagent, lifecycle: { agent: { agentStatus: "working" as const }, kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const }, lastActivityAt: 1, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("working") };
  const attention = { ...subagent, lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const }, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("attention") };
  const terminal = { ...subagent, lifecycle: { kind: "completed" as const, reason: "userCompleted" as const, settled: false }, pinned: true, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("terminal") };
  const settled = { ...terminal, lifecycle: { ...terminal.lifecycle, settled: true }, pinned: false, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("settled") };
  assert.deepEqual(
    sortWorkbenchSubagents([working, settled, terminal, attention]).map(({ threadId }) => threadId),
    ["attention", "terminal", "working", "settled"],
  );
  const layout = getSubagentTabLayout([working, settled, terminal, attention]);
  assert.deepEqual(layout.visible.map(({ threadId }) => threadId), ["attention", "terminal", "working"]);
  assert.deepEqual(layout.collapsed.map(({ threadId }) => threadId), ["settled"]);
  assert.deepEqual(
    getSubagentTabLayout([settled], { revealedThreadIds: new Set(["settled"]) }).visible.map(({ threadId }) => threadId),
    ["settled"],
  );
});

test("tab order stays put through activity and only promotes new or unsettled children", () => {
  const child = (threadId: string, createdAt: number, settled = false): WorkbenchSubagentSummary => ({
    ...subagent, createdAt, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { kind: "completed", reason: "userCompleted", settled },
  });
  const first = reconcileSubagentTabOrder(null, [child("old", 1), child("mid", 2)]);
  assert.deepEqual(first.order, ["mid", "old"], "first sight orders newest-created first");
  const busy = [{ ...child("old", 1), lastActivityAt: 99, lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const } }, child("mid", 2)];
  assert.equal(reconcileSubagentTabOrder(first, busy), first, "activity and lifecycle changes keep the same order object");
  const added = reconcileSubagentTabOrder(first, [...busy, child("new", 3)]);
  assert.deepEqual(added.order, ["new", "mid", "old"]);
  const settledOld = reconcileSubagentTabOrder(added, [child("old", 1, true), child("mid", 2), child("new", 3)]);
  assert.deepEqual(settledOld.order, ["new", "mid", "old"], "settling does not move a tab");
  assert.deepEqual(reconcileSubagentTabOrder(settledOld, [child("old", 1), child("mid", 2), child("new", 3)]).order, ["old", "new", "mid"]);
  assert.deepEqual(reconcileSubagentTabOrder(added, [child("old", 1), child("new", 3)]).order, ["new", "old"]);
  assert.deepEqual(
    getSubagentTabLayout([child("old", 1), child("mid", 2, true), child("new", 3)], { order: ["old", "mid", "new"] }).visible.map(({ threadId }) => threadId),
    ["old", "new"],
  );
});
