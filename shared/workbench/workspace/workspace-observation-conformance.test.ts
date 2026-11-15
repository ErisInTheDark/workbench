/*
 * No exports. Protect held observations from being reparsed whole on every delta while changed nodes stay conformed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { diffObservationValue, observationWire } from "./observation-patch";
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

const held = (view: ThreadObservation) => ({ wire: observationWire(view), view });
const arcOf = (observation: ThreadObservation) => {
  const entry = observation.data?.entries[0];
  return entry && "gitArc" in entry ? entry.gitArc : undefined;
};

test("a thread tick conforms only what changed, so untouched parts of a held observation keep their identity", () => {
  const before = thread(1, false);
  const after = thread(2, true);
  const delta = diffObservationValue(before, after, workspaceObservationShape("thread"))!;
  const applied = applyWorkspaceObservationDelta(held(before), delta).view as ThreadObservation;
  assert.deepEqual(applied, after);
  assert.equal(applied.runtime[sibling], before.runtime[sibling], "an untouched thread's runtime is not rebuilt");
  assert.equal(applied.data?.remoteSubagents, before.data?.remoteSubagents, "untouched observation fields are not rebuilt");
  assert.ok(arcOf(before));
  assert.equal(arcOf(applied), arcOf(before), "an entry tick keeps its untouched arc instead of conforming it again");
});

test("an unreadable changed field is reported and kept out of the view instead of failing the observation", () => {
  const before = thread(1, false);
  const discarded: PropertyKey[][] = [];
  const runtime = applyWorkspaceObservationDelta(held(before), { objects: { runtime: { objects: { [root]: { set: { turnLive: "yes" } } } } } },
    report => discarded.push(...report.discardedPaths));
  assert.notEqual((runtime.view as ThreadObservation).runtime[root]?.turnLive, "yes");
  assert.equal(runtime.wire.runtime && JSON.stringify(runtime.wire.runtime).includes("\"yes\""), true, "the wire keeps what the sender holds");
  assert.ok(discarded.length);
  const tick = diffObservationValue(before, thread(2, false), workspaceObservationShape("thread"))!;
  const entryKey = tick.objects?.data?.collections?.entries?.update?.[0]?.key;
  assert.ok(entryKey);
  const entry = applyWorkspaceObservationDelta(held(before), { objects: { data: { collections: { entries: {
    update: [{ key: entryKey, delta: { set: { activityAt: -1 } } }],
  } } } } }, report => discarded.push(...report.discardedPaths));
  assert.ok(!(entry.view as ThreadObservation).data?.entries.some(item => item.activityAt === -1));
  const recovered = applyWorkspaceObservationDelta(entry, tick).view as ThreadObservation;
  assert.equal(recovered.data?.entries[0]?.activityAt, 2, "a later valid change reads the entry again");
});
