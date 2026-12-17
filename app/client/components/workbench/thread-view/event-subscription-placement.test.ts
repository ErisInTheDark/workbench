/*
 * No production exports. Tests protect the events panel's row placement: paused rows sit under their own heading, and rows keep
 * the places they showed while the pointer holds them, moving only once released.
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
  const held = EventSubscriptionPlacement.hold(EventSubscriptionPlacement.place(before, null));
  const changed = [{ id: "a", paused: true as const }, { id: "b" }, { id: "c" }, { id: "e" }];

  const kept = EventSubscriptionPlacement.place(changed, held);
  assert.deepEqual({ listening: ids(kept.listening), paused: ids(kept.paused) }, { listening: ["a", "b", "e"], paused: ["c"] });
  assert.equal(kept.listening[0]!.paused, true, "a held row still shows its new state");

  const released = EventSubscriptionPlacement.place(changed, null);
  assert.deepEqual({ listening: ids(released.listening), paused: ids(released.paused) }, { listening: ["b", "c", "e"], paused: ["a"] });
});
