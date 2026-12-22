/*
 * No production exports. Tests protect held turn ends: only the stopping turn's end waits, a carried stop drops it even when it
 * arrives late, and an uncarried stop applies it once or lets a later end through.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchHeldTurnEnds from "./WorkbenchHeldTurnEnds";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const stopped = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const other = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000003");

function fixture() {
  const held = new WorkbenchHeldTurnEnds(() => assert.fail("nothing fails"));
  let applied = 0;
  const end = async () => { applied += 1; };
  return { held, end, applied: () => applied };
}

test("only the stopping turn's end waits", () => {
  const { held, end } = fixture();
  assert.equal(held.hold(threadId, stopped, end), false, "nothing is stopping");
  held.stopping(threadId, stopped);
  assert.equal(held.hold(threadId, other, end), false);
  assert.equal(held.hold(threadId, stopped, end), true);
});

test("a carried stop drops the end, including one arriving after it settled", async () => {
  const { held, end, applied } = fixture();
  held.stopping(threadId, stopped);
  held.hold(threadId, stopped, end);
  held.settle(threadId, stopped, true);
  assert.equal(held.hold(threadId, stopped, end), true, "a late end is dropped too");
  held.settle(threadId, stopped, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(applied(), 0);
});

test("an uncarried stop applies the held end once, or lets an end arriving later through", async () => {
  const { held, end, applied } = fixture();
  held.stopping(threadId, stopped);
  held.hold(threadId, stopped, end);
  held.hold(threadId, stopped, end);
  held.settle(threadId, stopped, false);
  held.settle(threadId, stopped, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(applied(), 1);

  held.stopping(threadId, other);
  held.settle(threadId, other, false);
  assert.equal(held.hold(threadId, other, end), false, "the end applies normally");
});
