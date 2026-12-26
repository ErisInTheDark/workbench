/*
 * Exports:
 * - LINE_EDITOR_FRAME_ATTRIBUTE: marks a line editor's whole frame, gutter included.
 * - LineEditorControllerHandle: a running line editor.
 * - lineEditorPieces / lineEditorWordRanges: how a line is cut into classed runs and which of its words changed, for
 *   lines drawn outside the editable column (split's base, read-only diffs).
 * - LineEditorText: some text and a selection in it, by offsets.
 * - LineEditorHighlight: a range of the text drawn with classes (tokens, emphasis).
 * - LineEditorInput: what one input would do: the range it replaces and the text it inserts.
 * - LineEditorOptions: the editable element and what the editor tells its owner.
 * - LineEditorSettings: the file, base, layout and drawing the editor shows the text with.
 * - LineEditorSnapshot: the text and the rows drawn for it, for the owner's gutter and old column.
 * - default LineEditorController: one editable surface of lines, owning its DOM and every edit: it draws each line as
 *   its own row, with removed lines or split fillers between them as read-only rows, applies input itself instead of
 *   letting the browser edit, and keeps the caret by text offsets across redraws.
 */

import { diffWords } from "../editor/text-diff";
import { lineEditorRows, type LineEditorLayout, type LineEditorRow } from "./line-editor-rows";

export interface LineEditorText { text: string; start: number; end: number }
export interface LineEditorHighlight { start: number; end: number; className: string }
export interface LineEditorInput { inputType: string; from: number; to: number; inserted: string }

export interface LineEditorOptions {
  root: HTMLElement;
  onChange(text: string): void;
  onSelectionChange?(range: { start: number; end: number } | null): void;
  onUndo(): void;
  onRedo(): void;
  /** Runs before the editor's own keys (Tab indents); preventing default skips them. */
  onKeyDown?(event: KeyboardEvent): void;
  /** Rewrites an input before it applies: null applies it as typed, `handled` means the owner applied an edit itself. */
  transformInput?(current: LineEditorText, input: LineEditorInput): LineEditorText | "handled" | null;
  /** What Tab inserts and Shift+Tab removes at a line's start. */
  indent?: string;
}

export interface LineEditorSettings {
  path: string;
  /** The text changes are measured against; null shows none. */
  base: string | null;
  layout: LineEditorLayout;
  /** Whitespace-only changes count as changes. */
  whitespace: boolean;
  highlight: ((text: string) => readonly LineEditorHighlight[]) | null;
  readOnly: boolean;
  /** Extra classes on every editable line (type, padding). */
  lineClassName: string;
  /** Classes on a split row the text has no line for; the owner tints changed rows itself, behind the whole row. */
  fillerClassName: string;
}

export interface LineEditorSnapshot { text: string; rows: readonly LineEditorRow[] }

/** Marks a line editor's whole frame (gutter and text), which an owner can show, hide and size as one. */
export const LINE_EDITOR_FRAME_ATTRIBUTE = "data-line-editor";
const ROW_ATTRIBUTE = "data-line-editor-row";
const LINE_ATTRIBUTE = "data-line";
const WORD_TINT = { added: "rounded-sm bg-success/20", removed: "rounded-sm bg-danger/20" } as const;

type Piece = { text: string; className: string };

/** A line cut where its highlights or changed words start and end, each piece with every class that covers it. */
export function lineEditorPieces(text: string, ranges: readonly { start: number; end: number; className: string }[]): Piece[] {
  if (!ranges.length) return [{ text, className: "" }];
  const cuts = new Set([0, text.length]);
  for (const range of ranges) { cuts.add(Math.max(0, Math.min(text.length, range.start))); cuts.add(Math.max(0, Math.min(text.length, range.end))); }
  const points = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index]!;
    const end = points[index + 1]!;
    if (end <= start) continue;
    const className = ranges.filter(range => range.start <= start && range.end >= end).map(range => range.className).join(" ");
    const last = out.at(-1);
    if (last && last.className === className) last.text += text.slice(start, end);
    else out.push({ text: text.slice(start, end), className });
  }
  return out;
}

