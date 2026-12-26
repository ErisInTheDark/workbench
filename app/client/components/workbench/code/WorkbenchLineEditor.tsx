/*
 * Exports:
 * - WorkbenchLineEditorPicking: the picked lines of the editor's diff and how to change them.
 * - default WorkbenchLineEditor: the one line editor for code, svg source, markdown source and every read-only diff
 *   (proposals, the git view, transcript diffs): editable text that shows its changes against a base as gutter markers
 *   or as the diff itself (removed lines between the editable ones, or the base beside it), or a diff model drawn hunk by
 *   hunk, all with the same numbers, chunk strip and line picking.
 */
"use client";

import {
  memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentProps, type CSSProperties, type Ref,
} from "react";
import type { WorkingTreeDiffModel } from "workbench-shared/workbench/git/working-tree-selection";
import LineEditorController, {
  LINE_EDITOR_FRAME_ATTRIBUTE, lineEditorPieces, lineEditorWordRanges, type LineEditorControllerHandle, type LineEditorHighlight, type LineEditorOptions,
  type LineEditorSnapshot,
} from "../../../workbench/code/LineEditorController";
import { lineEditorDiffRows, lineScopeRows, type LineEditorLayout, type LineEditorRow } from "../../../workbench/code/line-editor-rows";
import useDiffPicking, { DIFF_NUMBER_CELL, DIFF_EMPTY_SIDE, DIFF_ROW_TINT, DiffChunkControl, DiffNumberCell, diffPickedOf } from "../diff/diff-gutter";

export interface WorkbenchLineEditorPicking {
  selected: ReadonlySet<string>;
  /** False keeps the pick column in place while nothing can be picked (a busy or whole-file-only review). */
  enabled?: boolean;
  /**
   * `changes` (the default) picks the diff's changes by their row ids, for staging. `lines` picks any line, in any
   * layout, by its 1-based number as the id, each run of unchanged lines a chunk of its own; removed lines pick nothing.
   */
  scope?: "changes" | "lines";
  setLines: (ids: readonly string[], included: boolean) => void;
}

type Highlight = (text: string) => readonly LineEditorHighlight[];

/** A changed line marks in the text's own colour, so only additions and removals carry colour. */
const MODIFIED_COLOUR = "var(--text)";
/**
 * Where lines were removed with nothing added, on the boundary between the lines around them: a wedge pointing at the
 * code, as wide as a change bar and half again as tall, its point where the change bars end (the cell's pr-2).
 */
const DELETION_WEDGE = "size-0 border-y-[0.1875rem] border-l-[0.25rem] border-y-transparent border-l-danger";
const EMPTY_SNAPSHOT: LineEditorSnapshot = { text: "", rows: [] };
const LINE_CLASS = "px-3 py-0.5";
/** Rows a read-only diff mounts at first, so opening a long file paints at once. */
const FIRST_ROWS = 300;
/** Rows added each time the end of the mounted diff nears the viewport. */
const MORE_ROWS = 1_000;

type Segment = { chunk: string | null; hunk: number; start: number; span: number; ids: string[]; line: number | null };

/** Runs of rows sharing one chunk (or none) within one hunk, each drawn as one strip control spanning them. */
function segmentsOf(rows: readonly LineEditorRow[]) {
  const segments: Segment[] = [];
  rows.forEach((row, index) => {
    const last = segments.at(-1);
    if (last && last.chunk === row.chunk && last.hunk === row.hunk) { last.span++; last.ids.push(...row.ids); }
    else segments.push({ chunk: row.chunk, hunk: row.hunk, start: index, span: 1, ids: [...row.ids], line: row.oldNumber ?? (row.line === null ? null : row.line + 1) });
  });
  return segments;
}

function Pieces({ text, ranges }: { text: string; ranges: readonly LineEditorHighlight[] }) {
  return text ? lineEditorPieces(text, ranges).map((piece, index) => piece.className
    ? <span key={index} className={piece.className}>{piece.text}</span> : piece.text) : <br />;
}

