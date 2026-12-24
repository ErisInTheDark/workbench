/* No production exports. Tests protect sidebar rows staying list-rendering only: per-thread detail and claim paths never ride a row, older daemons' path rows still count, and subagents fold into their parent's claims instead of listing, while forwarded descendants asking for the user, here at any depth or elsewhere, keep their top row untucked. */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema } from "../identity.ts";
import { forwardedAskingAncestors, projectSidebarRow, projectSidebarRowSnapshot, WorkbenchThreadSidebarRowSchema } from "./thread-sidebar-row.ts";
import { isThreadTuckedForTurn, type WorkbenchThreadSidebarEntry } from "./thread-state.ts";
import { getWorkbenchGitArcClaimCounts, getWorkbenchGitArcPlanScopeCount } from "./thread-git-arc-counts.ts";

const id = (suffix: number) => WorkbenchThreadIdSchema.parse(`00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`);
const parentId = id(1);

function thread(threadId = parentId): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> {
  return {
    activityAt: 12_000,
    entryKind: "thread",
    gitArc: null,
    gitArcPlan: null,
    gitCommitHistory: { count: 1, revision: "1.0.0" },
    provider: "codex", threadId,
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    previousTitles: [{ title: "older title", usedAt: 1 }],
    profile: {
      kind: "custom",
      settings: { agentPath: null, harness: "codex", model: "gpt", reasoningEffort: null, serviceTier: null },
    },
    title: "heavy",
  };
}

const subagent = (threadId: string, name: string, parentThreadId: string, gitArc: unknown) => ({
  entryKind: "subagent", provider: "codex", threadId, name, title: `${name} task`, parentThreadId,
  directSubagentIndex: 0, gitArc,
}) as unknown as WorkbenchThreadSidebarEntry;
const arc = (phase: "active" | "stashed", paths: string[]) => ({
  phase, claimedPaths: phase === "active" ? paths : [], ...(phase === "stashed" ? { stashedPaths: paths } : {}),
});

test("subagents never list as sidebar rows; their parent carries only its direct children's active claims", () => {
  const snapshot = projectSidebarRowSnapshot({
    projectId: "project", revision: 1, freshness: "fresh", error: null, entries: [
      thread(),
      subagent(id(2), "Zed", parentId, arc("active", ["src/b.ts"])),
      subagent(id(3), "Stash", parentId, arc("stashed", ["src/s.ts"])),
      subagent(id(4), "Other", id(9), arc("active", ["src/o.ts"])),
      subagent(id(5), "Idle", parentId, null),
    ],
  } as never);
  assert.deepEqual(snapshot.entries.map(entry => entry.entryKind), ["thread"]);
  const parent = snapshot.entries[0]!;
  assert.deepEqual(parent.entryKind === "thread" ? parent.subagentClaims?.map(({ name, claimCount }) => [name, claimCount]) : null,
    [["Zed", 1]]);
  assert.equal(projectSidebarRowSnapshot(snapshot), snapshot, "folded snapshots re-project by identity, keeping their claims");
});

test("a forwarded descendant needing the user, at any depth, keeps its top-level row active", () => {
  const forwarded = (threadId: string, name: string, lifecycle: object, parentThreadId = parentId) =>
    ({ ...subagent(threadId, name, parentThreadId, null), forwarded: true, lifecycle }) as unknown as WorkbenchThreadSidebarEntry;
  const working = { kind: "working", settled: false };
  const asks = { kind: "needsAttention", settled: false };
  const project = (entries: unknown[]) => projectSidebarRowSnapshot({
    projectId: "project", revision: 1, freshness: "fresh", error: null, entries: [thread(), ...entries],
  } as never).entries[0]!;
  const quiet = project([
    forwarded(id(2), "Nova", working),
    forwarded(id(3), "Gone", { kind: "needsAttention", settled: true }),
    forwarded(id(4), "Other", asks, id(9)),
    { ...subagent(id(5), "Managed", parentId, null), forwarded: false, lifecycle: asks },
  ]);
  assert.ok(quiet.entryKind === "thread");
  assert.equal(quiet.forwardedAttention, undefined, "settled, managed and other families' children ask nothing of this row");
  const asking = project([forwarded(id(2), "Nova", working), forwarded(id(6), "Kiko", asks)]);
  assert.ok(asking.entryKind === "thread");
  assert.equal(asking.forwardedAttention, true);
  const deep = project([forwarded(id(2), "Nova", working), forwarded(id(6), "Mochi", asks, id(2))]);
  assert.ok(deep.entryKind === "thread");
  assert.equal(deep.forwardedAttention, true, "a forwarded grandchild asking reaches the top row");
});

test("forwardedAskingAncestors marks every ancestor of an asking forwarded subagent, and of each thread asking elsewhere", () => {
  const forwarded = (threadId: string, parentThreadId: string, kind: string) =>
    ({ ...subagent(threadId, "Child", parentThreadId, null), forwarded: true, lifecycle: { kind, settled: false } }) as unknown as WorkbenchThreadSidebarEntry;
  const entries = [thread(), forwarded(id(2), parentId, "working"), forwarded(id(3), id(2), "needsAttention"), forwarded(id(4), id(2), "working")];
  assert.deepEqual([...forwardedAskingAncestors(entries, new Set())].sort(), [parentId, id(2)].sort());
  const quiet = [thread(), forwarded(id(2), parentId, "working"), forwarded(id(4), id(2), "working")];
  assert.deepEqual([...forwardedAskingAncestors(quiet, new Set([id(4)]))].sort(), [parentId, id(2), id(4)].sort(),
    "a thread whose descendant elsewhere asks marks itself and its ancestors");
  assert.equal(forwardedAskingAncestors(quiet, new Set()).size, 0);
});