/** The words of a changed line that differ from its other half, marked in its side's colour. */
export function lineEditorWordRanges(value: string, other: string | undefined, side: "added" | "removed"): LineEditorHighlight[] {
  if (other === undefined || other === value) return [];
  const words = side === "removed" ? diffWords(value, other).deleted : diffWords(other, value).inserted;
  return words.map(({ start, end }) => ({ start, end, className: WORD_TINT[side] }));
}

function lineStartsOf(text: string) {
  const starts = [0];
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function insertedOf(event: InputEvent) {
  const data = event.dataTransfer?.getData("text/plain") ?? event.data ?? "";
  return data.replace(/\r\n?/gu, "\n");
}

export default function LineEditorController(options: LineEditorOptions) {
  const { root } = options;
  // The editor may live in another frame's document (vis previews); its selection and focus are that document's.
  const doc = root.ownerDocument;
  const controller = new AbortController();
  const { signal } = controller;
  const listeners = new Set<() => void>();
  let settings: LineEditorSettings = {
    path: "", base: null, layout: "markers", whitespace: true, highlight: null, readOnly: false, lineClassName: "", fillerClassName: "",
  };
  let text = "";
  let starts = [0];
  let snapshot: LineEditorSnapshot = { text, rows: [] };
  /** Drawn rows by the signature of what they show, so a redraw keeps every row whose content did not change. */
  let drawn: { signature: string; element: HTMLElement }[] = [];
  let lineElements: HTMLElement[] = [];
  let pending: { start: number; end: number } | null = null;
  let composing = false;

  root.setAttribute("role", "textbox");
  root.setAttribute("aria-multiline", "true");
  root.spellcheck = false;

  function lineOf(offset: number) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function lineText(line: number) {
    const start = starts[line] ?? text.length;
    const next = starts[line + 1];
    return text.slice(start, next === undefined ? text.length : next - 1);
  }

  function rowSignature(row: LineEditorRow, highlights: readonly LineEditorHighlight[]) {
    const look = `${settings.lineClassName}\u0000${settings.fillerClassName}`;
    if (row.line === null) return `${row.kind}\u0000${row.removed ?? ""}\u0000${row.pair ?? ""}\u0000${look}`;
    return `${row.kind}\u0000${lineText(row.line)}\u0000${row.pair ?? ""}\u0000${JSON.stringify(highlights)}\u0000${look}`;
  }

  /** The highlights inside one line, moved to the line's own offsets. */
  function lineHighlights(all: readonly LineEditorHighlight[], line: number) {
    const start = starts[line]!;
    const end = start + lineText(line).length;
    return all.filter(range => range.end > start && range.start < end)
      .map(range => ({ start: range.start - start, end: range.end - start, className: range.className }));
  }

  function fill(element: HTMLElement, value: string, ranges: readonly { start: number; end: number; className: string }[]) {
    element.replaceChildren();
    if (!value) { element.append(doc.createElement("br")); return; }
    for (const piece of lineEditorPieces(value, ranges)) {
      if (!piece.className) { element.append(piece.text); continue; }
      const span = doc.createElement("span");
      span.className = piece.className;
      span.textContent = piece.text;
      element.append(span);
    }
  }

  function createRow(row: LineEditorRow, highlights: readonly LineEditorHighlight[]) {
    const element = doc.createElement("div");
    element.setAttribute(ROW_ATTRIBUTE, row.kind);
    element.className = `min-w-0 ${row.kind === "filler" ? settings.fillerClassName : ""} ${settings.lineClassName}`;
    if (row.line === null) {
      element.contentEditable = "false";
      element.classList.add("select-none");
      // A removed line colours as its own text: highlighters that only know the current text give it none.
      const removed = row.removed ?? "";
      if (row.kind === "removed") fill(element, removed, [...settings.highlight?.(removed) ?? [], ...lineEditorWordRanges(removed, row.pair, "removed")]);
      else element.append(doc.createElement("br"));
      return element;
    }
    const value = lineText(row.line);
    fill(element, value, [...highlights, ...row.kind === "added" ? lineEditorWordRanges(value, row.pair, "added") : []]);
    return element;
  }

  function readSelection(): { start: number; end: number } | null {
    const selection = doc.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const anchor = offsetAt(range.startContainer, range.startOffset, "after");
    const focus = range.collapsed ? anchor : offsetAt(range.endContainer, range.endOffset, "before");
    return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
  }

  /** A DOM point's text offset; a point in a read-only row moves to the nearest line in `lean`'s direction. */
  function offsetAt(node: Node, offset: number, lean: "before" | "after"): number {
    if (node === root) {
      const child = root.children[offset] as HTMLElement | undefined;
      return child ? rowEdge(child, "after") : text.length;
    }
    const element = node instanceof Element ? node : node.parentElement;
    const row = element?.closest<HTMLElement>(`[${ROW_ATTRIBUTE}]`);
    if (!row || row.parentElement !== root) return lean === "after" ? 0 : text.length;
    const line = row.getAttribute(LINE_ATTRIBUTE);
    if (line === null) return rowEdge(row, lean);
    const prefix = doc.createRange();
    prefix.selectNodeContents(row);
    prefix.setEnd(node, offset);
    const index = Number(line);
    return starts[index]! + Math.min(prefix.toString().length, lineText(index).length);
  }

  /** Where a read-only row sits in the text: the start of the next line, or the end of the one before. */
  function rowEdge(row: HTMLElement, lean: "before" | "after"): number {
    const nextStart = () => {
      for (let next: Element | null = row; next; next = next.nextElementSibling) {
        const line = next.getAttribute(LINE_ATTRIBUTE);
        if (line !== null) return starts[Number(line)]!;
      }
      return null;
    };
    const previousEnd = () => {
      for (let previous = row.previousElementSibling; previous; previous = previous.previousElementSibling) {
        const line = previous.getAttribute(LINE_ATTRIBUTE);
        if (line !== null) return starts[Number(line)]! + lineText(Number(line)).length;
      }
      return null;
    };
    return (lean === "after" ? nextStart() ?? previousEnd() : previousEnd() ?? nextStart()) ?? 0;
  }

  function pointAt(offset: number): [Node, number] {
    const line = lineOf(Math.max(0, Math.min(text.length, offset)));
    const element = lineElements[line];
    if (!element) return [root, 0];
    let left = offset - starts[line]!;
    const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let last: Text | null = null;
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (left <= node.length) return [node, left];
      left -= node.length;
      last = node;
    }
    return last ? [last, last.length] : [element, 0];
  }

  function select(start: number, end = start) {
    const selection = doc.getSelection();
    if (!selection) return;
    const [startNode, startOffset] = pointAt(start);
    const [endNode, endOffset] = pointAt(end);
    const range = doc.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    selection.removeAllRanges();
    selection.addRange(range);
    revealCaret();
  }

  /** The editor grows instead of scrolling, so the nearest scrolling pane keeps a moved caret's line in view. */
  function revealCaret() {
    const selection = doc.getSelection();
    if (!selection?.rangeCount) return;
    const node = selection.focusNode instanceof Element ? selection.focusNode : selection.focusNode?.parentElement;
    node?.closest(`[${ROW_ATTRIBUTE}]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function draw() {
    const highlights = settings.highlight?.(text) ?? [];
    const rows = lineEditorRows(settings.path, settings.base, text, settings.layout, settings.whitespace);
    const keep = doc.activeElement === root ? pending ?? readSelection() : pending;
    const pool = new Map<string, HTMLElement[]>();
    for (const { signature, element } of drawn) {
      const list = pool.get(signature);
      if (list) list.push(element);
      else pool.set(signature, [element]);
    }
    const next: typeof drawn = [];
    lineElements = [];
    for (const row of rows) {
      const own = row.line === null ? [] : lineHighlights(highlights, row.line);
      const signature = rowSignature(row, own);
      const element = pool.get(signature)?.shift() ?? createRow(row, own);
      if (row.line === null) element.removeAttribute(LINE_ATTRIBUTE);
      else {
        element.setAttribute(LINE_ATTRIBUTE, String(row.line));
        lineElements[row.line] = element;
      }
      next.push({ signature, element });
    }
    for (const list of pool.values()) for (const element of list) element.remove();
    next.forEach(({ element }, index) => {
      if (root.children[index] !== element) root.insertBefore(element, root.children[index] ?? null);
    });
    while (root.children.length > next.length) root.lastElementChild?.remove();
    drawn = next;
    snapshot = { text, rows };
    if (keep && (doc.activeElement === root || pending)) select(keep.start, keep.end);
    pending = null;
    for (const listener of listeners) listener();
  }

  function commit(next: LineEditorText) {
    text = next.text;
    starts = lineStartsOf(text);
    pending = { start: next.start, end: next.end };
    draw();
    options.onChange(text);
  }

  function apply(input: LineEditorInput) {
    const current = { text, start: input.from, end: input.to };
    const transformed = options.transformInput?.(current, input) ?? null;
    if (transformed === "handled") return;
    const next = transformed ?? {
      text: `${text.slice(0, input.from)}${input.inserted}${text.slice(input.to)}`,
      start: input.from + input.inserted.length,
      end: input.from + input.inserted.length,
    };
    commit(next);
  }

  function targetRange(event: InputEvent) {
    // Not every DOM (test environments) reports target ranges; the selection stands in.
    const range = typeof event.getTargetRanges === "function" ? event.getTargetRanges()[0] : undefined;
    if (!range) return null;
    const from = offsetAt(range.startContainer, range.startOffset, "after");
    const to = range.collapsed ? from : offsetAt(range.endContainer, range.endOffset, "before");
    return { from: Math.min(from, to), to: Math.max(from, to) };
  }

  root.addEventListener("beforeinput", (event) => {
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      event.preventDefault();
      if (event.inputType === "historyUndo") options.onUndo();
      else options.onRedo();
      return;
    }
    // Composition edits the DOM itself and cannot be cancelled; its result is read back when it ends.
    if (event.isComposing || event.inputType === "insertCompositionText") return;
    event.preventDefault();
    if (settings.readOnly) return;
    const selection = readSelection() ?? { start: text.length, end: text.length };
    const target = targetRange(event);
    const type = event.inputType;
    if (type === "insertParagraph" || type === "insertLineBreak") {
      const line = lineText(lineOf(selection.start));
      const indent = /^[\t ]*/u.exec(line.slice(0, selection.start - starts[lineOf(selection.start)]!))?.[0] ?? "";
      apply({ inputType: type, from: selection.start, to: selection.end, inserted: `\n${indent}` });
    } else if (type.startsWith("insert")) {
      const range = type === "insertText" ? null : target;
      apply({ inputType: type, from: range?.from ?? selection.start, to: range?.to ?? selection.end, inserted: insertedOf(event) });
    } else if (type.startsWith("delete")) {
      let { from, to } = target ?? { from: selection.start, to: selection.end };
      if (from === to) {
        if (type.includes("Backward")) from = Math.max(0, from - 1);
        else to = Math.min(text.length, to + 1);
      }
      if (from !== to) apply({ inputType: type, from, to, inserted: "" });
    }
  }, { signal });

  root.addEventListener("compositionstart", () => { composing = true; }, { signal });
  root.addEventListener("compositionend", () => {
    composing = false;
    const selection = doc.getSelection();
    const node = selection?.focusNode;
    const element = node instanceof Element ? node : node?.parentElement;
    const row = element?.closest<HTMLElement>(`[${LINE_ATTRIBUTE}]`);
    if (!row || !node) { draw(); return; }
    const line = Number(row.getAttribute(LINE_ATTRIBUTE));
    const prefix = doc.createRange();
    prefix.selectNodeContents(row);
    prefix.setEnd(node, selection!.focusOffset);
    const value = (row.textContent ?? "").replace(/\n/gu, "");
    const start = starts[line]!;
    const caret = start + prefix.toString().length;
    // The composed row's DOM no longer matches its signature, so it is never reused.
    drawn = drawn.filter(entry => entry.element !== row);
    row.remove();
    commit({ text: `${text.slice(0, start)}${value}${text.slice(start + lineText(line).length)}`, start: caret, end: caret });
  }, { signal });

  // Anything that edits the DOM without a cancellable beforeinput (some autocorrect) is drawn back over from the text.
  root.addEventListener("input", () => { if (!composing) draw(); }, { signal });

  root.addEventListener("keydown", (event) => {
    options.onKeyDown?.(event);
    if (event.defaultPrevented || event.isComposing || settings.readOnly) return;
    if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const indent = options.indent ?? "  ";
    const selection = readSelection() ?? { start: text.length, end: text.length };
    const first = lineOf(selection.start);
    const last = lineOf(selection.end);
    if (!event.shiftKey && first === last) {
      apply({ inputType: "insertText", from: selection.start, to: selection.end, inserted: indent });
      return;
    }
    let next = text;
    let start = selection.start;
    let end = selection.end;
    for (let line = last; line >= first; line--) {
      const at = starts[line]!;
      if (!event.shiftKey) {
        next = `${next.slice(0, at)}${indent}${next.slice(at)}`;
        if (at <= start && line === first) start += indent.length;
        end += indent.length;
        continue;
      }
      const lead = /^[\t ]*/u.exec(next.slice(at))?.[0] ?? "";
      const cut = Math.min(lead.length, indent.length);
      if (!cut) continue;
      next = `${next.slice(0, at)}${next.slice(at + cut)}`;
      if (line === first) start = Math.max(at, start - cut);
      end = Math.max(at, end - cut);
    }
    commit({ text: next, start, end });
  }, { signal });

  /** Copy and cut carry the text itself, never the read-only rows a selection crosses. */
  function clip(event: ClipboardEvent, cut: boolean) {
    const selection = readSelection();
    if (!selection || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text.slice(selection.start, selection.end));
    if (cut && !settings.readOnly && selection.end > selection.start) {
      apply({ inputType: "deleteByCut", from: selection.start, to: selection.end, inserted: "" });
    }
  }
  root.addEventListener("copy", event => clip(event, false), { signal });
  root.addEventListener("cut", event => clip(event, true), { signal });

  doc.addEventListener("selectionchange", () => {
    if (!options.onSelectionChange) return;
    const selection = doc.getSelection();
    if (!selection?.rangeCount || !root.contains(selection.anchorNode)) return;
    options.onSelectionChange(readSelection());
  }, { signal });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** New settings or text from the owner; text the editor itself just sent is already drawn. */
    update(next: Partial<LineEditorSettings> & { text?: string }) {
      const { text: nextText, ...rest } = next;
      const changed = Object.entries(rest).some(([key, value]) => settings[key as keyof LineEditorSettings] !== value);
      settings = { ...settings, ...rest };
      root.contentEditable = settings.readOnly ? "false" : "true";
      const textChanged = nextText !== undefined && nextText !== text;
      if (textChanged) {
        // Undo, redo and reloads land the caret where the text first differs.
        const focused = doc.activeElement === root;
        let at = 0;
        while (at < text.length && at < nextText.length && text[at] === nextText[at]) at++;
        text = nextText;
        starts = lineStartsOf(text);
        if (focused) pending = { start: at, end: at };
      }
      if (changed || textChanged || !drawn.length) draw();
    },
    read: () => text,
    selection: readSelection,
    select(start: number, end = start) {
      root.focus({ preventScroll: true });
      select(start, end);
    },
    /** Replaces text as an edit of its own (formatting commands), selecting the given range. */
    replace: (next: LineEditorText) => commit(next),
    focus: () => root.focus({ preventScroll: true }),
    isFocused: () => doc.activeElement === root,
    destroy: () => controller.abort(),
  };
}

export type LineEditorControllerHandle = ReturnType<typeof LineEditorController>;
