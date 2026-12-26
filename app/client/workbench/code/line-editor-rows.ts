/*
 * Exports:
 * - LineEditorLayout: how the line editor shows a file's changes against its base: gutter markers only, or the diff
 *   drawn in the editor itself, unified or split.
 * - LineEditorRow: one row of the editor: an editable line, a removed line, or a split filler, with its gutter facts.
 * - lineEditorDiffRows: the rows of a diff model in a diffed layout, hunk by hunk; a read-only diff draws these directly.
 * - lineEditorRows: the rows for some text against its base, in a layout; picking ids match the whole-file diff's.
 * - lineScopeRows: rows picked as lines instead of changes: every line pickable by its number, unchanged runs as chunks.
 */

import { describeWorkingTreeDiff, type WorkingTreeDiffModel, type WorkingTreeDiffRow } from "workbench-shared/workbench/git/working-tree-selection";
import { lineChanges, wholeFilePatch, type LineChange } from "../file/line-diff";

export type LineEditorLayout = "markers" | "unified" | "split";

export interface LineEditorRow {
  key: string;
  /** The editable line this row shows, by index into the text's lines; null for a removed line or a split filler. */
  line: number | null;
  /** What the text column draws here. */
  kind: "kept" | "added" | "removed" | "filler";
  /** The line's text as its diff has it, for rows drawn without the editable text (read-only diffs). */
  text?: string;
  /** A removed line's text (unified). */
  removed?: string;
  /** Split: the base's line beside this row, or null where the base had none. */
  old?: { text: string; number: number; removed: boolean } | null;
  /** The other half of a changed line, for marking the words that differ. */
  pair?: string;
  oldPair?: string;
  oldNumber: number | null;
  /** The new side's line number where the row has no editable line index (read-only diffs number from the diff). */
  newNumber?: number | null;
  /** Which of its diff's hunks the row belongs to. */
  hunk: number;
  /** The line ends its file without a final line break. */
  noNewline?: boolean;
  /** Ids of the diff's rows this row picks, empty when it holds no change. */
  ids: readonly string[];
  chunk: string | null;
  /** Index of this row's ids among every pickable row, for range-picking gestures. */
  group: number;
  /** Markers layout: how the line differs, and whether base lines were removed just above or below it. */
  marker?: LineChange;
  removedAbove?: boolean;
  removedBelow?: boolean;
}

function markerRows(base: string, text: string, lineCount: number): LineEditorRow[] {
  const { changes, removedBefore } = lineChanges(base, text);
  return Array.from({ length: lineCount }, (_, line) => ({
    key: `line:${line}`, line, kind: "kept", hunk: 0, oldNumber: null, ids: [], chunk: null, group: -1,
    marker: changes[line] ?? null, removedAbove: removedBefore.has(line),
    removedBelow: line === lineCount - 1 && removedBefore.has(lineCount),
  }));
}

