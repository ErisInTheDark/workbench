/*
 * No production exports. Tests protect the events panel's row placement: paused rows sit under their own heading, and rows keep
 * the places they showed while the pointer holds them, moving only once released, except rows the user moved.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { EventSubscriptionPlacement } from "./event-subscription-placement";

const ids = (rows: readonly { id: string }[]) => rows.map(row => row.id);

test("paused rows go under their own heading, each group in subscription order", () => {
  const placed = EventSubscriptionPlacement.place([{ id: "a" }, { id: "b", paused: true }, { id: "c" }, { id: "d", paused: true }], null);
  assert.deepEqual({ listening: ids(placed.listening), paused: ids(placed.paused) }, { listening: ["a", "c"], paused: ["b", "d"] });
});

test("held places keep rows where they showed until released, with new rows after", () => {
  const before = [{ id: "a" }, { id: "b" }, { id: "c", paused: true as const }];
  const held = EventSubscriptionPlacement.hold(before);
  const changed = [{ id: "a", paused: true as const }, { id: "b" }, { id: "c" }, { id: "e" }];

  const kept = EventSubscriptionPlacement.place(changed, held);
  assert.deepEqual({ listening: ids(kept.listening), paused: ids(kept.paused) }, { listening: ["a", "b", "e"], paused: ["c"] });
  assert.equal(kept.listening[0]!.paused, true, "a held row still shows its new state");

  const released = EventSubscriptionPlacement.place(changed, null);
  assert.deepEqual({ listening: ids(released.listening), paused: ids(released.paused) }, { listening: ["b", "c", "e"], paused: ["a"] });
});

test("rows the user moves leave the hold at once, landing where release would put them, while other changes still wait", () => {
  const before = [{ id: "a" }, { id: "b", paused: true as const }, { id: "c" }, { id: "d" }];
  const held = EventSubscriptionPlacement.adopt(EventSubscriptionPlacement.hold(before), ["c"], true);
  const resumedElsewhere = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

  const shown = EventSubscriptionPlacement.place(resumedElsewhere, held);
  assert.deepEqual({ listening: ids(shown.listening), paused: ids(shown.paused) }, { listening: ["a", "d"], paused: ["b", "c"] });

  const reverted = EventSubscriptionPlacement.place(resumedElsewhere, EventSubscriptionPlacement.adopt(held, ["c"], false));
  assert.deepEqual({ listening: ids(reverted.listening), paused: ids(reverted.paused) }, { listening: ["a", "c", "d"], paused: ["b"] });
});