/** A markers-layout row's number and change bar; with `pick`, the number cell picks the line like a diff's. */
function MarkerCell({ row, style, pick }: {
  row: LineEditorRow;
  style: CSSProperties;
  pick?: Omit<ComponentProps<typeof DiffNumberCell>, "children" | "style" | "type">;
}) {
  const change = row.marker ?? null;
  const mark = change === "added" ? "var(--success)" : MODIFIED_COLOUR;
  // The wedges' points sit where the change bar ends: the cell's right padding.
  const edge = pick ? "right-1.5" : "right-2";
  const content = <>
    {row.removedAbove ? <span aria-hidden="true" className={`absolute top-0 -translate-y-1/2 ${edge} ${DELETION_WEDGE}`} /> : null}
    {row.removedBelow ? <span aria-hidden="true" className={`absolute bottom-0 translate-y-1/2 ${edge} ${DELETION_WEDGE}`} /> : null}
    <span className={DIFF_NUMBER_CELL}>{row.line === null ? null : row.line + 1}</span>
    {/* Square-ended and the row's full height, a wrapped line included. */}
    <span className="-my-0.5 w-1 self-stretch" style={change ? { background: mark } : undefined} />
  </>;
  if (pick) return <DiffNumberCell {...pick} style={style} type={change === "added" ? "addition" : "context"}>{content}</DiffNumberCell>;
  return <div style={style} className="relative flex items-start justify-end gap-2 py-0.5 pl-3 pr-2">{content}</div>;
}

/** How far left of the editor its pane reaches: through the dock's padding, or as far as an insetting owner says. */
const BLEED_LEFT = "var(--line-editor-bleed-left, var(--dock-pad-x, 0px))";

/** Split's base column: the base's line on each row, its removed words marked; rows it has none for fill like gitman's. */
const OldCell = memo(function OldCell({ row, slot, highlight }: { row: LineEditorRow; slot: number; highlight: Highlight | null }) {
  const old = row.old;
  if (!old) return <div aria-hidden="true" style={{ gridRow: slot }} className={`${LINE_CLASS} ${DIFF_EMPTY_SIDE}`} />;
  const ranges = [...highlight?.(old.text) ?? [], ...old.removed ? lineEditorWordRanges(old.text, row.oldPair, "removed") : []];
  return <div style={{ gridRow: slot }} className={LINE_CLASS}><Pieces text={old.text} ranges={ranges} /></div>;
});

/** A read-only diff's text: what the editable column's controller draws for a row, from the diff's own lines. */
const DiffTextCell = memo(function DiffTextCell({ row, slot, highlight }: { row: LineEditorRow; slot: number; highlight: Highlight | null }) {
  if (row.kind === "filler") return <div aria-hidden="true" style={{ gridRow: slot }} className={`${LINE_CLASS} ${DIFF_EMPTY_SIDE}`} />;
  const value = (row.kind === "removed" ? row.removed : row.text) ?? "";
  const words = row.kind === "added" ? lineEditorWordRanges(value, row.pair, "added")
    : row.kind === "removed" ? lineEditorWordRanges(value, row.pair, "removed") : [];
  return <div style={{ gridRow: slot }} className={`min-w-0 ${LINE_CLASS}`}>
    <Pieces text={value} ranges={[...highlight?.(value) ?? [], ...words]} />
    {row.noNewline ? <span role="img" aria-label="No final newline" className="ml-3 select-none text-fg/muted">⏎̸</span> : null}
  </div>;
});

/**
 * The editor's grid: gutter, chunk strip, split's base column and tints for its rows. The text column is the
 * controller's editable root (`textRef`), or drawn here from the rows, each hunk opening with its header.
 */