/** Hidden whitespace treats whitespace-only changes as unchanged lines. Rows the diff cannot pick carry no ids. */
export function lineEditorDiffRows(model: WorkingTreeDiffModel, layout: "unified" | "split", whitespace: boolean) {
  const byId = new Map(model.rows.map(row => [row.id, row]));
  const rows: LineEditorRow[] = [];
  let groups = 0;
  const hidden = (row: WorkingTreeDiffRow) => !whitespace && row.whitespaceOnly;
  const picks = (from: readonly WorkingTreeDiffRow[]) => {
    const ids = from.filter(row => row.selectable).map(row => row.id);
    return { ids, group: ids.length ? groups++ : -1 };
  };
  const lineOf = (row: WorkingTreeDiffRow) => row.newLineNumber === null ? null : row.newLineNumber - 1;
  const facts = (row: WorkingTreeDiffRow) => ({ key: row.id, hunk: row.hunk, ...row.noNewline ? { noNewline: true } : {} });
  for (const row of model.rows) {
    const pair = row.pairId ? byId.get(row.pairId) : undefined;
    const line = lineOf(row);
    if (layout === "unified") {
      if (row.type === "deletion") {
        if (hidden(row)) continue;
        rows.push({ ...facts(row), line: null, kind: "removed", removed: row.text, pair: pair?.text, oldNumber: row.oldLineNumber,
          chunk: row.chunk, ...picks([row]) });
      } else if (row.type === "addition" && !hidden(row)) {
        rows.push({ ...facts(row), line, kind: "added", text: row.text, pair: pair?.text, oldNumber: null, newNumber: row.newLineNumber,
          chunk: row.chunk, ...picks([row]) });
      } else {
        rows.push({ ...facts(row), line, kind: "kept", text: row.text, oldNumber: row.oldLineNumber, newNumber: row.newLineNumber,
          chunk: null, ids: [], group: -1 });
      }
      continue;
    }
    // Split pairs each removed line with the line that replaced it; the replacement is drawn on its deletion's row.
    if (row.type === "addition" && row.pairId) continue;
    if (row.type === "deletion") {
      const paired = pair && !hidden(row);
      if (hidden(row) && pair) {
        rows.push({ ...facts(pair), key: row.id, line: lineOf(pair), kind: "kept", text: pair.text,
          old: { text: row.text, number: row.oldLineNumber ?? 0, removed: false },
          oldNumber: row.oldLineNumber, newNumber: pair.newLineNumber, chunk: null, ids: [], group: -1 });
        continue;
      }
      if (hidden(row)) continue;
      rows.push({
        ...facts(paired ? pair : row), key: row.id, line: paired ? lineOf(pair) : null, kind: paired ? "added" : "filler",
        ...paired ? { text: pair.text } : {},
        old: { text: row.text, number: row.oldLineNumber ?? 0, removed: true }, oldPair: pair?.text, pair: row.text,
        oldNumber: row.oldLineNumber, newNumber: paired ? pair.newLineNumber : null, chunk: row.chunk, ...picks(paired ? [row, pair] : [row]),
      });
    } else if (row.type === "addition") {
      const kept = hidden(row);
      rows.push({ ...facts(row), line, kind: kept ? "kept" : "added", text: row.text, old: null, oldNumber: null, newNumber: row.newLineNumber,
        chunk: kept ? null : row.chunk, ...kept ? { ids: [], group: -1 } : picks([row]) });
    } else {
      rows.push({ ...facts(row), line, kind: "kept", text: row.text, old: { text: row.text, number: row.oldLineNumber ?? 0, removed: false },
        oldNumber: row.oldLineNumber, newNumber: row.newLineNumber, chunk: null, ids: [], group: -1 });
    }
  }
  return rows;
}

/**
 * Rows picked as lines (references for the composer) rather than as changes: a row picks its line by its 1-based number,
 * and removed lines and fillers, which no longer exist in the file, pick nothing. A change chunk stays one chunk; every
 * other run of rows (unchanged lines, or one kind of marked line) becomes a chunk of its own.
 */
export function lineScopeRows(rows: readonly LineEditorRow[]): LineEditorRow[] {
  let groups = 0;
  let run = 0;
  let previous: string | null = null;
  let hunk: number | null = null;
  return rows.map(row => {
    const kind = row.chunk ?? `line:${row.marker ?? "kept"}`;
    if (kind !== previous || row.hunk !== hunk) {
      run++;
      previous = kind;
      hunk = row.hunk;
    }
    const ids = row.line === null || row.kind === "removed" || row.kind === "filler" ? [] : [String(row.line + 1)];
    return { ...row, chunk: row.chunk ?? `${kind}:${run}`, ids, group: ids.length ? groups++ : -1 };
  });
}

/** `base` null means the file has no base (it is new, or nothing is sealed or committed): every line is plain. */
export function lineEditorRows(path: string, base: string | null, text: string, layout: LineEditorLayout, whitespace: boolean) {
  // A final line break opens an empty last line the caret can sit on, as in any code editor.
  const lineCount = text.split("\n").length;
  if (base === null || base === text) {
    return Array.from({ length: lineCount }, (_, line): LineEditorRow => ({
      key: `line:${line}`, line, kind: "kept", hunk: 0, oldNumber: null, ids: [], chunk: null, group: -1, marker: null,
    }));
  }
  if (layout === "markers") return markerRows(base, text, lineCount);
  const model = describeWorkingTreeDiff(wholeFilePatch(path, base, text));
  const rows = lineEditorDiffRows(model, layout, whitespace);
  // The diff ends at the last line break; the empty line after it is still a line to edit.
  const hunk = rows.at(-1)?.hunk ?? 0;
  for (let line = model.rows.reduce((last, row) => Math.max(last, row.newLineNumber ?? 0), 0); line < lineCount; line++) {
    rows.push({ key: `line:${line}`, line, kind: "kept", hunk, old: layout === "split" ? null : undefined, oldNumber: null,
      chunk: null, ids: [], group: -1 });
  }
  return rows;
}
