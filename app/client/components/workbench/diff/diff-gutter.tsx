/*
 * Exports:
 * - DiffPicked: how much of a line or chunk is picked.
 * - DiffPicker: line picking handlers, read through a ref so memoized rows keep one handler for a diff's whole life.
 * - DIFF_ROW_TINT / DIFF_LINE_HOVER / DIFF_PICKED_LINE / DIFF_PICKED_CHUNK / DIFF_NUMBER_CELL / DIFF_TONE:
 *   the gitman-derived looks every diff gutter and row shares.
 * - DIFF_EMPTY_SIDE: the look of a split side with no line on that row.
 * - DiffPickMark: a line's or chunk's check or dash, in a one-line box.
 * - DiffNumberCell: a row's line numbers and pick mark, pickable by click or drag where the row holds a change.
 * - DiffChunkControl: the strip control that picks a whole chunk.
 * - diffPickedOf: how much of some ids a selection holds.
 * - default useDiffPicking: the drag-to-pick gesture over rows marked with `data-diff-group`, previewing the picked set.
 */
"use client";
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import type { WorkingTreeDiffRow } from "workbench-shared/workbench/git/working-tree-selection";
import { beginDiffGesture, finishDiffGesture, moveDiffGesture, type WorkingTreeDiffGesture } from "../../../workbench/git/working-tree-diff-gesture";
import { CheckIcon } from "../workbench-icons";

export type DiffPicked = "none" | "some" | "all";
export type DiffPicker = { begin(event: PointerEvent<HTMLElement>, group: number, picked: DiffPicked): void; toggle(ids: readonly string[], picked: DiffPicked): void };
type Change = "addition" | "deletion";

export const DIFF_ROW_TINT: Record<Change, string> = {
  addition: "color-mix(in srgb, var(--success) 10%, transparent)",
  deletion: "color-mix(in srgb, var(--danger) 10%, transparent)",
};
/** Like gitman, a pickable number cell under the pointer, or in a hovered chunk, fills with its line's own colour. */
export const DIFF_LINE_HOVER = {
  addition: { pointer: "hover:bg-success/70 hover:text-canvas", chunk: "bg-success/70 text-canvas" },
  deletion: { pointer: "hover:bg-danger/70 hover:text-canvas", chunk: "bg-danger/70 text-canvas" },
} as const;
/** Like gitman: picked line numbers fill with a gradient in their line's colour, picked chunk strips with the solid accent. */
export const DIFF_PICKED_LINE: Record<Change | "context", string> = {
  addition: "bg-shift-success text-canvas",
  deletion: "bg-shift-danger text-canvas",
  context: "bg-shift-accent-vivid text-canvas",
};
export const DIFF_PICKED_CHUNK = "bg-accent-vivid text-canvas";
/** A split side with no line there, hatched with faint diagonal lines. */
// One seamless square tile pinned to the viewport, so every cell's lines meet the next cell's whatever its size or
// position; a per-cell repeating gradient restarts in each cell and draws its lines at uneven widths.
export const DIFF_EMPTY_SIDE = "bg-fixed bg-[length:0.5rem_0.5rem] bg-[linear-gradient(135deg,color-mix(in_srgb,var(--text)_9%,transparent)_0_12.5%,transparent_12.5%_50%,color-mix(in_srgb,var(--text)_9%,transparent)_50%_62.5%,transparent_62.5%)]";
/** As wide as the file's longest line number plus one digit's space, so unified's two numbers never touch. */
export const DIFF_NUMBER_CELL = "w-[calc(var(--diff-digits)+1ch)] text-right";
export const DIFF_TONE: Record<Change | "context", string> = {
  addition: "text-[color:color-mix(in_srgb,var(--success)_70%,var(--text)_30%)]",
  deletion: "text-[color:color-mix(in_srgb,var(--danger)_70%,var(--text)_30%)]",
  context: "text-fg/muted",
};

export function diffPickedOf(ids: readonly string[], selected: ReadonlySet<string>): DiffPicked {
  let count = 0;
  for (const id of ids) if (selected.has(id)) count++;
  return count === 0 ? "none" : count === ids.length ? "all" : "some";
}

/** In a one-line box so it sits on the same row as its line's first text line. */
export function DiffPickMark({ picked }: { picked: DiffPicked }) {
  return <span className="inline-flex h-5 w-4 shrink-0 items-center justify-center">
    {picked === "all" ? <CheckIcon size={14} /> : picked === "some" ? <span className="w-2.5 border-t-2 border-current" /> : null}
  </span>;
}

/**
 * A row's number cell: its line numbers and pick mark, a pickable button that range-picks by drag when the row holds a
 * change. `tint` draws its change colour while unpicked even when it cannot be picked (split sides).
 */