function LineGrid({ ariaLabel, diffed, headers, highlight, identity, oldLabel, picking, placeholder, rows: given, split, textRef, typography, wrap }: {
  ariaLabel: string;
  diffed: boolean;
  headers?: readonly string[];
  highlight: Highlight | null;
  identity: string;
  oldLabel: string;
  picking: WorkbenchLineEditorPicking | undefined;
  placeholder?: string | undefined;
  rows: readonly LineEditorRow[];
  split: boolean;
  textRef?: Ref<HTMLDivElement>;
  typography: string;
  wrap: boolean;
}) {
  const lines = picking?.scope === "lines";
  const rows = useMemo(() => lines ? lineScopeRows(given) : given, [given, lines]);
  const digits = useMemo(() => String(rows.reduce((most, row) => Math.max(most, row.oldNumber ?? 0, row.old?.number ?? 0,
    row.line === null ? 0 : row.line + 1), 1)).length, [rows]);
  const groups = useMemo(() => {
    const out: string[][] = [];
    for (const row of rows) if (row.group >= 0) out[row.group] = [...row.ids];
    return out;
  }, [rows]);
  const marks = Boolean(picking && (diffed || lines));
  const canPick = marks && picking?.enabled !== false;
  const { selected, picker } = useDiffPicking({
    groups, identity, selected: picking?.selected, enabled: canPick, setLines: picking?.setLines,
  });
  const [hoveredChunk, setHoveredChunk] = useState<string | null>(null);
  const hover = useCallback((chunk: string | null) => setHoveredChunk(chunk), []);
  const segments = useMemo(() => diffed || marks ? segmentsOf(rows) : [], [diffed, marks, rows]);
  /** Each row's grid row, after the header rows of the hunks before it. */
  const slots = useMemo(() => {
    const rowSlots: number[] = [];
    const heads: { slot: number; hunk: number }[] = [];
    let at = 0;
    let hunk: number | null = null;
    for (const row of rows) {
      if (headers && row.hunk !== hunk) { hunk = row.hunk; heads.push({ slot: ++at, hunk }); }
      rowSlots.push(++at);
    }
    return { rows: rowSlots, heads, count: at };
  }, [headers, rows]);

  // No panel: a changed line's tint runs across its whole row, fading out past where its text can reach.
  const tintLayer = (index: number, change: "addition" | "deletion", side: "left" | "right", column: string) => (
    // Solid from the middle of the editor out, fading toward its outer edge: right for the editable side (and unified),
    // left for split's base side. A tint starting at the first column reaches the pane's left edge: through the dock's
    // padding, or as far as an owner that insets the editor says with --line-editor-bleed-left. Split's editable side
    // starts mid-editor, so it bleeds rightward only and never over the base side.
    <div key={`tint:${side}:${index}`} aria-hidden="true" className={`
      pointer-events-none
      ${side === "right" ? "-mr-6" : ""}
      ${column.startsWith("1 ") ? "-ml-(--line-editor-bleed-left,var(--dock-pad-x,0px))" : ""}
    `}
      style={{ gridRow: slots.rows[index], gridColumn: column,
        background: `linear-gradient(to ${side === "left" ? "left" : "right"}, ${DIFF_ROW_TINT[change]} calc(100% - 3rem), transparent)` }} />
  );
  const tints = !diffed ? null : rows.flatMap((row, index) => split ? [
    ...row.old?.removed ? [tintLayer(index, "deletion", "left", "1 / 3")] : [],
    ...row.kind === "added" ? [tintLayer(index, "addition", "right", "4 / -1")] : [],
  ] : row.kind === "added" || row.kind === "removed"
    ? [tintLayer(index, row.kind === "added" ? "addition" : "deletion", "right", "1 / -1")] : []);
  // Like gitman, each hunk opens with a quiet band, reaching the pane's edges and fading out like the rows' tints.
  const hunkHeaders = headers ? slots.heads.map(({ slot, hunk }, index) => <div key={`hunk:${hunk}`}
    className={`
      -mr-6 flex h-8 items-center whitespace-nowrap text-fg/muted
      bg-[linear-gradient(to_right,color-mix(in_srgb,var(--text)_5%,transparent)_calc(100%-3rem),transparent)]
      ${index ? "mt-3" : ""}
    `}
    style={{ gridRow: slot, gridColumn: "1 / -1", marginLeft: `calc(-1 * ${BLEED_LEFT})`, paddingLeft: `calc(${BLEED_LEFT} + 0.75rem)` }}>
    {headers[hunk]}
  </div>) : null;
  // Each text column is one element spanning every row, its rows a subgrid so a wrapped line lifts its gutter cells too.
  // Scrolling, its single track grows to its widest line, so every row's tint spans the same width.
  const textColumn = `
    grid grid-rows-subgrid min-w-0 outline-none
    ${wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "scrollbar-hover-reveal overflow-x-auto whitespace-pre [grid-template-columns:minmax(100%,max-content)]"}
  `;
  const span = `1 / span ${Math.max(1, slots.count)}`;
  const columns = !diffed ? marks ? "grid-cols-[1.5rem_auto_minmax(0,1fr)]" : "grid-cols-[auto_minmax(0,1fr)]"
    : split ? marks ? "grid-cols-[minmax(0,1fr)_auto_1.5rem_auto_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)_auto_0_auto_minmax(0,1fr)]"
    : marks ? "grid-cols-[1.5rem_auto_minmax(0,1fr)]" : "grid-cols-[0_auto_minmax(0,1fr)]";
  const textColumnIndex = !diffed ? marks ? 3 : 2 : split ? 5 : 3;
  const rowStyle = (index: number, column: number): CSSProperties => ({ gridRow: slots.rows[index], gridColumn: column });
  const segmentRows = (segment: Segment) => `${slots.rows[segment.start]} / span ${segment.span}`;
  const pickedOf = (row: LineEditorRow) => diffPickedOf(row.ids, selected);
  const hovered = (row: LineEditorRow) => canPick && row.ids.length > 0 && hoveredChunk !== null && row.chunk === hoveredChunk;
  const pickLabel = (number: number | null | undefined, change: string) =>
    lines ? `Include line ${number ?? ""}` : `Include change at line ${number ?? change}`;
  const chunkControls = (column: number, bleed: boolean) => segments.map(segment => <DiffChunkControl key={segment.start}
    chunk={segment.chunk} line={segment.line} ids={segment.ids}
    pickable={canPick && segment.ids.length > 0} picked={diffPickedOf(segment.ids, selected)} onHover={hover} picker={picker}
    style={{ gridColumn: column, gridRow: segmentRows(segment), ...bleed ? { marginLeft: `calc(-1 * ${BLEED_LEFT})`, paddingLeft: BLEED_LEFT } : {} }} />);

  return (
    <div {...{ [LINE_EDITOR_FRAME_ATTRIBUTE]: "" }} className={`
      grid ${columns} py-2 ${typography}
    `} style={{ "--diff-digits": `${digits}ch` } as CSSProperties}>
      {hunkHeaders}
      {tints}
      {!diffed && marks ? chunkControls(1, true) : null}
      {!diffed ? rows.map((row, index) => <MarkerCell key={row.key} row={row} style={rowStyle(index, marks ? 2 : 1)}
        pick={marks ? {
          pickable: canPick && row.ids.length > 0, picked: pickedOf(row), hovered: hovered(row), picker, group: row.group,
          ids: row.ids, identity, wrap, mark: true, tint: false, bare: true, label: pickLabel(row.line === null ? null : row.line + 1, ""),
        } : undefined} />) : null}
      {diffed && !split ? <>
        {chunkControls(1, true)}
        {rows.map((row, index) => <DiffNumberCell key={row.key} style={rowStyle(index, 2)}
          type={row.kind === "added" ? "addition" : row.kind === "removed" ? "deletion" : "context"}
          pickable={canPick && row.ids.length > 0} picked={pickedOf(row)} hovered={hovered(row)} picker={picker} group={row.group}
          ids={row.ids} identity={identity} wrap={wrap} mark={marks} tint={false} bare
          label={pickLabel(lines ? row.line === null ? null : row.line + 1 : row.oldNumber, row.line === null ? "" : String(row.line + 1))}>
          <span className={DIFF_NUMBER_CELL}>{row.oldNumber}</span>
          <span className={DIFF_NUMBER_CELL}>{row.line === null ? null : row.line + 1}</span>
        </DiffNumberCell>)}
      </> : null}
      {split ? <>
        <div aria-label={oldLabel} className={textColumn} style={{ gridColumn: 1, gridRow: span }}>
          {rows.map((row, index) => <OldCell key={row.key} row={row} highlight={highlight} slot={slots.rows[index]!} />)}
        </div>
        {rows.map((row, index) => <DiffNumberCell key={`old:${row.key}`} style={rowStyle(index, 2)} mirrored
          type={row.old?.removed ? "deletion" : row.old ? "context" : "empty"}
          pickable={canPick && !lines && Boolean(row.old?.removed) && row.ids.length > 0} picked={pickedOf(row)}
          hovered={!lines && hovered(row) && Boolean(row.old?.removed)}
          picker={picker} group={row.group} ids={row.ids} identity={identity} wrap={wrap} mark={marks} tint bare
          label={`Include change at line ${row.old?.number ?? ""}`}>
          <span className={DIFF_NUMBER_CELL}>{row.old?.number}</span>
        </DiffNumberCell>)}
        {chunkControls(3, false)}
        {rows.map((row, index) => <DiffNumberCell key={`new:${row.key}`} style={rowStyle(index, 4)}
          type={row.kind === "added" ? "addition" : row.kind === "filler" ? "empty" : "context"}
          pickable={canPick && (lines || row.kind === "added") && row.ids.length > 0} picked={pickedOf(row)}
          hovered={hovered(row) && (lines || row.kind === "added")}
          picker={picker} group={row.group} ids={row.ids} identity={identity} wrap={wrap} mark={marks} tint bare
          label={pickLabel(row.line === null ? null : row.line + 1, "")}>
          <span className={DIFF_NUMBER_CELL}>{row.line === null ? null : row.line + 1}</span>
        </DiffNumberCell>)}
      </> : null}
      {textRef
        ? <div ref={textRef} aria-label={ariaLabel} className={textColumn} style={{ gridColumn: textColumnIndex, gridRow: span }} />
        : <div aria-label={ariaLabel} className={textColumn} style={{ gridColumn: textColumnIndex, gridRow: span }}>
          {rows.map((row, index) => <DiffTextCell key={row.key} row={row} highlight={highlight} slot={slots.rows[index]!} />)}
        </div>}
      {placeholder ? <div aria-hidden="true" className={`pointer-events-none truncate text-fg/muted ${LINE_CLASS}`}
        style={{ gridColumn: textColumnIndex, gridRow: 1 }}>{placeholder}</div> : null}
    </div>
  );
}

