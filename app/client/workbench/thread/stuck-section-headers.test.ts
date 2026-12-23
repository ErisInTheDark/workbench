/*
 * No exports. Tests protect which section headers stack at each edge: below or resting on their bottom slots, above
 * their top slots, and a folder's sub-sections stacking above the list's own only while their folder reaches the slot.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { stuckSectionHeaders, type SectionHeaderPlacement } from "./stuck-section-headers";

const edges = { bottom: 500, pitch: 32, top: 100 };
const list = (tops: readonly number[]): SectionHeaderPlacement[] =>
  tops.map((top, index) => ({ folder: null, id: ["working", "snoozed", "settled"][index] ?? String(index), top }));

test("list headers below the bottom edge stack there in list order", () => {
  assert.deepEqual(stuckSectionHeaders(list([800, 832, 864]), edges), { bottom: ["working", "snoozed", "settled"], top: [] });
});

test("headers resting on their bottom slots stay stacked, and one risen above its slot leaves", () => {
  // Slots sit one pitch apart, ending at the bottom edge: 404, 436, 468.
  assert.deepEqual(stuckSectionHeaders(list([404, 436, 468]), edges).bottom, ["working", "snoozed", "settled"]);
  assert.deepEqual(stuckSectionHeaders(list([402, 436, 468]), edges).bottom, ["snoozed", "settled"]);
});

test("list headers scrolled above their top slots stack there", () => {
  assert.deepEqual(stuckSectionHeaders(list([-500, 200, 900]), edges), { bottom: ["settled"], top: ["working"] });
  assert.deepEqual(stuckSectionHeaders(list([100, 300, 340]), edges).top, []);
});

test("a folder's sub-sections stack above the list's slots only while the folder reaches theirs", () => {
  const folderHeaders = (folderTop: number): SectionHeaderPlacement[] => [
    { folder: { bottom: 900, id: "f", top: folderTop }, id: "f:working", top: 700 },
    { folder: { bottom: 900, id: "f", top: folderTop }, id: "f:snoozed", top: 732 },
    ...list([2000, 2032, 2064]),
  ];
  assert.deepEqual(stuckSectionHeaders(folderHeaders(50), edges).bottom, ["f:working", "f:snoozed", "working", "snoozed", "settled"]);
  // Its slots sit above the list's three: 340 and 372; a folder starting below them has nothing to stack.
  assert.deepEqual(stuckSectionHeaders(folderHeaders(450), edges).bottom, ["working", "snoozed", "settled"]);
});