export function DiffNumberCell({ type, pickable, picked: rowPicked, hovered, picker, group, ids, identity, mirrored = false, wrap,
  mark, tint, bare = false, label, style, children }: {
  /** Its row draws the change tint across the whole row (bare editors), so the cell keeps none of its own. */
  bare?: boolean;
  /** The row's change, or `empty` for a split side with no line; anything else (context, notes) draws plain. */
  type: WorkingTreeDiffRow["type"] | "empty"; pickable: boolean; picked: DiffPicked; hovered: boolean; picker: { current: DiffPicker };
  group: number; ids: readonly string[]; identity: string; mirrored?: boolean; wrap: boolean;
  /** Draws the pick mark's column. */
  mark: boolean; tint: boolean; label: string; style?: CSSProperties; children: ReactNode;
}) {
  const picked = pickable ? rowPicked : "none";
  const change = type === "addition" || type === "deletion" ? type : null;
  const tone = change ? DIFF_TONE[change] : DIFF_TONE.context;
  const check = mark ? <DiffPickMark picked={picked} /> : null;
  // The old half mirrors, so both halves' checks flank the chunk strip and its picked gradient runs from the strip outward.
  const content = mirrored ? <>{children}{check}</> : <>{check}{children}</>;
  const lineHover = change ? DIFF_LINE_HOVER[change] : null;
  const className = `
    relative flex select-none ${wrap ? "items-start" : "items-center"} justify-end gap-1 px-1.5 py-0.5 tabular-nums transition-colors duration-100
    ${mirrored ? "[--shift-to:to_left]" : ""}
    ${picked !== "none" ? DIFF_PICKED_LINE[change ?? "context"]
      : hovered ? lineHover?.chunk ?? "bg-accent/30 text-text"
      : pickable ? `${tone} ${lineHover?.pointer ?? "hover:bg-accent/25 hover:text-text"}` : tone}
    ${pickable ? "cursor-pointer touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent" : ""}
  `;
  const background = change && !bare ? DIFF_ROW_TINT[change] : "transparent";
  const target = { "data-diff-group": group, "data-diff-identity": identity };
  if (!pickable) return <span className={`${className} ${type === "empty" ? DIFF_EMPTY_SIDE : ""}`}
    style={{ ...style, ...tint && change ? { background } : {} }}>{content}</span>;
  return <button type="button" role="checkbox" {...target}
    aria-checked={picked === "all" ? true : picked === "some" ? "mixed" : false}
    aria-label={label}
    className={`${className} ${picked === "none" && !hovered ? "bg-(--row-tint)" : ""}`}
    // The tint rides a variable so the hover classes above can still replace it.
    style={{ ...style, "--row-tint": background } as CSSProperties}
    onPointerDown={event => picker.current.begin(event, group, picked)}
    onClick={event => { if (event.detail === 0) picker.current.toggle(ids, picked); }}>{content}</button>;
}

export const DiffChunkControl = memo(function DiffChunkControl({ chunk, line, ids, pickable, picked, onHover, picker, style }: {
  chunk: string | null; line: number | null; ids: readonly string[]; pickable: boolean; picked: DiffPicked;
  onHover: (chunk: string | null) => void; picker: { current: DiffPicker }; style: CSSProperties;
}) {
  if (!chunk || !pickable) return <span aria-hidden="true" style={style} className={chunk && picked !== "none" ? "bg-accent/30" : ""} />;
  return <button type="button" role="checkbox" aria-checked={picked === "all" ? true : picked === "some" ? "mixed" : false}
    aria-label={`Include change chunk at line ${line}`}
    style={style}
    className={`
      flex cursor-pointer items-start justify-center py-0.5 transition-colors duration-100
      focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent
      ${picked !== "none" ? DIFF_PICKED_CHUNK : "text-fg/muted hover:bg-accent/30 hover:text-text"}
    `}
    onPointerEnter={() => onHover(chunk)} onPointerLeave={() => onHover(null)}
    onFocus={() => onHover(chunk)} onBlur={() => onHover(null)}
    onClick={() => picker.current.toggle(ids, picked)}>
    <DiffPickMark picked={picked} />
  </button>;
});

/**
 * `groups` holds each pickable row's ids by its `data-diff-group` index; `identity` keeps a gesture from crossing into
 * another diff's rows.
 */
export default function useDiffPicking({ groups, identity, selected: committed, enabled, setLines }: {
  groups: readonly (readonly string[])[];
  identity: string;
  selected: ReadonlySet<string> | undefined;
  enabled: boolean;
  setLines: ((ids: readonly string[], included: boolean) => void) | undefined;
}) {
  const [gesture, setGesture] = useState<WorkingTreeDiffGesture | null>(null);
  const selected = useMemo(() => {
    const preview = gesture ? finishDiffGesture(gesture, gesture.pointerId) : null;
    if (!preview) return committed ?? new Set<string>();
    const next = new Set(committed);
    for (const id of preview.ids) { if (preview.included) next.add(id); else next.delete(id); }
    return next;
  }, [committed, gesture]);

  const picker = useRef<DiffPicker>(null!);
  picker.current = {
    begin: (event, group, picked) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      setGesture(beginDiffGesture(event.pointerId, groups, group, picked === "none"));
    },
    toggle: (ids, picked) => setLines?.(ids, picked === "none"),
  };

  useEffect(() => {
    if (!gesture) return;
    if (!enabled) { setGesture(null); return; }
    const groupAt = (event: globalThis.PointerEvent) => {
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-diff-group]");
      return target?.dataset.diffIdentity === identity ? Number(target.dataset.diffGroup) : undefined;
    };
    const move = (event: globalThis.PointerEvent) => {
      const group = groupAt(event);
      if (group !== undefined) setGesture(current => current ? moveDiffGesture(current, event.pointerId, group) : null);
    };
    const end = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== gesture.pointerId) return;
      const result = finishDiffGesture(gesture, event.pointerId, event.type === "pointercancel", groupAt(event));
      if (result) setLines?.(result.ids, result.included);
      setGesture(null);
    };
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") setGesture(null); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", cancel);
    };
  }, [enabled, gesture, identity, setLines]);

  return { selected, picker };
}
