/* No exports. Protect admission before routing, per-thread receipt order, and settling only holds no routing owner adopted. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { WorkbenchAdmissionDrainingError } from "./WorkbenchThreadAdmissionController";
import WorkbenchInputAdmissionController from "./WorkbenchInputAdmissionController";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");

function fixture() {
  const holds = new Map<string, WorkbenchSteerHistoryEntry>();
  const owner = new WorkbenchInputAdmissionController({
    record: async observations => {
      for (const observation of observations) {
        if (observation.kind !== "steer") continue;
        // Like the transcript, a new hold gets its item identity on record.
        const itemId = observation.publicItemId ?? `item:${observation.entry.entryKey}`;
        holds.set(itemId, { ...observation.entry, itemId });
      }
      return { changedThreadIds: [threadId] };
    },
    readHeldSteers: async () => [...holds.values()],
    now: () => 1,
    log: () => {},
  });
  const hold = (id: string) => ({ threadId, turnId, entryKey: `admission:${id}`, clientId: id, input: [{ type: "text" as const, text: id, text_elements: [] }] });
  const states = () => [...holds.values()].map(entry => `${entry.entryKey}:${entry.status}`);
  return { owner, holds, hold, states };
}

test("a message is held before its route runs, and its sender is answered without waiting for the route", async () => {
  const f = fixture();
  const release = Promise.withResolvers<void>();
  let routed = false;
  const itemId = await f.owner.admit(f.hold("a"), async heldItemId => {
    assert.equal(f.holds.get(heldItemId)?.status, "pending", "the route sees the hold it may adopt");
    await release.promise;
    routed = true;
  });
  assert.deepEqual(f.states(), ["admission:a:pending"]);
  assert.equal(f.holds.get(itemId)?.clientUserMessageId, "a");
  assert.equal(routed, false);
  release.resolve();
  await f.owner.settled(threadId);
  assert.equal(routed, true);
  assert.deepEqual(f.states(), ["admission:a:dismissed"], "a route that delivered leaves nothing pending");
});

test("each thread routes its admissions in receipt order", async () => {
  const f = fixture();
  const order: string[] = [];
  const first = Promise.withResolvers<void>();
  await f.owner.admit(f.hold("a"), async () => { await first.promise; order.push("a"); });
  await f.owner.admit(f.hold("b"), async () => { order.push("b"); });
  await Promise.resolve();
  assert.deepEqual(order, []);
  first.resolve();
  await f.owner.settled(threadId);
  assert.deepEqual(order, ["a", "b"]);
});

test("a failed route leaves its hold undelivered with the cause, and a draining one interrupted", async () => {
  const f = fixture();
  await f.owner.admit(f.hold("a"), async () => { throw new Error("provider unavailable"); });
  await f.owner.admit(f.hold("b"), async () => { throw new WorkbenchAdmissionDrainingError("Thread message admission"); });
  await f.owner.settled(threadId);
  assert.deepEqual(f.states(), ["admission:a:failed", "admission:b:interrupted"]);
  assert.equal([...f.holds.values()][0]!.error, "provider unavailable");
});

test("a hold another owner adopted while routing is left to that owner", async () => {
  const f = fixture();
  await f.owner.admit(f.hold("a"), async heldItemId => {
    f.holds.set(heldItemId, { ...f.holds.get(heldItemId)!, entryKey: "compaction:a" });
    throw new Error("must not fail an adopted hold");
  });
  await f.owner.settled(threadId);
  assert.deepEqual(f.states(), ["compaction:a:pending"]);
});