type Common = {
  ariaLabel: string;
  /** Keep it stable (memoized): every new function redraws every line. */
  highlight?: Highlight | null;
  /** Keeps a picking gesture from crossing into another diff's rows. */
  identity: string;
  layout: LineEditorLayout;
  path: string;
  picking?: WorkbenchLineEditorPicking;
  /** Type for the whole editor, gutter included; rows keep one line height per text line. */
  typography?: string;
  whitespace: boolean;
  wrap: boolean;
};

/** The editor owns its text: it starts from `value` and reports edits. */
type Owned = {
  base: string | null;
  diff?: undefined;
  external?: undefined;
  onChange: (text: string) => void;
  onKeyDown?: LineEditorOptions["onKeyDown"];
  onRedo: () => void;
  onSelectionChange?: LineEditorOptions["onSelectionChange"];
  onUndo: () => void;
  /** Shown on the first line while the text is empty. */
  placeholder?: string;
  readOnly?: boolean;
  ref?: Ref<LineEditorControllerHandle | null>;
  transformInput?: LineEditorOptions["transformInput"];
  value: string;
};
/**
 * Another owner (the markdown editor's source mode) runs the controller on this editor's text column, mounted through
 * `rootRef`, and owns its text, input and read-only state; this draws its gutter and passes it the display settings.
 */
