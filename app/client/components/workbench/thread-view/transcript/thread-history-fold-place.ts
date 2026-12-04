/*
 * Exports:
 * - THREAD_HISTORY_FOLD_ATTRIBUTE: marks the blank stretch holding room for unloaded transcript rows.
 * - isThreadHistoryFold: whether an element is such a stretch.
 * - readThreadHistoryFoldPlace: which history a reader inside a fold is beside: 0 the stretch loaded above it, 1 the
 *   one below it, or their own place between the two when both are far.
 */
export const THREAD_HISTORY_FOLD_ATTRIBUTE = "data-thread-history-fold";

export function isThreadHistoryFold(element: HTMLElement) {
  return element.dataset.threadHistoryFold !== undefined;
}

/** Within this many viewport heights of an edge, the history loaded beside it carries on. */
const EDGE_REACH_VIEWPORTS = 2;

interface VerticalBounds {
  readonly top: number;
  readonly bottom: number;
}

/**
 * Close to an edge the loaded stretch beside it continues, so resting near history never starts an island a sliver
 * away from it; deep inside, the reader's own place picks the history.
 */
export function readThreadHistoryFoldPlace(fold: VerticalBounds, viewport: VerticalBounds) {
  const reach = (viewport.bottom - viewport.top) * EDGE_REACH_VIEWPORTS;
  const above = viewport.top - fold.top;
  const below = fold.bottom - viewport.bottom;
  if (above <= reach && above <= below) return 0;
  if (below <= reach) return 1;
  return ((viewport.top + viewport.bottom) / 2 - fold.top) / (fold.bottom - fold.top);
}