test("a working parent whose forwarded child elsewhere needs the user stays out of the tuck, with or without children here", () => {
  const working = { ...thread(), lifecycle: { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } } };
  const quiet = { ...working, threadId: id(7) };
  const project = (entries: unknown[]) => projectSidebarRowSnapshot({
    projectId: "project", revision: 1, freshness: "fresh", error: null, entries,
  } as never, new Set([parentId]));
  const alone = project([working, quiet]);
  assert.deepEqual(alone.entries.map(row => isThreadTuckedForTurn(row)), [false, true]);
  const withChildren = project([working, quiet, subagent(id(2), "Zed", parentId, arc("active", ["src/b.ts"]))]);
  const parent = withChildren.entries[0]!;
  assert.ok(parent.entryKind === "thread");
  assert.equal(isThreadTuckedForTurn(parent), false);
  assert.equal(parent.subagentClaims?.length, 1, "local children still fold beside it");
  assert.equal(isThreadTuckedForTurn(projectSidebarRowSnapshot(alone).entries[0]), false, "re-projecting a lean snapshot keeps it");
  assert.equal(isThreadTuckedForTurn(projectSidebarRowSnapshot({
    projectId: "project", revision: 2, freshness: "fresh", error: null, entries: [working],
  } as never).entries[0]), true, "once nothing asks, the parent tucks again");
});

test("re-projecting unchanged full entries keeps every row's identity, so keyed diffs skip them", () => {
  const entries = [thread(), thread(id(6)), subagent(id(2), "Zed", parentId, arc("active", ["src/b.ts"]))];
  const project = () => projectSidebarRowSnapshot({ projectId: "project", revision: 1, freshness: "fresh", error: null, entries } as never);
  const first = project();
  const second = project();
  assert.equal(first.entries.length, 2);
  first.entries.forEach((row, index) => assert.equal(second.entries[index], row));
  const changed = projectSidebarRowSnapshot({
    projectId: "project", revision: 2, freshness: "fresh", error: null, entries: [entries[0], { ...thread(id(6)), title: "renamed" }, entries[2]],
  } as never);
  assert.equal(changed.entries[0], first.entries[0]);
  assert.notEqual(changed.entries[1], first.entries[1]);
});

test("rows from older daemons still carrying paths parse and count the same as count rows", () => {
  const commit = "a".repeat(40);
  const base = projectSidebarRow(thread());
  const legacy = WorkbenchThreadSidebarRowSchema.parse({
    ...base, gitArc: { phase: "active", checkpointCommit: commit, proposals: [], claimedPaths: ["a.ts", "b.ts"], stashedPaths: ["s.ts"] },
    gitArcPlan: { checkpointCommit: commit, scopePaths: ["c.ts"] },
  });
  const current = WorkbenchThreadSidebarRowSchema.parse({
    ...base, gitArc: { phase: "active", checkpointCommit: commit, proposals: [], claimCount: 2, stashCount: 1 },
    gitArcPlan: { checkpointCommit: commit, scopeCount: 1 },
  });
  const counts = (row: typeof legacy) => row.entryKind === "thread"
    ? [getWorkbenchGitArcClaimCounts(row.gitArc), getWorkbenchGitArcPlanScopeCount(row.gitArcPlan)] : null;
  assert.deepEqual(counts(legacy), counts(current));
  assert.deepEqual(counts(current), [{ claimed: 2, stashed: 1 }, 1]);
});

test("a full thread entry projects to a row without per-thread detail or claim paths that the strict row schema accepts", () => {
  const commit = "a".repeat(40);
  const row = projectSidebarRow({
    ...thread(),
    gitArc: {
      checkpointCommit: commit, claimedPaths: ["src/a.ts", "src/b.ts"], stashedPaths: ["src/s.ts"], intentDescription: "",
      intentName: "busy", phase: "active", proposals: [], updatedAt: "2026-11-09T00:00:00.000Z",
    },
    gitArcPlan: { checkpointCommit: commit, intentDescription: "", intentName: "next", scopePaths: ["src/c.ts"], updatedAt: "2026-11-09T00:00:00.000Z" },
  } as WorkbenchThreadSidebarEntry);
  assert.deepEqual(["gitCommitHistory", "previousTitles", "profile"].filter(field => field in row), []);
  assert.ok(!JSON.stringify(row).includes("src/"), "claim, stash and plan paths ride the claims read, never a row");
  assert.ok(row.entryKind === "thread");
  assert.deepEqual([row.gitArc?.claimCount, row.gitArc?.stashCount, row.gitArcPlan?.scopeCount], [2, 1, 1]);
  assert.equal(WorkbenchThreadSidebarRowSchema.safeParse(row).success, true);
});
