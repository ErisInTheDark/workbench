/*
 * Tests the delivered-range arithmetic: joining only on proof, following removals and the live end, sizing unread stretches.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addTranscriptRangeRead, fitTranscriptRanges, listTranscriptUnreadStretches, placeInTranscriptStretch,
} from "./transcript-delivered-ranges";

const at = (turnIndex: number, itemPosition: number) => ({ itemId: `${turnIndex}.${itemPosition}`, itemPosition, turnIndex });
const span = (ranges: readonly { first: { itemId: string }; last: { itemId: string } }[]) => ranges.map(range => `${range.first.itemId}-${range.last.itemId}`);
const island = { first: at(2, 0), last: at(2, 4) };
const tail = { first: at(9, 0), last: at(9, 9) };

test("ranges join only when a read leaves nothing between its run and the bound it was given", () => {
  const upward = { after: island.last, before: tail.first, first: at(2, 5), last: at(3, 2), hasMore: false };
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { ...upward, hasNewer: true })), ["2.0-3.2", "9.0-9.9"],
    "a run that grew the island but left history above it stays apart from the tail");
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { ...upward, hasNewer: false })), ["2.0-9.9"]);
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { after: island.last, before: tail.first, hasMore: false, hasNewer: false })),
    ["2.0-9.9"], "an empty read between two ranges proves they touch");
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { after: island.last, before: tail.first, hasMore: true, hasNewer: false })),
    ["2.0-2.4", "9.0-9.9"], "an empty read that stopped short proves nothing");
});

test("a run read without bounds joins only the ranges it overlaps", () => {
  const read = { hasMore: true, hasNewer: true };
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { ...read, first: at(5, 0), last: at(5, 3) })), ["2.0-2.4", "5.0-5.3", "9.0-9.9"]);
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { ...read, first: at(2, 3), last: at(3, 1) })), ["2.0-3.1", "9.0-9.9"]);
  assert.deepEqual(span(addTranscriptRangeRead([island, tail], { ...read, first: at(3, 0), last: at(3, 1) })), ["2.0-2.4", "3.0-3.1", "9.0-9.9"],
    "turns next to each other are not proof");
});

test("ranges follow removed ends and the live end", () => {
  const delivered = [at(2, 1), at(2, 2), at(9, 0), at(9, 9), at(10, 0)];
  assert.deepEqual(span(fitTranscriptRanges([island, tail], delivered)), ["2.1-2.2", "9.0-10.0"]);
  assert.deepEqual(span(fitTranscriptRanges([island, tail], delivered.slice(2))), ["9.0-10.0"], "an emptied range goes");
  assert.deepEqual(span(fitTranscriptRanges([], delivered)), ["2.1-10.0"], "a first delivery is one range");
});

test("unread stretches are sized from turn extents and a place inside one names a turn and position", () => {
  const extents = [0, 1, 2, 3, 4].map(turnIndex => ({ turnId: `t${turnIndex}`, turnIndex, items: 10, firstPosition: 0, lastPosition: 9 }));
  const late = { first: at(4, 5), last: at(4, 9) };
  const stretches = listTranscriptUnreadStretches([island, late], extents, false);
  assert.deepEqual(stretches.map(stretch => [stretch.after?.itemId ?? null, stretch.before.itemId, stretch.items]),
    [[null, "2.0", 20], ["2.4", "4.5", 20]], "two whole turns lead; half of turn 2, turn 3 and half of turn 4 sit between");
  assert.deepEqual(listTranscriptUnreadStretches([island, late], extents, true).map(stretch => stretch.before.itemId), ["4.5"],
    "nothing leads a thread read to its start");
  const between = stretches[1]!;
  assert.deepEqual(placeInTranscriptStretch(between, extents, 0), { turnIndex: 2, itemPosition: 5 });
  assert.deepEqual(placeInTranscriptStretch(between, extents, 0.5), { turnIndex: 3, itemPosition: 5 });
  assert.deepEqual(placeInTranscriptStretch(between, extents, 1), { turnIndex: 4, itemPosition: 5 });
  assert.deepEqual(placeInTranscriptStretch(between, [], 0.5), { turnIndex: 4, itemPosition: 5 }, "without extents a place falls back to the newer end");
});