type External = {
  base: string | null;
  diff?: undefined;
  external: { controller: LineEditorControllerHandle | null; rootRef: Ref<HTMLDivElement> };
  placeholder?: string;
  value?: undefined;
};
/** A diff with no text to edit (a proposal, a commit, a transcript edit), drawn hunk by hunk. */
type Diff = {
  diff: WorkingTreeDiffModel;
  external?: undefined;
  /** Offered when every change is whitespace and whitespace is hidden. */
  onShowWhitespace?: () => void;
  value?: undefined;
};

// The line height is relative, so an owner zooming the editor's font size scales it along.
const DEFAULT_TYPOGRAPHY = "font-mono text-[0.8rem] leading-[1.5625]";

export default function WorkbenchLineEditor(props: Common & (Owned | External | Diff)) {
  return props.diff ? <DiffLineEditor {...props} /> : <EditableLineEditor {...props} />;
}

function EditableLineEditor(props: Common & (Owned | External)) {
  const { ariaLabel, base, highlight = null, identity, layout, path, picking, placeholder, whitespace, wrap } = props;
  const root = useRef<HTMLDivElement>(null);
  const [owned, setOwned] = useState<LineEditorControllerHandle | null>(null);
  const controller = props.external ? props.external.controller : owned;
  const latest = useRef(props);
  latest.current = props;
  useImperativeHandle<LineEditorControllerHandle | null, LineEditorControllerHandle | null>(
    props.external ? undefined : props.ref, () => owned, [owned]);
  const externalRoot = props.external?.rootRef;
  const rootRef = useCallback((element: HTMLDivElement | null) => {
    root.current = element;
    if (typeof externalRoot === "function") externalRoot(element);
    else if (externalRoot) externalRoot.current = element;
  }, [externalRoot]);
  const isExternal = Boolean(props.external);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || isExternal) return;
    const own = () => latest.current.external ? null : latest.current;
    const created = LineEditorController({
      root: element,
      onChange: text => own()?.onChange(text),
      onKeyDown: event => own()?.onKeyDown?.(event),
      onRedo: () => own()?.onRedo(),
      onSelectionChange: range => own()?.onSelectionChange?.(range),
      onUndo: () => own()?.onUndo(),
      transformInput: (current, input) => own()?.transformInput?.(current, input) ?? null,
    });
    setOwned(created);
    return () => { created.destroy(); setOwned(null); };
  }, [isExternal]);

  const value = props.value;
  const readOnly = props.external ? undefined : props.readOnly ?? false;
  useLayoutEffect(() => {
    controller?.update({
      path, base, layout, whitespace, highlight, lineClassName: LINE_CLASS, fillerClassName: DIFF_EMPTY_SIDE,
      ...readOnly === undefined ? {} : { readOnly }, ...value === undefined ? {} : { text: value },
    });
  }, [base, controller, highlight, layout, path, readOnly, value, whitespace]);

  const subscribe = useCallback((listener: () => void) => controller?.subscribe(listener) ?? (() => {}), [controller]);
  const snapshot = useSyncExternalStore(subscribe, () => controller?.getSnapshot() ?? EMPTY_SNAPSHOT, () => EMPTY_SNAPSHOT);
  const diffed = layout !== "markers" && base !== null && base !== snapshot.text;
  return <LineGrid ariaLabel={ariaLabel} diffed={diffed} highlight={highlight} identity={identity} oldLabel={`${path} as last sealed`}
    picking={picking} placeholder={placeholder && !snapshot.text ? placeholder : undefined} rows={snapshot.rows}
    split={diffed && layout === "split"} textRef={rootRef} typography={props.typography ?? DEFAULT_TYPOGRAPHY} wrap={wrap} />;
}

