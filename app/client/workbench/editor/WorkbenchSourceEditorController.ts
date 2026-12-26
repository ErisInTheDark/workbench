/*
 * Exports:
 * - WorkbenchSourceEditorControllerOptions: the source surface and the editor pipeline it edits through.
 * - WorkbenchSourceEditorController: source-mode surface: render, read, selection, commands and formats.
 * - default WorkbenchSourceEditorController: edit a file's markdown text in the line editor, with the rich editor's
 *   toolbar commands, keybinds, history and suggest mode applied as markdown text edits.
 */

import type { ReviewMode } from "./WorkbenchSuggestionController";
import LineEditorController, {
    LINE_EDITOR_FRAME_ATTRIBUTE, type LineEditorControllerHandle, type LineEditorText,
} from "../code/LineEditorController";
import {
    captureSourceCaretAnchor,
    findSourceAnchorOffset,
    type CaretAnchor,
} from "../dom/selection/mode-caret-anchor";
import {
    applySourceCommand,
    continueSourceBlock,
    forkSourceSuggestion,
    indentSourceLines,
    readSourceFormats,
    type SourceCommand,
    type SourceFormats,
    type SourceText,
} from "../markdown/markdown-source-commands";
import type { MarkdownStyle } from "../markdown/markdown-style";
import type { EditHistorySelection } from "../state/edit-history";

export interface WorkbenchSourceEditorControllerOptions {
  getAuthor: () => string | null;
  getReviewMode: () => ReviewMode;
  getStyle: () => MarkdownStyle;
  onBlur: () => void;
  onFocus: () => void;
  /** Keys the rich editor would run as commands (shortcuts), sent on to the panel. */
  onKeyDown: (event: KeyboardEvent) => void;
  onSelectionChange: () => void;
  runInputMutation: (mutate: () => void) => void;
  runStructuralMutation: (mutate: () => void) => void;
  signal: AbortSignal;
  /** The line editor's text column, which this controller owns the editing of. */
  source: HTMLElement;
  updateHistorySelection: (selection: EditHistorySelection | null) => void;
  undo: () => void;
  redo: () => void;
}

interface WorkbenchSourceEditorController {
  applyCommand: (command: SourceCommand) => void;
  captureAnchor: () => CaretAnchor;
  captureSelection: () => EditHistorySelection | null;
  /** The line editor, whose gutter and settings the panel draws. */
  lines: LineEditorControllerHandle;
  getFormats: () => SourceFormats;
  isFocused: () => boolean;
  /** The markdown text, in the file's line endings. */
  read: () => string;
  render: (content: string) => void;
  restoreAnchor: (anchor: CaretAnchor | null) => void;
  restoreSelection: (selection: EditHistorySelection | null) => void;
  setEditable: (editable: boolean) => void;
  setFontSize: (fontSize: string) => void;
  setVisible: (visible: boolean) => void;
}

function WorkbenchSourceEditorController(options: WorkbenchSourceEditorControllerOptions): WorkbenchSourceEditorController {
  const { signal, source } = options;
  let lineEnding: "\n" | "\r\n" = "\n";
  /** Set while this controller writes text itself, so the editor's change report is not run as typing too. */
  let writing = false;
  const frame = () => source.closest<HTMLElement>(`[${LINE_EDITOR_FRAME_ATTRIBUTE}]`) ?? source;

  function current(): SourceText {
    const text = lines.read();
    const selection = lines.selection() ?? { start: text.length, end: text.length };
    return { end: selection.end, start: selection.start, text };
  }

  function captureSelection(): EditHistorySelection {
    const { start, end } = current();
    return { end: { offset: end, path: [] }, source: true, start: { offset: start, path: [] } };
  }

  function write(next: LineEditorText) {
    writing = true;
    try { lines.replace(next); } finally { writing = false; }
  }

  function edit(next: SourceText | null) {
    if (!next) return false;
    options.updateHistorySelection(captureSelection());
    options.runStructuralMutation(() => write(next));
    return true;
  }

  const lines = LineEditorController({
    root: source,
    onChange: () => { if (!writing) options.runInputMutation(() => {}); },
    onRedo: options.redo,
    onSelectionChange: () => options.onSelectionChange(),
    onUndo: options.undo,
    onKeyDown: (event) => {
      if (event.isComposing) return;
      if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        edit(indentSourceLines(current(), event.shiftKey, options.getStyle().listIndent));
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
        && options.getReviewMode() !== "suggest" && edit(continueSourceBlock(current()))) {
        event.preventDefault();
        return;
      }
      options.onKeyDown(event);
    },
    // Suggest mode: the first edit of a block forks it into a suggestion and lands in the new side, as a structural edit.
    transformInput: (text, input) => {
      options.updateHistorySelection(captureSelection());
      if (options.getReviewMode() !== "suggest") return null;
      const fork = forkSourceSuggestion({ ...text, start: input.from, end: input.to });
      if (!fork) return null;
      const from = Math.max(fork.bounds.start, fork.start);
      const to = Math.min(fork.bounds.end, Math.max(from, fork.end));
      const caret = from + input.inserted.length;
      edit({ end: caret, start: caret, text: `${fork.text.slice(0, from)}${input.inserted}${fork.text.slice(to)}` });
      return "handled";
    },
  });
  signal.addEventListener("abort", () => lines.destroy(), { once: true });
  source.addEventListener("focus", () => options.onFocus(), { signal });
  source.addEventListener("blur", () => options.onBlur(), { signal });

  function select(start: number, end = start) {
    lines.select(start, end);
  }

  return {
    applyCommand: (command) => {
      edit(applySourceCommand(current(), command, { author: options.getAuthor(), style: options.getStyle() }));
    },
    captureAnchor: () => captureSourceCaretAnchor(lines.read(), current().start),
    captureSelection: () => lines.isFocused() ? captureSelection() : null,
    getFormats: () => readSourceFormats(current(), options.getStyle()),
    isFocused: () => lines.isFocused(),
    lines,
    read: () => lineEnding === "\n" ? lines.read() : lines.read().replaceAll("\n", "\r\n"),
    render: (content) => {
      lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      writing = true;
      try { lines.update({ text: content.replaceAll("\r\n", "\n") }); } finally { writing = false; }
    },
    restoreAnchor: (anchor) => {
      select(anchor ? findSourceAnchorOffset(lines.read(), anchor) : 0);
    },
    restoreSelection: (selection) => {
      if (selection?.source) select(selection.start.offset, selection.end.offset);
      else select(lines.read().length);
    },
    setEditable: (editable) => {
      lines.update({ readOnly: !editable });
    },
    setFontSize: (fontSize) => {
      // The code editors' size (0.8rem) at the editor's zoom; their line height is relative, so it scales along.
      frame().style.fontSize = `calc(${fontSize} * 0.8)`;
    },
    setVisible: (visible) => {
      frame().hidden = !visible;
    },
  };
}

export default WorkbenchSourceEditorController;
