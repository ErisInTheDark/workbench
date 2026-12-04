/*
 * Exports:
 * - TranscriptDeliveredRange: one run of delivered items with nothing unread between its ends.
 * - TranscriptRangeRead: the bounds one daemon read was given, the run it returned and what remained on each side.
 * - addTranscriptRangeRead: fold a read into the ranges, joining neighbours only where the read proved nothing lies between.
 * - fitTranscriptRanges: keep each range's ends on items that are still delivered, and the newest range up to the live end.
 * - TranscriptUnreadStretch/listTranscriptUnreadStretches: the unread history before and between ranges, sized from turn extents.
 * - placeInTranscriptStretch: the transcript place a fraction of the way through an unread stretch.
 */
import type {
  WorkbenchTranscriptItemCursor, WorkbenchTranscriptItemPlace, WorkbenchTranscriptTurnExtent,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { compareWorkbenchTranscriptItemCursors as order } from "workbench-shared/workbench/transcript/workbench-transcript-envelope";

type Cursor = WorkbenchTranscriptItemCursor;

export interface TranscriptDeliveredRange {
  first: Cursor;
  last: Cursor;
}

export interface TranscriptRangeRead {
  /** Exclusive bounds the read was given. */
  after?: Cursor;
  before?: Cursor;
  /** Ends of the contiguous run it returned; absent when it returned nothing. */
  first?: Cursor;
  last?: Cursor;
  /** Items remain between the run and `after` (the thread's start without one). */
  hasMore: boolean;
  /** Items remain between the run and `before`. */
  hasNewer: boolean;
}

export interface TranscriptUnreadStretch {
  /** Last delivered item before the stretch; null when it reaches the thread's start. */
  after: Cursor | null;
  /** First delivered item after it. */
  before: Cursor;
  /** Estimated items inside, from turn extents. */
  items: number;
}

/**
 * A read reaches a bound only when it left nothing between its run and that bound; only then do the run and the range
 * ending at that bound become one. Turns that merely sit next to each other prove nothing.
 */
export function addTranscriptRangeRead(ranges: readonly TranscriptDeliveredRange[], read: TranscriptRangeRead): TranscriptDeliveredRange[] {
  let first = read.after && !read.hasMore ? read.after : read.first;
  let last = read.before && !read.hasNewer ? read.before : read.last;
  if (!first || !last || order(first, last) > 0) return [...ranges];
  const apart: TranscriptDeliveredRange[] = [];
  for (const range of ranges) {
    if (order(range.last, first) < 0 || order(range.first, last) > 0) {
      apart.push(range);
      continue;
    }
    if (order(range.first, first) < 0) first = range.first;
    if (order(range.last, last) > 0) last = range.last;
  }
  return [...apart, { first, last }].sort((left, right) => order(left.first, right.first));
}

/**
 * `delivered` is every delivered item, oldest first. A range whose end item was removed shrinks to its nearest delivered
 * one, an emptied range goes, and the newest range follows the live end.
 */
export function fitTranscriptRanges(ranges: readonly TranscriptDeliveredRange[], delivered: readonly Cursor[]): TranscriptDeliveredRange[] {
  const newest = delivered.at(-1);
  if (!newest) return [];
  if (!ranges.length) return [{ first: delivered[0]!, last: newest }];
  return ranges.flatMap((range, index) => {
    const tail = index === ranges.length - 1;
    const first = delivered.find(cursor => order(cursor, range.first) >= 0);
    const last = tail ? newest : delivered.findLast(cursor => order(cursor, range.last) <= 0);
    return first && last && order(first, last) <= 0 ? [{ first, last }] : [];
  });
}

/** Items of one turn that lie strictly between two cursors, estimated from where its positions start and end. */
function itemsInside(extent: WorkbenchTranscriptTurnExtent, after: Cursor | null, before: Cursor) {
  if ((after && extent.turnIndex < after.turnIndex) || extent.turnIndex > before.turnIndex) return 0;
  const low = after && extent.turnIndex === after.turnIndex ? after.itemPosition : extent.firstPosition - 1;
  const high = extent.turnIndex === before.turnIndex ? before.itemPosition : extent.lastPosition + 1;
  const span = extent.lastPosition - extent.firstPosition + 1;
  return extent.items * Math.min(1, Math.max(0, high - low - 1) / Math.max(1, span));
}

export function listTranscriptUnreadStretches(
  ranges: readonly TranscriptDeliveredRange[], extents: readonly WorkbenchTranscriptTurnExtent[], reachedStart: boolean,
): TranscriptUnreadStretch[] {
  return ranges.flatMap((range, index) => {
    const after = ranges[index - 1]?.last ?? null;
    if (!after && reachedStart) return [];
    return [{ after, before: range.first, items: Math.round(extents.reduce((sum, extent) => sum + itemsInside(extent, after, range.first), 0)) }];
  });
}

/** `place` runs from 0 at the stretch's older end to 1 at its newer end. */
export function placeInTranscriptStretch(
  stretch: TranscriptUnreadStretch, extents: readonly WorkbenchTranscriptTurnExtent[], place: number,
): WorkbenchTranscriptItemPlace {
  const inside = extents.map(extent => ({ extent, items: itemsInside(extent, stretch.after, stretch.before) })).filter(({ items }) => items > 0);
  let remaining = Math.min(1, Math.max(0, place)) * inside.reduce((sum, { items }) => sum + items, 0);
  for (const { extent, items } of inside) {
    if (remaining > items) {
      remaining -= items;
      continue;
    }
    const low = stretch.after && extent.turnIndex === stretch.after.turnIndex ? stretch.after.itemPosition + 1 : extent.firstPosition;
    const high = extent.turnIndex === stretch.before.turnIndex ? stretch.before.itemPosition : extent.lastPosition + 1;
    return { turnIndex: extent.turnIndex, itemPosition: Math.round(low + (high - low) * (remaining / items)) };
  }
  return { turnIndex: stretch.before.turnIndex, itemPosition: stretch.before.itemPosition };
}
