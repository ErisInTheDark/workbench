/*
 * Exports:
 * - isTranscriptRunItemType: whether a stored item type folds into a run of agent work rather than standing as its own row.
 * - RUN_ITEMS_PER_ROW: how many items of a run of agent work one unit of row credit covers.
 * - countTranscriptRows: how many rows of credit an ordered item list spends.
 * - selectNewestTranscriptRows: the index where the newest `rowCredit` rows of an ordered item list begin.
 */

/**
 * Agent work the browser folds into run cards. The browser's own grouping is finer (some commands end a run), so this
 * only ever merges more than it does: a window counted here shows at least as many rows as it was asked for.
 */
const RUN_ITEM_TYPES: ReadonlySet<string> = new Set(["reasoning", "operation", "fileChange", "webSearch", "functionCallOutput"]);

/** One run card can hold thousands of steps; spending credit per slice keeps every window bounded per call. */
export const RUN_ITEMS_PER_ROW = 16;

export function isTranscriptRunItemType(type: string) {
  return RUN_ITEM_TYPES.has(type);
}

/**
 * `types` are stored item types, oldest first. A standalone item is one row; a back-to-back stretch of run items is one
 * row per `RUN_ITEMS_PER_ROW` items, sliced from its newest end. Visits each row's oldest index, newest row first.
 */
function* rowStarts(types: readonly string[]) {
  let runIndex = 0;
  for (let index = types.length - 1; index >= 0; index -= 1) {
    const continuesRun = isTranscriptRunItemType(types[index]!) && index < types.length - 1
      && isTranscriptRunItemType(types[index + 1]!);
    runIndex = continuesRun ? runIndex + 1 : 0;
    const startsRow = index === 0 || !isTranscriptRunItemType(types[index]!) || !isTranscriptRunItemType(types[index - 1]!)
      || (runIndex + 1) % RUN_ITEMS_PER_ROW === 0;
    if (startsRow) yield index;
  }
}

/** Rows of credit in `types` (stored item types, oldest first). */
export function countTranscriptRows(types: readonly string[]) {
  return [...rowStarts(types)].length;
}

/** The first index inside the newest `rowCredit` rows; a window starts inside a long stretch at a slice boundary. */
export function selectNewestTranscriptRows(types: readonly string[], rowCredit: number) {
  let rows = 0;
  for (const start of rowStarts(types)) {
    rows += 1;
    if (rows === rowCredit) return start;
  }
  return 0;
}
