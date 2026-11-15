/*
 * No exports. Protect held observations from being reparsed whole on every delta while changed nodes stay conformed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { diffObservationValue } from "./observation-patch";
import { WorkspaceObservationSchema, workspaceObservationShape, type WorkspaceObservation } from "./workspace-observation";
import { applyWorkspaceObservationDelta } from "./workspace-observation-conformance";

const root = "00000001-0000-4000-8000-000000000000";
const sibling = "00000002-0000-4000-8000-000000000000";
const subscriptionId = "00000000-0000-4000-8000-000000000001";

type ThreadObservation = Extract<WorkspaceObservation, { kind: "thread" }>;
const thread = (activityAt: number, turnLive: boolean) => WorkspaceObservationSchema.parse({
  kind: "thread", subscriptionId, generation: 1, revision: 1, phase: "current", failure: null,
  owner: { phase: "pending", failure: null },
  data: {
    entries: [{
      entryKind: "thread", title: "root", activityAt, waitingOnThreads: [], provider: "codex", threadId: root,
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      gitArc: { phase: "active", checkpointCommit: "a".repeat(40), claimedPaths: ["a.ts", "b.ts"], stashedPaths: [], proposals: [],
        intentName: "work", intentDescription: "", updatedAt: "2026-11-15T00:00:00.000Z" },
    }],
    remoteSubagents: [], error: null, freshness: "fresh", projectId: "project", revision: 1, subscriptionId,
    target: { kind: "provider", threadId: root }, updateKind: "threadObservation", version: 2,
  },
  runtime: { [root]: { tokenUsage: null, turnLive }, [sibling]: { tokenUsage: null, skills: [] } },
}) as ThreadObservation;

test("a thread tick conforms only what changed, so untouched parts of a held observation keep their identity", () => {
  const before = thread(1, false);
  const after = thread(2, true);
  const delta = diffObservationValue(before, after, workspaceObservationShape("thread"))!;
  const applied = applyWorkspaceObservationDelta(before, delta) as ThreadObservation;
  assert.deepEqual(applied, after);
  assert.equal(applied.runtime[sibling], before.runtime[sibling], "an untouched thread's runtime is not rebuilt");
  assert.equal(applied.data?.remoteSubagents, before.data?.remoteSubagents, "untouched observation fields are not rebuilt");
});

test("an invalid changed field still rejects the delta instead of slipping past the skipped whole pass", () => {
  const before = thread(1, false);
  assert.throws(() => applyWorkspaceObservationDelta(before, { objects: { runtime: { objects: { [root]: { set: { turnLive: "yes" } } } } } }));
  const tick = diffObservationValue(before, thread(2, false), workspaceObservationShape("thread"))!;
  const entryKey = tick.objects?.data?.collections?.entries?.update?.[0]?.key;
  assert.ok(entryKey);
  assert.throws(() => applyWorkspaceObservationDelta(before, { objects: { data: { collections: { entries: {
    update: [{ key: entryKey, delta: { set: { activityAt: -1 } } }],
  } } } } }));
});
