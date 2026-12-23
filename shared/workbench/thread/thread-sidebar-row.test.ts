/* No production exports. Tests protect sidebar rows staying list-rendering only: per-thread detail and claim paths never ride a row, older daemons' path rows still count, and subagents fold into their parent's claims and forwarded children instead of listing. */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema } from "../identity.ts";
import { projectSidebarRow, projectSidebarRowSnapshot, WorkbenchThreadSidebarRowSchema } from "./thread-sidebar-row.ts";
import type { WorkbenchThreadSidebarEntry } from "./thread-state.ts";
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

test("a parent row lists its unsettled forwarded children and whether one needs attention", () => {
  const forwarded = (threadId: string, name: string, lifecycle: object, parentThreadId = parentId) =>
    ({ ...subagent(threadId, name, parentThreadId, null), forwarded: true, lifecycle }) as unknown as WorkbenchThreadSidebarEntry;
  const working = { kind: "working", settled: false };
  const project = (entries: unknown[]) => projectSidebarRowSnapshot({
    projectId: "project", revision: 1, freshness: "fresh", error: null, entries: [thread(), ...entries],
  } as never).entries[0]!;
  const quiet = project([
    forwarded(id(2), "Nova", working),
    forwarded(id(3), "Gone", { kind: "completed", settled: true }),
    forwarded(id(4), "Other", working, id(9)),
    { ...subagent(id(5), "Managed", parentId, null), forwarded: false, lifecycle: { kind: "needsAttention", settled: false } },
  ]);
  assert.ok(quiet.entryKind === "thread");
  assert.deepEqual(quiet.forwardedSubagents, [id(2)], "settled, unforwarded and other parents' children stay off");
  assert.equal(quiet.forwardedAttention, undefined, "an unforwarded child's attention is its parent's own business");
  const asking = project([forwarded(id(2), "Nova", working), forwarded(id(6), "Kiko", { kind: "needsAttention", settled: false })]);
  assert.ok(asking.entryKind === "thread");
  assert.deepEqual(asking.forwardedSubagents, [id(2), id(6)]);
  assert.equal(asking.forwardedAttention, true);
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