function DiffLineEditor({ ariaLabel, diff: model, highlight = null, identity, layout, onShowWhitespace, path, picking, typography, whitespace, wrap }: Common & Diff) {
  const split = layout === "split";
  const all = useMemo(() => lineEditorDiffRows(model, split ? "split" : "unified", whitespace), [model, split, whitespace]);
  const [budget, setBudget] = useState(FIRST_ROWS);
  const rows = useMemo(() => all.length > budget ? all.slice(0, budget) : all, [all, budget]);
  const pending = budget < all.length;
  const more = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = more.current;
    if (!element || !pending) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setBudget(current => current + MORE_ROWS);
    }, { rootMargin: "1200px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [pending, rows]);
  const headers = useMemo(() => model.hunks.map(hunk => hunk.header), [model]);
  // Partial picks are only valid against a whole diff.
  const allowed = useMemo(() => picking && { ...picking, enabled: picking.enabled !== false && model.complete }, [model.complete, picking]);

  if (!all.some(row => row.kind !== "kept")) return <p className="flex items-center gap-2 px-3 py-4 text-sm text-fg/muted">{model.rows.length
    ? <>Whitespace only{onShowWhitespace ? <button type="button" className="rounded-lg px-2 py-0.5 text-text hover:bg-accent-soft" onClick={onShowWhitespace}>Show</button> : null}</>
    : "No text changes"}</p>;
  return <div className="min-w-0">
    <LineGrid ariaLabel={ariaLabel} diffed headers={headers} highlight={highlight} identity={identity} oldLabel={`${path} before`}
      picking={allowed} rows={rows} split={split} typography={typography ?? DEFAULT_TYPOGRAPHY} wrap={wrap} />
    {pending ? <div ref={more} aria-hidden="true" className="h-24" /> : null}
  </div>;
}
