/*
 * Exports:
 * - createInitialEditorUIStateSnapshot: default UI snapshot before client construction.
 * - EditorMode: current rendering mode.
 * - SaveGuardIssue: persisted save-guard mismatch details.
 * - EditorUIState: editor font size and transient status.
 * - EditorUIStateSnapshot: readonly editor UI projection.
 * - EditorUIStateListener: subscriber signature for shell changes.
 * - EditOperationHooks: post-mutation selection restoration hooks.
 * - WorkbenchEditorControllerOptions: dependencies for editor controller composition.
 * - WorkbenchEditorMutationRuntimeOptions: history, draft inspection and replay callbacks.
 * - WorkbenchEditorClientOptions: editor callbacks, dependencies and state readers.
 * - BlockFormat / EditorToolbarState: what the persistent toolbar shows as active, and the review mode.
 * - default WorkbenchEditorClient: own editor DOM, dialogs, formatting, links, code block and table structure, review
 *   (suggestions, comments and mark tags), the markdown source surface, mutations and event cleanup.
 */

import type { ChangeSummary, SaveConflictPayload } from "workbench-shared/types";
import type { MarkTag } from "workbench-shared/workbench/settings/mark-tags";
import {
    getEditorLineHeight,
    getExpandedRangeRect,
    getVisualViewportMetrics,
} from "./dom/layout/viewport-metrics";
import {
    migrateLegacyCommentMarkup,
    replaceTag,
    unwrapTransparentSpans,
} from "./dom/mutation/dom-normalization";
import { normalizeCodeBlocks } from "./dom/mutation/code-block-dom";
import {
    normalizeDivBlocks,
    normalizeRootInlineBlocks,
    syncStructuredBlockStyles as syncStructuredBlockDomStyles,
} from "./dom/mutation/structured-block-dom";
import { normalizeTables } from "./dom/mutation/table-dom";
import {
    getNestedBlockElementsForItem,
    isIntentionalListBreakParagraph,
    isListElement,
    isSingleBreakParagraph,
} from "./dom/query/list-dom";
import {
    captureEditorSelection,
    restoreEditorSelection,
} from "./dom/selection/selection-dom";
import {
    isInlineRunContainer,
} from "./editor/inline-run-containers";
import { matchEditorCommand, matchMarkTagPosition } from "./editor/editor-commands";
import { createEditorHighlightScope } from "./editor/editor-highlights";
import RevisionHoverToolbarController, {
    type RevisionToolbarContext
} from "./editor/RevisionHoverToolbarController";
import WorkbenchBlockStructureController from "./editor/WorkbenchBlockStructureController";
import WorkbenchCodeBlockController, { type WorkbenchCodeBlockController as CodeBlockController } from "./editor/WorkbenchCodeBlockController";
import WorkbenchCodeFormatController from "./editor/WorkbenchCodeFormatController";
import WorkbenchSourceEditorController from "./editor/WorkbenchSourceEditorController";
import type { LineEditorControllerHandle } from "./code/LineEditorController";
import { changeSummary } from "./file/line-diff";
import WorkbenchTableController, { type WorkbenchTableController as TableController } from "./editor/WorkbenchTableController";
import { captureRichCaretAnchor, findRichAnchorPoint, type CaretAnchor } from "./dom/selection/mode-caret-anchor";
import { isMarkdownFile } from "workbench-shared/workbench/project/tree-utils";
import WorkbenchCommentController, { type WorkbenchCommentController as CommentController } from "./editor/WorkbenchCommentController";
import WorkbenchFormatCommandController, { type FormatCommand } from "./editor/WorkbenchFormatCommandController";
import WorkbenchLinkController, { type WorkbenchLinkController as LinkController } from "./editor/WorkbenchLinkController";
import WorkbenchMarkTagController from "./editor/WorkbenchMarkTagController";
import WorkbenchInlineFormatController, {
    type CaretRenderContext,
    type InlineFormatState,
    type WorkbenchInlineFormatControllerOptions,
} from "./editor/WorkbenchInlineFormatController";
import WorkbenchSuggestionController, {
    type ReviewMode,
    type SuggestionLayout,
} from "./editor/WorkbenchSuggestionController";
import WorkbenchListStructureController, { type WorkbenchListStructureControllerOptions } from "./editor/WorkbenchListStructureController";
import WorkbenchRichInputController, { type WorkbenchRichInputResult } from "./editor/WorkbenchRichInputController";
import {
    markdownToHtml as renderMarkdownToHtml,
    markdownToHtmlAgainstHead,
} from "./markdown/markdown-html-render";
import {
    parseBlocks as parseMarkdownBlocks,
    type ParsedBlock,
} from "./markdown/markdown-parse";
import { serializeBlocksToMarkdown } from "./markdown/markdown-serialization";
import { getCommentThreadKind, getSuggestionId, isCommentThreadElement, stripHeadSuggestions } from "./markdown/review-markup";
import { DEFAULT_MARKDOWN_STYLE, detectMarkdownStyle, type MarkdownStyle } from "./markdown/markdown-style";
import {
    inspectDraftContent,
    isSameSaveGuardIssue,
    logSaveGuardIssue,
} from "./markdown/save-guard-inspection";
import SaveGuardInspector from "./markdown/SaveGuardInspector";
import type { EditHistorySelection } from "./state/edit-history";
import type { EditHistoryReplayRequest } from "./state/EditHistoryManager";
import type EditorDocumentAdapter from "./state/EditorDocumentAdapter";
import type FileSessionState from "./state/FileSessionState";
import LifecycleScope from "./state/LifecycleScope";
import type SessionState from "./state/SessionState";
import {
    DEFAULT_EDITOR_FONT_SIZE,
    MAX_EDITOR_FONT_SIZE,
    MIN_EDITOR_FONT_SIZE,
} from "./state/workbench-settings";
import { WORKBENCH_STICKY_CHROME_ATTRIBUTE, type WorkbenchEditorDomSurfaces } from "./workbench-dom";

const DEFAULT_STATUS_MESSAGE = "Markdown files open as rich text. Save with Ctrl/Cmd+S.";
const DIRTY_STATUS_MESSAGE = "Unsaved changes.";
const PLAIN_TEXT_STATUS_MESSAGE = "Plain text file.";
const RICH_TEXT_SAVED_STATUS_MESSAGE = "Saved.";
const SAVE_GUARD_STATUS_MESSAGE = "Save blocked: markup mismatch. Check the console log.";
const WRITE_CONFLICT_STATUS_MESSAGE = "File changed on disk. Reload or overwrite to save.";
const TOOLBAR_TOUCH_MOUSE_COMPAT_WINDOW_MS = 750;
/** Half the gap between a suggestion row's columns: where its git markers sit. */
const SUGGESTION_ROW_GUTTER_INSET_PX = 16;
const TOOLBAR_INTERACTION_GRACE_MS = 220;
const NO_INLINE_FORMATS: InlineFormatState = { bold: false, code: false, del: false, ins: false, italic: false };

export type EditorMode = "rich" | "plain";

export interface SaveGuardIssue {
  markdown: string;
  currentMarkup: string;
  roundTripMarkup: string;
}

type DiffMarkerSymbol = "+" | "-" | "*";

interface DiffRow {
  path: string;
  signature: string;
}

interface DiffRowAnchor {
  path: string;
  element: HTMLElement;
}

interface CurrentMarkerRun {
  paths: string[];
  symbol: DiffMarkerSymbol;
}

interface DeletedMarkerPlacement {
  afterPath: string | null;
  beforePath: string | null;
}

interface DiffAnchorMetrics {
  bottom: number;
  center: number;
  top: number;
}

export interface EditorUIState {
  fontSize: number;
  statusMessage: string;
}

export interface EditorUIStateSnapshot {
  fontSize: number;
  statusMessage: string;
}

export type EditorUIStateListener = (snapshot: EditorUIStateSnapshot) => void;

export type BlockFormat = "paragraph" | "h1" | "h2" | "h3" | "blockquote" | "ul" | "ol" | "code" | "table";

export interface EditorToolbarState {
  block: BlockFormat | null;
  /** The file is markdown, so it can be edited as rich text or as its markdown source. */
  canEditSource: boolean;
  editable: boolean;
  inline: InlineFormatState;
  /** The selection is in a link. */
  link: boolean;
  /** The mark tag of the text the selection starts in. */
  markTag: string | null;
  reviewMode: ReviewMode;
  showGitMarkers: boolean;
  /** Changes since HEAD show as suggestions to keep or undo, never saved as markup. */
  showHeadChanges: boolean;
  /** Runs of lines changed since sealed, which the review button counts. */
  headChanges: number;
  /** Lines added and removed since sealed, for a +/- count. */
  headAdded: number;
  headRemoved: number;
  /** The markdown source is being edited as text. */
  source: boolean;
}

export interface WorkbenchEditorControllerOptions {
  inlineFormat: Omit<WorkbenchInlineFormatControllerOptions, "captureEditorSelection" | "editor" | "refreshStatusMessage" | "syncEditorAfterStructuralChange" | "updateCustomCaret" | "updateInlineToolbars">;
}

type EditOperationKind = "input" | "structural" | "replay";
type EditOperationRefreshMode = "deferred" | "immediate";

interface EditOperationContext {
  kind: EditOperationKind;
  nextContent: string | null;
  nextSelection: EditHistorySelection | null;
  previousContent: string;
  previousSelection: EditHistorySelection | null;
  recordHistory: boolean;
  refreshMode: EditOperationRefreshMode;
  syncStructuredStyles: boolean;
  updateHistorySelection: boolean;
}

export interface EditOperationHooks {
  afterDomMutation?: () => void;
  afterSelectionRestore?: () => void;
}

export interface WorkbenchEditorMutationRuntimeOptions {
  inspectCurrentDraft: () => void;
  recordEditHistory: (previousContent: string, nextContent: string, selection: EditHistorySelection | null) => void;
  /** Store the draft `inspectCurrentDraft` just read; a mutation inspects once, after its last DOM change. */
  storeInspectedDraftBuffer: () => void;
  updateHistorySelection: (selection: EditHistorySelection | null) => void;
}

export interface WorkbenchEditorClientOptions {
  closeActiveDialog: () => boolean;
  controllerOptions: WorkbenchEditorControllerOptions;
  fileSessionState: FileSessionState;
  /** The name new comments are signed with, or null to leave them unsigned. */
  getCommentAuthor: () => string | null;
  getEditorHasFocus: () => boolean;
  getProjectChangeSummary: (path: string) => ChangeSummary | null | undefined;
  handleCompositionEnd: () => void;
  handleCompositionStart: () => void;
  handleEditorBeforeInput: (event: InputEvent) => void;
  handleEditorBlur: () => void;
  handleEditorClick: (event: MouseEvent) => void;
  handleEditorFocus: () => void;
  handleEditorInput: (event: Event) => void;
  handleEditorKeyDown: (event: KeyboardEvent) => void;
  handleEditorPaste?: (event: ClipboardEvent) => void;
  handleEditorPointerDown: () => void;
  handleOverwriteConflict: () => Promise<void>;
  handlePointerMove: (event: PointerEvent) => void;
  handleReloadConflict: () => Promise<void>;
  handleSaveCurrentFile: () => Promise<void>;
  handleSelectionChange: () => void;
  handleViewportChanged: () => void;
  listStructure: Omit<WorkbenchListStructureControllerOptions, "editor" | "syncEditorAfterStructuralChange">;
  mutationRuntime: WorkbenchEditorMutationRuntimeOptions;
  runHistoryCommand: (command: "undo" | "redo") => void;
  sessionState: SessionState;
  shouldBlockBeforeUnload: () => boolean;
}

interface WorkbenchEditorClient {
  applyFormatCommand: (command: FormatCommand) => void;
  /** Tag the selection, or the caret's tagged run or word; an annotation, so suggest mode records no suggestion. */
  applyMarkTag: (name: string) => boolean;
  /** Run a format, link or comment command as a markdown text edit in source mode. */
  applySourceCommand: (command: FormatCommand | "comment" | "link") => void;
  codeBlocks: CodeBlockController;
  tables: TableController;
  applyHoveredRevisionAction: (action: "accept" | "reject") => void;
  beginToolbarInteraction: (event: Event) => void;
  canonicalizeAllInlineRunContainers: (root: ParentNode) => void;
  changeFontSize: (delta: number) => void;
  clearPendingInlineFormats: () => void;
  comments: CommentController;
  dispose: () => void;
  getDocumentAdapter: () => EditorDocumentAdapter;
  getCaretInlineContext: (range: Range) => CaretRenderContext | null;
  getSelectedRevisionToolbarContext: () => RevisionToolbarContext | null;
  getSnapshot: () => EditorUIStateSnapshot;
  getToolbarState: () => EditorToolbarState;
  handlePendingInlineBeforeInput: (event: InputEvent) => boolean;
  handlePendingInlineSelectionChange: () => void;
  handleRichInput: (event: Event) => WorkbenchRichInputResult;
  handleListStructureKeyDown: (event: KeyboardEvent) => boolean;
  hideSaveConflictDialog: () => void;
  links: LinkController;
  isPointerNearRevisionHoverUi: (clientX: number, clientY: number) => boolean;
  maybeClearPendingInlineFormatsForKey: (event: KeyboardEvent) => void;
  prepareForEdit: () => void;
  refreshToolbarState: () => void;
  scheduleReviewRefresh: () => void;
  setMarkTags: (tags: readonly MarkTag[]) => void;
  setReviewMode: (mode: ReviewMode) => void;
  setShowGitMarkers: (show: boolean) => void;
  setShowHeadChanges: (show: boolean) => void;
  /** Source mode's line editor, whose gutter and display settings the panel draws. */
  sourceLines: LineEditorControllerHandle;
  setSuggestionLayout: (layout: SuggestionLayout) => void;
  startCommentDraft: () => boolean;
  /** Open the link draft for the selection the toolbar press or shortcut acts on. */
  startLinkDraft: () => boolean;
  subscribeToolbarState: (listener: () => void) => () => void;
  normalizeRichInputBlocksOutsideSelection: () => void;
  refreshEditorChrome: () => void;
  refreshStatusMessage: (message?: string) => void;
  runHistoryReplay: (request: EditHistoryReplayRequest) => void;
  runInputMutation: (mutate: () => void, hooks?: EditOperationHooks) => void;
  runStructuralMutation: (mutate: () => void, hooks?: EditOperationHooks) => void;
  scheduleEditorChromeRefresh: () => void;
  scheduleDiffGutterRefresh: () => void;
  setHoveredRevisionNode: (node: HTMLElement | null) => void;
  setFontSize: (fontSize: number, options?: { persist?: boolean }) => void;
  setStatusMessage: (message: string) => void;
  showSaveConflict: (conflict: SaveConflictPayload) => void;
  subscribe: (listener: EditorUIStateListener) => () => void;
  syncStructuredBlockStyles: (root?: ParentNode) => void;
  updateCustomCaret: () => void;
  updateRevisionHoverToolbar: () => void;
}

export function createInitialEditorUIStateSnapshot(): EditorUIStateSnapshot {
  return {
    fontSize: DEFAULT_EDITOR_FONT_SIZE,
    statusMessage: DEFAULT_STATUS_MESSAGE,
  };
}

function createInitialEditorState(): EditorUIState {
  return {
    fontSize: DEFAULT_EDITOR_FONT_SIZE,
    statusMessage: DEFAULT_STATUS_MESSAGE,
  };
}

function appendParsedListDiffRows(
  block: Extract<ParsedBlock, { type: "ul" | "ol" }>,
  blockPath: string,
  depth: number,
  rows: DiffRow[],
) {
  block.items.forEach((item, index) => {
    const itemPath = `${blockPath}/item:${index}`;
    rows.push({
      path: itemPath,
      signature: `li|${block.type}|${depth}|${item.text}`,
    });

    let childRowIndex = 0;
    item.children.forEach((child) => {
      if (child.type === "break" || child.type === "list-break") {
        return;
      }

      appendParsedBlockDiffRows(child, `${itemPath}/child:${childRowIndex}`, depth + 1, rows);
      childRowIndex += 1;
    });
  });
}

function appendParsedBlockDiffRows(
  block: ParsedBlock,
  blockPath: string,
  depth: number,
  rows: DiffRow[],
) {
  switch (block.type) {
    case "break":
    case "list-break":
      return;
    case "ul":
    case "ol":
      appendParsedListDiffRows(block, blockPath, depth, rows);
      return;
    case "heading":
      rows.push({
        path: blockPath,
        signature: `heading|${block.level}|${block.text}`,
      });
      return;
    case "blockquote":
      rows.push({
        path: blockPath,
        signature: `blockquote|${block.text}`,
      });
      return;
    case "comment":
      rows.push({
        path: blockPath,
        signature: `comment|${block.text}`,
      });
      return;
    case "hr":
      rows.push({
        path: blockPath,
        signature: "hr|",
      });
      return;
    case "code":
      rows.push({
        path: blockPath,
        signature: `code|${block.language}|${block.text}`,
      });
      return;
    case "table":
      rows.push({
        path: blockPath,
        signature: `table|${JSON.stringify([block.alignments, block.header, block.rows])}`,
      });
      return;
    case "plan":
      rows.push({
        path: blockPath,
        signature: `plan|${block.text}`,
      });
      return;
    case "paragraph":
      rows.push({
        path: blockPath,
        signature: `paragraph|${block.text}`,
      });
      return;
  }
}

/** Rows follow the live DOM: comment threads take no row, and a suggestion's rows are its new side's blocks. */
function flattenMarkdownDiffRows(markdown: string | null) {
  const rows: DiffRow[] = [];
  let blockIndex = 0;

  const appendBlocks = (blocks: readonly ParsedBlock[]) => {
    for (const block of blocks) {
      if (block.type === "break" || block.type === "list-break" || block.type === "comment") {
        continue;
      }

      if (block.type === "suggestion") {
        if (block.new) {
          appendBlocks(parseMarkdownBlocks(block.new));
        } else {
          rows.push({ path: `b${blockIndex}`, signature: `suggested-deletion|${block.old}` });
          blockIndex += 1;
        }
        continue;
      }

      appendParsedBlockDiffRows(block, `b${blockIndex}`, 0, rows);
      blockIndex += 1;
    }
  };

  appendBlocks(parseMarkdownBlocks(markdown ?? ""));
  return rows;
}

function isDiffTrackableBlockElement(element: Element) {
  return /^(p|div|h1|h2|h3|h4|h5|h6|blockquote|pre|hr|table)$/i.test(element.tagName);
}

function appendLiveListDiffAnchors(
  listElement: HTMLUListElement | HTMLOListElement,
  blockPath: string,
  anchors: DiffRowAnchor[],
) {
  Array.from(listElement.children)
    .filter((child): child is HTMLLIElement => child instanceof HTMLLIElement)
    .forEach((item, index) => {
      const itemPath = `${blockPath}/item:${index}`;
      anchors.push({
        path: itemPath,
        element: item,
      });

      let childAnchorIndex = 0;
      getNestedBlockElementsForItem(item).forEach((childBlock) => {
        if (
          childBlock instanceof HTMLBRElement
          || isIntentionalListBreakParagraph(childBlock)
          || isSingleBreakParagraph(childBlock)
        ) {
          return;
        }

        const childPath = `${itemPath}/child:${childAnchorIndex}`;
        childAnchorIndex += 1;

        if (isListElement(childBlock)) {
          appendLiveListDiffAnchors(childBlock, childPath, anchors);
          return;
        }

        if (isDiffTrackableBlockElement(childBlock)) {
          anchors.push({
            path: childPath,
            element: childBlock,
          });
        }
      });
    });
}

function flattenLiveDiffAnchors(root: ParentNode) {
  const anchors: DiffRowAnchor[] = [];
  const childElements = root instanceof Element || root instanceof DocumentFragment
    ? Array.from(root.children)
    : [];
  let blockIndex = 0;

  for (const childElement of childElements) {
    if (
      childElement instanceof HTMLBRElement
      || isIntentionalListBreakParagraph(childElement)
      || (childElement instanceof HTMLElement && isSingleBreakParagraph(childElement))
    ) {
      continue;
    }

    if (childElement instanceof HTMLUListElement || childElement instanceof HTMLOListElement) {
      appendLiveListDiffAnchors(childElement, `b${blockIndex}`, anchors);
      blockIndex += 1;
      continue;
    }

    if (!isDiffTrackableBlockElement(childElement)) {
      continue;
    }

    anchors.push({
      path: `b${blockIndex}`,
      element: childElement as HTMLElement,
    });
    blockIndex += 1;
  }

  return anchors;
}

function diffRowsAgainstHead(headRows: DiffRow[], currentRows: DiffRow[]) {
  const rowCount = headRows.length;
  const columnCount = currentRows.length;
  const dp = Array.from(
    { length: rowCount + 1 },
    () => new Uint32Array(columnCount + 1),
  );

  for (let rowIndex = rowCount - 1; rowIndex >= 0; rowIndex -= 1) {
    for (let columnIndex = columnCount - 1; columnIndex >= 0; columnIndex -= 1) {
      if (headRows[rowIndex].signature === currentRows[columnIndex].signature) {
        dp[rowIndex][columnIndex] = dp[rowIndex + 1][columnIndex + 1] + 1;
      } else {
        dp[rowIndex][columnIndex] = Math.max(
          dp[rowIndex + 1][columnIndex],
          dp[rowIndex][columnIndex + 1],
        );
      }
    }
  }

  const operations: Array<
    | { type: "equal"; row: DiffRow }
    | { type: "insert"; row: DiffRow }
    | { type: "delete"; row: DiffRow }
  > = [];
  let rowIndex = 0;
  let columnIndex = 0;

  while (rowIndex < rowCount || columnIndex < columnCount) {
    if (
      rowIndex < rowCount
      && columnIndex < columnCount
      && headRows[rowIndex].signature === currentRows[columnIndex].signature
    ) {
      operations.push({ type: "equal", row: currentRows[columnIndex] });
      rowIndex += 1;
      columnIndex += 1;
      continue;
    }

    const canInsert = columnIndex < columnCount;
    const canDelete = rowIndex < rowCount;

    if (
      canInsert
      && (!canDelete || dp[rowIndex][columnIndex + 1] >= dp[rowIndex + 1][columnIndex])
    ) {
      operations.push({ type: "insert", row: currentRows[columnIndex] });
      columnIndex += 1;
      continue;
    }

    if (canDelete) {
      operations.push({ type: "delete", row: headRows[rowIndex] });
      rowIndex += 1;
    }
  }

  const currentMarkerRuns: CurrentMarkerRun[] = [];
  const deletedPlacements: DeletedMarkerPlacement[] = [];
  let previousEqualPath: string | null = null;

  for (let operationIndex = 0; operationIndex < operations.length;) {
    const operation = operations[operationIndex];
    if (operation.type === "equal") {
      previousEqualPath = operation.row.path;
      operationIndex += 1;
      continue;
    }

    const insertedPaths: string[] = [];
    let deletedCount = 0;

    while (operationIndex < operations.length && operations[operationIndex].type !== "equal") {
      const currentOperation = operations[operationIndex];
      if (currentOperation.type === "insert") {
        insertedPaths.push(currentOperation.row.path);
      } else {
        deletedCount += 1;
      }
      operationIndex += 1;
    }

    const nextEqualPath = operationIndex < operations.length
      ? operations[operationIndex].row.path
      : null;

    if (insertedPaths.length && deletedCount) {
      currentMarkerRuns.push({
        paths: insertedPaths,
        symbol: "*",
      });
      continue;
    }

    if (insertedPaths.length) {
      currentMarkerRuns.push({
        paths: insertedPaths,
        symbol: "+",
      });
      continue;
    }

    if (deletedCount) {
      deletedPlacements.push({
        afterPath: previousEqualPath,
        beforePath: nextEqualPath,
      });
    }
  }

  return { currentMarkerRuns, deletedPlacements };
}

function getAnchorMetrics(element: HTMLElement, editorShell: HTMLElement) {
  const rect = element.getClientRects()[0];
  if (!rect || rect.height === 0) {
    return null;
  }

  const shellRect = editorShell.getBoundingClientRect();
  const top = rect.top - shellRect.top;
  const bottom = rect.bottom - shellRect.top;

  return {
    top,
    center: top + (bottom - top) / 2,
    bottom,
  } satisfies DiffAnchorMetrics;
}

function resolveDeletedMarkerTop(
  placement: DeletedMarkerPlacement,
  anchorMetrics: Map<string, DiffAnchorMetrics>,
  lineHeight: number,
) {
  const previousMetrics = placement.afterPath
    ? anchorMetrics.get(placement.afterPath) ?? null
    : null;
  const nextMetrics = placement.beforePath
    ? anchorMetrics.get(placement.beforePath) ?? null
    : null;

  if (previousMetrics !== null && nextMetrics !== null) {
    const gapStart = previousMetrics.bottom;
    const gapEnd = nextMetrics.top;

    if (gapEnd > gapStart) {
      return gapStart + (gapEnd - gapStart) / 2;
    }

    return previousMetrics.bottom + (nextMetrics.top - previousMetrics.bottom) / 2;
  }

  if (nextMetrics !== null) {
    return Math.max(0, nextMetrics.top - lineHeight * 0.5);
  }

  if (previousMetrics !== null) {
    return previousMetrics.bottom + lineHeight * 0.5;
  }

  return Math.max(0, lineHeight * 0.5);
}

function createDiffMarker(symbol: DiffMarkerSymbol, top: number, bottom?: number) {
  const marker = document.createElement("span");
  marker.className = [
    "absolute left-1/2 top-0 transform-[translate(-50%,-50%)]",
    "data-[marker-type=insert]:text-success data-[marker-type=modify]:text-attention data-[marker-type=delete]:text-danger",
  ].join(" ");
  marker.dataset.markerType = symbol === "+" ? "insert" : symbol === "-" ? "delete" : "modify";
  marker.style.top = `${Math.max(0, top)}px`;
  if (typeof bottom === "number" && bottom > top) {
    const rangeBar = document.createElement("span");
    rangeBar.className = "absolute left-1/2 top-1/2 w-[0.13rem] transform-[translateX(-50%)] rounded-full bg-current opacity-[0.58]";
    rangeBar.style.height = `${bottom - top}px`;
    marker.append(rangeBar);
  }
  marker.append(createDiffMarkerIcon(symbol));
  return marker;
}

function createDiffMarkerIcon(symbol: DiffMarkerSymbol) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", [
    "relative z-1 block size-[1.1rem] overflow-visible",
    "[filter: drop-shadow(0 0.08rem 0.18rem color-mix(in srgb, var(--shadow) 35%, transparent))]",
    "[@media(max-width:767px)]:size-[0.82rem]",
  ].join(" "));

  if (symbol === "*") {
    const asterisk = document.createElementNS("http://www.w3.org/2000/svg", "path");
    asterisk.setAttribute("d", "M10 4.35v11.3M5.15 7.15l9.7 5.7M14.85 7.15l-9.7 5.7");
    asterisk.setAttribute("stroke", "currentColor");
    asterisk.setAttribute("stroke-width", "2.25");
    asterisk.setAttribute("stroke-linecap", "round");
    asterisk.setAttribute("stroke-linejoin", "round");
    svg.append(asterisk);
    return svg;
  }

  const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
  line.setAttribute("stroke", "currentColor");
  line.setAttribute("stroke-width", "2.45");
  line.setAttribute("stroke-linecap", "round");

  if (symbol === "+") {
    line.setAttribute("d", "M10 5.2v9.6M5.2 10h9.6");
  } else {
    line.setAttribute("d", "M5.2 10h9.6");
  }

  svg.append(line);
  return svg;
}

function WorkbenchEditorClient(
  surfaces: WorkbenchEditorDomSurfaces,
  options: WorkbenchEditorClientOptions,
  lifecycle: LifecycleScope = new LifecycleScope(),
): WorkbenchEditorClient {
  const listeners = new Set<EditorUIStateListener>();
  const state = createInitialEditorState();
  const signal = lifecycle.getSignal();
  const editor = surfaces.editor.editor;
  const source = surfaces.editor.source;
  const customCaret = surfaces.editor.customCaret;
  const diffGutter = surfaces.editor.diffGutter;
  // Git change markers are opt-in per panel from the toolbar.
  diffGutter.hidden = true;
  const reviewLayer = surfaces.editor.reviewLayer;
  const editorShell = diffGutter.parentElement;
  const statusDisplay = surfaces.statusDisplay;
  const dialogSurface = surfaces.dialogs;
  const toolbars = surfaces.toolbars;
  const dialogs = [dialogSurface.saveConflict.dialog] as const;
  let lastLoggedSaveIssue: SaveGuardIssue | null = null;
  let preservedToolbarSelection: EditHistorySelection | null = null;
  let lastNonMouseToolbarInteractionAt = 0;
  let toolbarInteractionActive = false;
  let markdownStyle: MarkdownStyle = DEFAULT_MARKDOWN_STYLE;
  let reviewMode: ReviewMode = "edit";
  let showHeadChanges = false;
  /** Tags Alt+digit applies while suggesting, in keybind order. */
  let markTags: readonly MarkTag[] = [];
  const toolbarListeners = new Set<() => void>();
  let toolbarState: EditorToolbarState | null = null;
  let toolbarStateKey = "";
  const highlights = createEditorHighlightScope();

  /** Source mode edits the markdown text in its own textarea; rich mode edits the rendered document. */
  const isSourceMode = () => options.fileSessionState.mode === "plain";

  function captureCurrentSelection() {
    return isSourceMode() ? sourceController.captureSelection() : captureEditorSelection(editor);
  }

  function restoreSelection(selection: EditHistorySelection | null) {
    if (isSourceMode()) sourceController.restoreSelection(selection);
    else restoreEditorSelection(editor, selection);
  }

  function syncEditorAfterStructuralChange(mutate: () => void, hooks: EditOperationHooks = {}) {
    runStructuralMutation(mutate, hooks);
  }

  const listStructureController = WorkbenchListStructureController({
    editor,
    ...options.listStructure,
    syncEditorAfterStructuralChange,
  });
  const richInputController = WorkbenchRichInputController({
    editor,
    getMode: () => options.fileSessionState.mode,
  });
  const blockStructureController = WorkbenchBlockStructureController({
    editor,
    runStructuralMutation: (mutate) => {
      runStructuralMutation(mutate);
    },
  });
  const sourceController = WorkbenchSourceEditorController({
    getAuthor: options.getCommentAuthor,
    getReviewMode: () => reviewMode,
    getStyle: () => markdownStyle,
    onBlur: () => options.handleEditorBlur(),
    onFocus: () => options.handleEditorFocus(),
    onKeyDown: (event) => options.handleEditorKeyDown(event),
    onSelectionChange: () => options.handleSelectionChange(),
    redo: () => options.runHistoryCommand("redo"),
    runInputMutation: (mutate) => {
      runInputMutation(mutate);
    },
    runStructuralMutation: (mutate) => {
      runStructuralMutation(mutate);
    },
    signal,
    source,
    undo: () => options.runHistoryCommand("undo"),
    updateHistorySelection: (selection) => options.mutationRuntime.updateHistorySelection(selection),
  });
  let previousSessionSnapshot = options.sessionState.getSnapshot();
  let previousFileSnapshot = options.fileSessionState.getSnapshot();

  function getSnapshot(): EditorUIStateSnapshot {
    return {
      fontSize: state.fontSize,
      statusMessage: state.statusMessage,
    };
  }

  function emit() {
    const snapshot = getSnapshot();
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  function subscribe(listener: EditorUIStateListener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function applyEditorFontSize() {
    editor.style.fontSize = `${state.fontSize}rem`;
    sourceController.setFontSize(editor.style.fontSize);
  }

  function getMinimumToolbarTop(viewport = getVisualViewportMetrics()) {
    let minimumTop = viewport.top + 12;
    // Sticky chrome (the shell tab strip, the file toolbar) sits above the editor wherever it scrolls.
    const headerChromeElements = editor.ownerDocument.querySelectorAll<HTMLElement>(`[${WORKBENCH_STICKY_CHROME_ATTRIBUTE}]`);

    for (const element of headerChromeElements) {
      if (!element.isConnected) {
        continue;
      }

      const rect = element.getBoundingClientRect();
      if (!rect.width && !rect.height) {
        continue;
      }

      minimumTop = Math.max(minimumTop, viewport.top + rect.bottom + 10);
    }

    return minimumTop;
  }

  function formatChangeSummary(change: ChangeSummary | null | undefined) {
    if (!change) {
      return "";
    }

    const parts = [];
    if (change.additions) {
      parts.push(`+${change.additions}`);
    }
    if (change.deletions) {
      parts.push(`-${change.deletions}`);
    }
    return parts.join(" ");
  }

  function getDeterministicStatusMessage() {
    if (!options.sessionState.currentPath) {
      return DEFAULT_STATUS_MESSAGE;
    }

    if (options.fileSessionState.saveIssue) {
      return SAVE_GUARD_STATUS_MESSAGE;
    }

    if (options.fileSessionState.pendingWriteConflict) {
      return WRITE_CONFLICT_STATUS_MESSAGE;
    }

    if (options.fileSessionState.dirty) {
      return DIRTY_STATUS_MESSAGE;
    }

    const changeSummary = formatChangeSummary(options.getProjectChangeSummary(options.sessionState.currentPath));
    if (changeSummary) {
      return `Pending changes ${changeSummary}`;
    }

    return options.fileSessionState.mode === "rich" ? RICH_TEXT_SAVED_STATUS_MESSAGE : PLAIN_TEXT_STATUS_MESSAGE;
  }

  function syncEditorLabel() {
    if (options.sessionState.currentPath) {
      statusDisplay.filePathLabel.textContent = options.sessionState.currentPath;
      return;
    }

    statusDisplay.filePathLabel.textContent = "Select a file";
  }

  function syncEditorModePresentation() {
    editor.hidden = isSourceMode();
    sourceController.setVisible(isSourceMode());
  }

  function setStatusMessage(message: string) {
    state.statusMessage = message;
    statusDisplay.statusLine.textContent = message;
    emit();
  }

  function refreshStatusMessage(message = "") {
    if (message) {
      setStatusMessage(message);
      return;
    }

    setStatusMessage(getDeterministicStatusMessage());
  }

  function clearToolbarInteraction() {
    lifecycle.cancel("editor-toolbar-interaction");
    toolbarInteractionActive = false;
  }

  function scheduleToolbarInteractionReset() {
    toolbarInteractionActive = true;
    lifecycle.scheduleOnce("editor-toolbar-interaction", TOOLBAR_INTERACTION_GRACE_MS, () => {
      toolbarInteractionActive = false;
      refreshEditorChrome();
    });
  }

  function canShowToolbarOverlays() {
    return options.getEditorHasFocus() || toolbarInteractionActive;
  }

  const revisionHoverController = RevisionHoverToolbarController({
    canShowToolbar: canShowToolbarOverlays,
    editor,
    getExpandedRangeRect,
    getMinimumToolbarTop,
    getMode: () => options.fileSessionState.mode,
    getVisualViewportMetrics,
    onSyncEditorAfterStructuralChange: syncEditorAfterStructuralChange,
    revisionHoverAcceptButton: toolbars.revisionAccept,
    revisionHoverRejectButton: toolbars.revisionReject,
    revisionHoverToolbar: toolbars.revisionHover,
  });
  const inlineFormatController = WorkbenchInlineFormatController({
    captureEditorSelection: captureCurrentSelection,
    editor,
    refreshStatusMessage: () => {
      refreshStatusMessage();
    },
    syncEditorAfterStructuralChange,
    updateCustomCaret,
    updateInlineToolbars: refreshInlineToolbars,
    ...options.controllerOptions.inlineFormat,
  });
  const codeFormatController = WorkbenchCodeFormatController({
    editor,
    getProtectedEmptyInlineFormatElements: inlineFormatController.getProtectedEmptyInlineFormatElements,
    syncEditorAfterStructuralChange,
  });
  const tableController = WorkbenchTableController({
    container: editorShell ?? editor,
    editor,
    inline: inlineFormatController,
    isRichMode: () => isRichMode(),
    runStructuralMutation: (mutate) => {
      runStructuralMutation(mutate);
    },
    scheduleFrame: (callback) => {
      lifecycle.scheduleAnimationFrame("editor-table-refresh", callback);
    },
  });
  const formatCommandController = WorkbenchFormatCommandController({
    blockStructure: blockStructureController,
    clearFormatting: () => {
      inlineFormatController.clearFormatting();
    },
    formatCellBox: (format) => tableController.formatBox(format),
    clearPendingInlineFormats: () => {
      inlineFormatController.clearPendingInlineFormats();
    },
    editor,
    getMode: () => options.fileSessionState.mode,
    listFormat: {
      getSelectedListItems: options.listStructure.getSelectedListItems,
      isTopLevelListItem: options.listStructure.isTopLevelListItem,
      unwrapTopLevelListItemToParagraph: options.listStructure.unwrapTopLevelListItemToParagraph,
    },
    syncEditorAfterStructuralChange,
    toggleCodeSelection: (selection, range) => {
      codeFormatController.toggleCodeSelection(selection, range);
    },
    toggleInlineFormatSelection: (selection, range, formatKey) => {
      inlineFormatController.toggleInlineFormatSelection(selection, range, formatKey);
    },
    togglePendingInlineFormat: (format) => {
      return inlineFormatController.togglePendingInlineFormat(format);
    },
  });

  function hideCustomCaret() {
    editor.removeAttribute("data-custom-caret-visible");
    customCaret.hidden = true;
    delete customCaret.dataset.caretKind;
    delete customCaret.dataset.caretBold;
    delete customCaret.dataset.caretItalic;
  }

  function updateCustomCaret() {
    if (!editorShell) {
      hideCustomCaret();
      return;
    }

    const selection = window.getSelection();
    if (
      !selection?.rangeCount
      || selection.isCollapsed === false
      || !editor.contains(selection.anchorNode)
      || !editor.contains(selection.focusNode)
      // A cell box keeps the caret in its focus cell only so keys arrive there; it never shows.
      || tableController.hasBox()
    ) {
      hideCustomCaret();
      return;
    }

    const context = inlineFormatController.getCaretInlineContext(selection.getRangeAt(0));
    if (!context) {
      hideCustomCaret();
      return;
    }

    const shellRect = editorShell.getBoundingClientRect();
    const caretLeft = context.rect.left - shellRect.left;
    const caretTop = context.rect.top - shellRect.top;
    const caretHeight = Math.max(14, context.rect.height || getEditorLineHeight(editor));

    editor.dataset.customCaretVisible = "true";
    customCaret.hidden = false;
    customCaret.dataset.caretKind = context.kind;
    customCaret.dataset.caretBold = context.bold ? "true" : "false";
    customCaret.dataset.caretItalic = context.italic ? "true" : "false";
    customCaret.style.left = `${caretLeft}px`;
    customCaret.style.top = `${caretTop}px`;
    customCaret.style.height = `${caretHeight}px`;
  }

  function getBlockFormat(): BlockFormat | null {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) {
      return null;
    }

    let block: Node | null = selection.getRangeAt(0).startContainer;
    while (block && block.parentNode !== editor) block = block.parentNode;
    if (!(block instanceof HTMLElement)) {
      return null;
    }

    const tag = block.tagName.toLowerCase();
    if (tag === "pre") return "code";
    return tag === "h1" || tag === "h2" || tag === "h3" || tag === "blockquote" || tag === "ul" || tag === "ol" || tag === "table" ? tag : "paragraph";
  }

  /** The changes since sealed, summed once per text pair: the toolbar refreshes on every selection change. */
  const NO_CHANGES = { runs: 0, added: 0, removed: 0 };
  let headChangeCount = { head: null as string | null, current: null as string | null, summary: NO_CHANGES };
  function countHeadChanges() {
    const head = options.fileSessionState.headContent;
    const current = options.fileSessionState.currentContent;
    if (head === null || current === null) return NO_CHANGES;
    if (headChangeCount.head !== head || headChangeCount.current !== current) {
      headChangeCount = { head, current, summary: changeSummary(head, current) };
    }
    return headChangeCount.summary;
  }

  function refreshToolbarState() {
    const path = options.sessionState.currentPath;
    const canEditSource = Boolean(path) && isMarkdownFile(path);
    const sourceFormats = isSourceMode() && canEditSource && sourceController.isFocused() ? sourceController.getFormats() : null;
    const changes = countHeadChanges();
    const next: EditorToolbarState = {
      block: options.fileSessionState.mode === "rich" ? getBlockFormat() : sourceFormats?.block ?? null,
      canEditSource,
      editable: Boolean(path) && (options.fileSessionState.mode === "rich" || canEditSource),
      inline: sourceFormats?.inline ?? (isSourceMode() ? NO_INLINE_FORMATS : inlineFormatController.getActiveInlineFormats()),
      link: linkController.isActive(),
      markTag: options.fileSessionState.mode === "rich" ? markTagController.getActive() : null,
      reviewMode,
      headChanges: changes.runs,
      headAdded: changes.added,
      headRemoved: changes.removed,
      showGitMarkers: !diffGutter.hidden,
      showHeadChanges,
      source: isSourceMode(),
    };
    const key = JSON.stringify(next);
    if (key === toolbarStateKey) {
      return;
    }

    toolbarStateKey = key;
    toolbarState = next;
    for (const listener of toolbarListeners) listener();
  }

  function getToolbarState() {
    return toolbarState!;
  }

  function refreshInlineToolbars() {
    updateRevisionHoverToolbar();
    refreshToolbarState();
  }

  function refreshEditorChrome() {
    refreshInlineToolbars();
    updateCustomCaret();
    linkController.refresh();
  }

  function renderDiffGutter() {
    diffGutter.replaceChildren();

    // Diffing the document against HEAD is quadratic in its rows; a hidden gutter skips it until shown.
    if (diffGutter.hidden || !options.sessionState.currentPath || options.fileSessionState.mode !== "rich") {
      return;
    }

    const editorShell = diffGutter.parentElement;
    if (!editorShell) {
      return;
    }

    const currentRows = flattenMarkdownDiffRows(options.fileSessionState.currentContent);
    const headRows = flattenMarkdownDiffRows(options.fileSessionState.headContent);
    const { currentMarkerRuns, deletedPlacements } = diffRowsAgainstHead(headRows, currentRows);

    if (!currentMarkerRuns.length && !deletedPlacements.length) {
      return;
    }

    const anchorMetrics = new Map<string, DiffAnchorMetrics>();
    const anchorElements = new Map<string, HTMLElement>();
    for (const anchor of flattenLiveDiffAnchors(editor)) {
      const metrics = getAnchorMetrics(anchor.element, editorShell);
      if (metrics === null) {
        continue;
      }

      anchorMetrics.set(anchor.path, metrics);
      anchorElements.set(anchor.path, anchor.element);
    }

    const markers: Array<{ bottom?: number; left?: number; symbol: DiffMarkerSymbol; top: number }> = [];
    const rowsSplit = editor.hasAttribute("data-suggest-split");
    const gutterRect = diffGutter.getBoundingClientRect();
    /** A suggestion row's blocks sit outside the text column; their markers sit in the gap before the suggested column. */
    const rowOf = (path: string) => {
      let element: HTMLElement | null = anchorElements.get(path) ?? null;
      while (element && element.parentElement !== editor) element = element.parentElement;
      return rowsSplit && element ? { element, id: getSuggestionId(element) } : null;
    };

    for (const run of currentMarkerRuns) {
      const segments: Array<{ id: string | null; left?: number; paths: string[] }> = [];
      for (const path of run.paths) {
        const row = rowOf(path);
        const id = row?.id ?? null;
        const last = segments.at(-1);
        if (last && last.id === id) {
          last.paths.push(path);
          continue;
        }
        const left = id !== null && row
          ? row.element.getBoundingClientRect().left - gutterRect.left - SUGGESTION_ROW_GUTTER_INSET_PX
          : undefined;
        segments.push({ id, left, paths: [path] });
      }

      for (const segment of segments) {
        const runMetrics = segment.paths
          .map((path) => anchorMetrics.get(path))
          .filter((metrics): metrics is DiffAnchorMetrics => Boolean(metrics));
        const firstMetrics = runMetrics[0];
        const lastMetrics = runMetrics[runMetrics.length - 1];
        if (!firstMetrics || !lastMetrics) {
          continue;
        }

        markers.push({
          bottom: runMetrics.length > 1 ? lastMetrics.center : undefined,
          left: segment.left,
          symbol: run.symbol,
          top: firstMetrics.center,
        });
      }
    }

    const lineHeight = getEditorLineHeight(editor);
    for (const placement of deletedPlacements) {
      markers.push({
        symbol: "-",
        top: resolveDeletedMarkerTop(placement, anchorMetrics, lineHeight),
      });
    }

    markers
      .sort((left, right) => left.top - right.top)
      .forEach(({ bottom, left, symbol, top }) => {
        const marker = createDiffMarker(symbol, top, bottom);
        if (left !== undefined) marker.style.left = `${left}px`;
        diffGutter.append(marker);
      });
  }

  function scheduleDiffGutterRefresh() {
    lifecycle.scheduleAnimationFrame("editor-diff-gutter-refresh", () => {
      renderDiffGutter();
    });
  }

  function normalizeEditorMarkup(root: ParentNode = editor) {
    migrateLegacyCommentMarkup(root);
    replaceTag(root, "b", "strong");
    replaceTag(root, "i", "em");
    replaceTag(root, "strike", "del");
    replaceTag(root, "s", "del");
    unwrapTransparentSpans(root);
    normalizeDivBlocks(root);
    normalizeCodeBlocks(root);
    normalizeTables(root);
    normalizeRootInlineBlocks(root);
    syncStructuredBlockStyles(root);
    (root as Node).normalize();
  }

  // Saving reads HEAD changes as the plain blocks they show, so the file and the save guard never see them as markup.
  const saveGuard = new SaveGuardInspector({
    canonicalizeMarkup: (root) => syncStructuredBlockStyles(root),
    editorRoot: editor,
    isInlineRunContainer: (element) => isInlineRunContainer(editor, element),
    normalizeMarkup: (root) => {
      stripHeadSuggestions(root);
      normalizeEditorMarkup(root);
    },
  });

  function inspectRichDocument() {
    return saveGuard.inspect(markdownStyle);
  }

  function normalizeDetachedMarkup(root: ParentNode) {
    normalizeEditorMarkup(root);
    syncStructuredBlockStyles(root);
    normalizeEditorMarkup(root);
  }

  function serializeBlocks(blocks: readonly Element[]) {
    return serializeBlocksToMarkdown(blocks, {
      isInlineRunContainer: (element) => isInlineRunContainer(editor, element),
      normalizeMarkup: normalizeDetachedMarkup,
      style: markdownStyle,
    });
  }

  function syncSaveIssueLogging(issue: SaveGuardIssue | null, trigger: string, force = false) {
    if (!issue) {
      lastLoggedSaveIssue = null;
      return;
    }

    if (!force && isSameSaveGuardIssue(lastLoggedSaveIssue, issue)) {
      return;
    }

    logSaveGuardIssue(issue, options.sessionState.currentPath, trigger);
    lastLoggedSaveIssue = { ...issue };
  }

  function inspectDraft() {
    if (!options.sessionState.currentPath) {
      lastLoggedSaveIssue = null;
      return { content: "", issue: null };
    }

    if (isSourceMode()) {
      lastLoggedSaveIssue = null;
      return inspectDraftContent({
        mode: options.fileSessionState.mode,
        plainTextContent: sourceController.read(),
      });
    }

    const richInspection = inspectRichDocument();
    syncSaveIssueLogging(richInspection.issue, "markup mismatch detected while editing");
    return inspectDraftContent({
      mode: options.fileSessionState.mode,
      plainTextContent: "",
      richInspection,
    });
  }

  function syncStructuredBlockStyles(root: ParentNode = editor) {
    migrateLegacyCommentMarkup(root);
    syncStructuredBlockDomStyles(root, {
      canonicalizeInlineRunContainers: canonicalizeAllInlineRunContainers,
      removeEmptyInlineFormattingArtifacts: inlineFormatController.removeEmptyInlineFormattingArtifacts,
    });
  }

  function renderMarkdownFragment(markdown: string) {
    const fragmentRoot = document.createElement("div");
    fragmentRoot.innerHTML = renderMarkdownToHtml(markdown);
    normalizeEditorMarkup(fragmentRoot);
    return fragmentRoot;
  }

  const isRichMode = () => Boolean(options.sessionState.currentPath) && options.fileSessionState.mode === "rich";
  const suggestionController = WorkbenchSuggestionController({
    editor,
    getReviewMode: () => reviewMode,
    showsHeadChanges: () => showHeadChanges,
    highlights,
    isRichMode,
    layer: reviewLayer,
    onLayoutChanged: () => {
      commentController.scheduleRefresh();
      codeBlockController.scheduleRefresh();
      tableController.scheduleRefresh();
      linkController.scheduleRefresh();
      scheduleDiffGutterRefresh();
    },
    // Undo and redo cover both columns; other editor shortcuts stay off the original so it keeps editor markup.
    onOriginalKeyDown: (event) => {
      const command = matchEditorCommand(event);
      if (command === "undo" || command === "redo" || command === "save") options.handleEditorKeyDown(event);
      else if (command) event.preventDefault();
    },
    renderMarkdown: renderMarkdownFragment,
    runStructuralMutation: (mutate, hooks) => {
      runStructuralMutation(mutate, hooks);
    },
    scheduleFrame: (callback) => {
      lifecycle.scheduleAnimationFrame("editor-suggestion-refresh", callback);
    },
    serializeBlocks,
  });
  const commentController = WorkbenchCommentController({
    container: editorShell ?? editor,
    editor,
    getInlineRunContainer: (node) => options.controllerOptions.inlineFormat.getInlineRunContainer(node),
    getObstacles: () => suggestionController.getRows(),
    highlights,
    isRichMode,
    runStructuralMutation: (mutate) => {
      runStructuralMutation(mutate);
    },
    scheduleFrame: (callback) => {
      lifecycle.scheduleAnimationFrame("editor-comment-refresh", callback);
    },
  });

  const linkController = WorkbenchLinkController({
    cancel: (id) => lifecycle.cancel(id),
    container: editorShell ?? editor,
    editor,
    getEditorHasFocus: options.getEditorHasFocus,
    highlights,
    isEditable: () => editor.getAttribute("contenteditable") === "true",
    isRichMode,
    prepareForEdit: () => suggestionController.prepareForEdit(),
    runStructuralMutation: (mutate, hooks) => {
      runStructuralMutation(mutate, hooks);
    },
    schedule: (id, delayMs, callback) => lifecycle.scheduleOnce(id, delayMs, callback),
    scheduleFrame: (callback) => {
      lifecycle.scheduleAnimationFrame("editor-link-refresh", callback);
    },
  });

  const markTagController = WorkbenchMarkTagController({
    editor,
    runStructuralMutation: (mutate, hooks) => {
      runStructuralMutation(mutate, hooks);
    },
  });

  const codeBlockController = WorkbenchCodeBlockController({
    container: editorShell ?? editor,
    editor,
    isRichMode,
    runStructuralMutation: (mutate) => {
      runStructuralMutation(mutate);
    },
    scheduleFrame: (callback) => {
      lifecycle.scheduleAnimationFrame("editor-code-block-refresh", callback);
    },
  });

  function scheduleReviewRefresh() {
    suggestionController.scheduleRefresh();
    commentController.scheduleRefresh();
    codeBlockController.scheduleRefresh();
    tableController.scheduleRefresh();
    linkController.scheduleRefresh();
  }

  /**
   * Lay out suggestion rows, gutter markers, comment cards and code block headers before the next paint. After the
   * whole document is rendered again (undo, redo, reset), waiting a frame would paint it unsplit first and then jump.
   */
  function refreshReviewLayoutNow() {
    suggestionController.refresh();
    renderDiffGutter();
    commentController.refresh();
    codeBlockController.refresh();
    tableController.refresh();
    linkController.refresh();
  }

  function setShowGitMarkers(show: boolean) {
    diffGutter.hidden = !show;
    if (show) scheduleDiffGutterRefresh();
    refreshToolbarState();
  }

  /** The rich rendering of `content`, its changes since HEAD as HEAD suggestions while those show. */
  function renderRichHtml(content: string) {
    const head = options.fileSessionState.headContent;
    return showHeadChanges && head !== null && head !== content
      ? markdownToHtmlAgainstHead(content, head)
      : renderMarkdownToHtml(content);
  }

  /** Re-render the document as it reads now, HEAD changes shown or folded back into plain blocks. */
  function setShowHeadChanges(show: boolean) {
    if (show === showHeadChanges) return;
    const content = isRichMode() ? inspectDraft().content : null;
    showHeadChanges = show;
    if (content !== null) rerenderRich(content);
    refreshToolbarState();
  }

  function rerenderRich(content: string) {
    const scrollTop = editor.scrollTop;
    documentAdapter.renderDocument(content, "rich");
    editor.scrollTop = scrollTop;
  }

  function setReviewMode(mode: ReviewMode) {
    reviewMode = mode;
    editor.dataset.reviewMode = mode;
    refreshToolbarState();
  }

  const documentAdapter: EditorDocumentAdapter = {
    appendMarkdownFragment: (markdown) => {
      if (!markdown.trim()) {
        return;
      }

      lastLoggedSaveIssue = null;
      const selectionSnapshot = options.getEditorHasFocus() ? captureCurrentSelection() : null;
      const fragmentRoot = renderMarkdownFragment(markdown);
      while (fragmentRoot.firstChild) {
        editor.append(fragmentRoot.firstChild);
      }
      syncStructuredBlockStyles();
      if (selectionSnapshot) {
        restoreSelection(selectionSnapshot);
      }
    },
    captureSelection: captureCurrentSelection,
    inspectDraft,
    inspectRichDocument,
    isFocused: () => options.getEditorHasFocus(),
    logBlockedSaveIssue: (issue) => {
      syncSaveIssueLogging(issue, "save attempt blocked by markup mismatch", true);
    },
    readRenderedState: (mode) => mode === "rich"
      ? editor.innerHTML
      : sourceController.read(),
    refreshStatusMessage,
    renderDocument: (content, mode, renderOptions = {}) => {
      lastLoggedSaveIssue = null;
      tableController.reset();
      markdownStyle = detectMarkdownStyle(content);
      if (mode === "rich") {
        editor.innerHTML = renderOptions.renderedState ?? renderRichHtml(content);
        sourceController.render("");
      } else {
        editor.replaceChildren();
        sourceController.render(renderOptions.renderedState ?? content);
      }

      syncStructuredBlockStyles();
      editor.scrollTop = 0;
      refreshReviewLayoutNow();
    },
    restoreSelection,
    scheduleDiffGutterRefresh,
    setEditable: (editable) => {
      editor.setAttribute("contenteditable", editable ? "true" : "false");
      sourceController.setEditable(editable);
    },
    captureCaretAnchor: () => isSourceMode() ? sourceController.captureAnchor() : captureRichCaretAnchor(editor),
    restoreCaretAnchor: (anchor) => {
      if (isSourceMode()) {
        sourceController.restoreAnchor(anchor);
        return;
      }
      placeRichCaretAtAnchor(anchor);
    },
  };

  function placeRichCaretAtAnchor(anchor: CaretAnchor | null) {
    const point = anchor ? findRichAnchorPoint(editor, anchor) : null;
    editor.focus({ preventScroll: true });
    if (!point) {
      restoreEditorSelection(editor, null);
      return;
    }
    const range = document.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const block = point.node instanceof Element ? point.node : point.node.parentElement;
    block?.scrollIntoView?.({ block: "center" });
  }

  function scheduleEditorChromeRefresh() {
    lifecycle.scheduleAnimationFrame("editor-chrome-refresh", () => {
      refreshEditorChrome();
    });
  }

  function scheduleCustomCaretRefresh() {
    lifecycle.scheduleAnimationFrame("editor-custom-caret-refresh", () => {
      refreshEditorChrome();
    });
  }

  function handleListStructureKeyDown(event: KeyboardEvent) {
    if (!options.sessionState.currentPath || options.fileSessionState.mode !== "rich") {
      return false;
    }

    return listStructureController.handleListStructureKeyDown(event);
  }

  function handleRichInput(event: Event) {
    if (!options.sessionState.currentPath) {
      return {
        commentCaretMarker: null,
        transformedBlock: null,
        transformedListItem: null,
      };
    }

    const result = richInputController.handleRichInput(event);
    if (!result.transformedBlock && !result.transformedListItem) linkController.handleInput(event);
    return result;
  }

  function applyFormatCommand(command: FormatCommand) {
    prepareEditorForToolbarAction();
    suggestionController.prepareForEdit();
    formatCommandController.applyFormatCommand(command);
    clearToolbarInteraction();
  }

  function startCommentDraft() {
    prepareEditorForToolbarAction();
    clearToolbarInteraction();
    return commentController.startDraft();
  }

  function startLinkDraft() {
    prepareEditorForToolbarAction();
    clearToolbarInteraction();
    return linkController.startDraft();
  }

  /** Mark tags annotate review, so they apply only while suggesting in rich mode. */
  function tagSelection(name: string) {
    return isRichMode() && reviewMode === "suggest" && editor.getAttribute("contenteditable") === "true"
      && markTagController.apply(name);
  }

  /** The toolbar menu acts on the selection its press preserved. */
  function applyMarkTag(name: string) {
    prepareEditorForToolbarAction();
    clearToolbarInteraction();
    return tagSelection(name);
  }

  /**
   * The keyboard acts on the live selection; a toolbar press left preserved by a menu closed without choosing must not
   * pull the caret back. An unassigned digit keeps its default, which types a symbol with Option on Apple layouts.
   */
  function handleMarkTagKeyDown(event: KeyboardEvent) {
    const position = matchMarkTagPosition(event);
    const tag = position === null ? undefined : markTags[position];
    if (!tag || event.isComposing || reviewMode !== "suggest" || !isRichMode()) return false;
    event.preventDefault();
    preservedToolbarSelection = null;
    tagSelection(tag.name);
    return true;
  }

  function clearPendingInlineFormats() {
    inlineFormatController.clearPendingInlineFormats();
  }

  function captureToolbarSelection() {
    preservedToolbarSelection = captureCurrentSelection();
  }

  /** Touch toolbar presses can move focus off the editor; restore the selection the press began with. */
  function prepareEditorForToolbarAction() {
    if (preservedToolbarSelection) {
      restoreSelection(preservedToolbarSelection);
      preservedToolbarSelection = null;
      return;
    }

    (isSourceMode() ? source : editor).focus();
  }

  let mutationIsRunning = false;

  function createEditOperationContext(
    kind: EditOperationKind,
    overrides: Partial<Omit<EditOperationContext, "kind">> = {},
  ): EditOperationContext {
    return {
      kind,
      nextContent: null,
      nextSelection: null,
      previousContent: options.fileSessionState.currentContent,
      previousSelection: captureCurrentSelection(),
      recordHistory: kind !== "replay",
      refreshMode: kind === "input" ? "deferred" : "immediate",
      syncStructuredStyles: kind !== "replay",
      updateHistorySelection: kind === "replay",
      ...overrides,
    };
  }

  function runEditorMutation(
    context: EditOperationContext,
    mutate: () => void,
    hooks: EditOperationHooks = {},
  ) {
    if (mutationIsRunning) {
      throw new Error("Nested editor mutations are not supported.");
    }

    mutationIsRunning = true;
    try {
      mutate();

      if (context.syncStructuredStyles && !isSourceMode()) {
        syncStructuredBlockStyles();
      }

      if (context.kind === "input" && options.fileSessionState.mode === "rich") {
        normalizeRichInputBlocksOutsideSelection();
      }

      hooks.afterDomMutation?.();

      options.mutationRuntime.inspectCurrentDraft();
      context.nextContent = options.fileSessionState.currentContent;

      if (context.nextSelection !== null || context.kind === "replay") {
        restoreSelection(context.nextSelection);
      }

      hooks.afterSelectionRestore?.();

      const currentSelection = captureCurrentSelection();
      if (context.recordHistory) {
        options.mutationRuntime.recordEditHistory(context.previousContent, context.nextContent, currentSelection);
      }

      if (context.updateHistorySelection) {
        options.mutationRuntime.updateHistorySelection(currentSelection);
      }

      options.mutationRuntime.storeInspectedDraftBuffer();
      scheduleDiffGutterRefresh();
      scheduleReviewRefresh();
      refreshStatusMessage();

      if (context.refreshMode === "deferred") {
        scheduleEditorChromeRefresh();
        return;
      }

      refreshEditorChrome();
    } catch (error) {
      console.error(`Workbench ${context.kind} mutation failed.`, {
        nextContent: context.nextContent,
        nextSelection: context.nextSelection,
        previousContent: context.previousContent,
        previousSelection: context.previousSelection,
      }, error);
      throw error;
    } finally {
      mutationIsRunning = false;
    }
  }

  function runInputMutation(mutate: () => void, hooks: EditOperationHooks = {}) {
    runEditorMutation(createEditOperationContext("input"), mutate, hooks);
  }

  function runStructuralMutation(mutate: () => void, hooks: EditOperationHooks = {}) {
    runEditorMutation(createEditOperationContext("structural"), mutate, hooks);
  }

  function runHistoryReplay(request: EditHistoryReplayRequest) {
    runEditorMutation(createEditOperationContext("replay", {
      nextSelection: request.selection,
      syncStructuredStyles: true,
    }), () => {
      clearPendingInlineFormats();
      tableController.reset();
      if (isSourceMode()) {
        sourceController.render(request.content);
      } else {
        editor.innerHTML = renderMarkdownToHtml(request.content);
      }
    });
    refreshReviewLayoutNow();
  }

  function applySourceCommand(command: FormatCommand | "comment" | "link") {
    if (!isSourceMode()) return;
    prepareEditorForToolbarAction();
    sourceController.applyCommand(command);
    clearToolbarInteraction();
  }

  function handlePendingInlineBeforeInput(event: InputEvent) {
    return inlineFormatController.handlePendingInlineBeforeInput(event);
  }

  function handlePendingInlineSelectionChange() {
    inlineFormatController.handleSelectionChange();
  }

  function maybeClearPendingInlineFormatsForKey(event: KeyboardEvent) {
    inlineFormatController.maybeClearPendingInlineFormatsForKey(event);
  }

  function normalizeRichInputBlocksOutsideSelection() {
    const result = richInputController.normalizeBlocksOutsideSelection();
    if (result.normalizedBlockCount > 0) {
      syncStructuredBlockStyles();
    }
  }

  function canonicalizeAllInlineRunContainers(root: ParentNode) {
    inlineFormatController.canonicalizeAllInlineRunContainers(root);
  }

  function getCaretInlineContext(range: Range) {
    return inlineFormatController.getCaretInlineContext(range);
  }

  function getSelectedRevisionToolbarContext() {
    return revisionHoverController.getSelectedRevisionToolbarContext();
  }

  function isPointerNearRevisionHoverUi(clientX: number, clientY: number) {
    return revisionHoverController.isPointerNearRevisionHoverUi(clientX, clientY);
  }

  function setHoveredRevisionNode(node: HTMLElement | null) {
    revisionHoverController.setHoveredRevisionNode(node);
  }

  function updateRevisionHoverToolbar() {
    revisionHoverController.updateRevisionHoverToolbar();
  }

  function applyHoveredRevisionAction(action: "accept" | "reject") {
    revisionHoverController.applyHoveredRevisionAction(action);
  }

  function hideDialog(dialog: HTMLDivElement) {
    dialog.hidden = true;
  }

  function showDialog(dialog: HTMLDivElement, focusTarget?: HTMLElement | null) {
    dialogs.forEach((currentDialog) => {
      if (currentDialog !== dialog) {
        hideDialog(currentDialog);
      }
    });

    dialog.hidden = false;
    if (focusTarget) {
      lifecycle.scheduleAnimationFrame("editor-dialog-focus", () => {
        focusTarget.focus();
      });
    }
  }

  function hideSaveConflictDialog() {
    hideDialog(dialogSurface.saveConflict.dialog);
  }

  function showSaveConflict(conflict: SaveConflictPayload) {
    dialogSurface.saveConflict.summary.textContent = "Reload from disk to discard your unsaved editor state, or overwrite anyway to write what is currently in the editor.";
    dialogSurface.saveConflict.expected.textContent = `Expected ${conflict.expectedUpdatedAt}`;
    dialogSurface.saveConflict.actual.textContent = `Disk now has ${conflict.actualUpdatedAt}`;
    showDialog(dialogSurface.saveConflict.dialog, dialogSurface.saveConflict.keepEditing);
    emit();
  }

  function changeFontSize(delta: number) {
    const nextFontSize = Math.min(
      MAX_EDITOR_FONT_SIZE,
      Math.max(MIN_EDITOR_FONT_SIZE, Number((state.fontSize + delta).toFixed(2))),
    );
    setFontSize(nextFontSize);
  }

  function setFontSize(fontSize: number, _setOptions: { persist?: boolean } = {}) {
    const nextFontSize = Math.min(
      MAX_EDITOR_FONT_SIZE,
      Math.max(MIN_EDITOR_FONT_SIZE, Number(fontSize.toFixed(2))),
    );
    if (nextFontSize === state.fontSize) {
      return;
    }

    state.fontSize = nextFontSize;
    applyEditorFontSize();
    emit();
  }

  const preserveToolbarSelection = (event: Event) => {
    scheduleToolbarInteractionReset();
    captureToolbarSelection();

    if (typeof PointerEvent !== "undefined" && event instanceof PointerEvent) {
      if (event.pointerType !== "mouse") {
        lastNonMouseToolbarInteractionAt = Date.now();
        return;
      }

      event.preventDefault();
      return;
    }

    if (event.type === "touchstart") {
      lastNonMouseToolbarInteractionAt = Date.now();
      return;
    }

    if (
      event instanceof MouseEvent
      && Date.now() - lastNonMouseToolbarInteractionAt < TOOLBAR_TOUCH_MOUSE_COMPAT_WINDOW_MS
    ) {
      return;
    }

    if (event instanceof MouseEvent) {
      event.preventDefault();
    }
  };

  function getEventTargetElement(target: EventTarget | null) {
    if (target instanceof Element) {
      return target;
    }

    return target instanceof Node ? target.parentElement : null;
  }

  function isSelectionInsideEditor() {
    const selection = window.getSelection();
    return Boolean(
      selection?.rangeCount
        && selection.anchorNode
        && selection.focusNode
        && editor.contains(selection.anchorNode)
        && editor.contains(selection.focusNode),
    );
  }

  function isEventInsideEditorSurface(event: Event) {
    const target = getEventTargetElement(event.target);
    return Boolean(target && (
      editor.contains(target)
        || reviewLayer.contains(target)
        || toolbars.revisionHover.contains(target)
    ));
  }

  const NON_EDITING_KEYS = new Set([
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown",
    "Shift", "Control", "Alt", "Meta", "CapsLock", "Escape", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  ]);
  const NON_EDITING_SHORTCUTS = new Set(["a", "c", "f", "k", "s", "y", "z"]);

  /**
   * The suggestion controller tags the blocks a keystroke is about to change, before its default action runs. A key that ends up
   * changing nothing leaves an unchanged group, which the next review refresh untags.
   */
  function prepareForEditKey(event: KeyboardEvent) {
    const isShortcut = event.ctrlKey || event.metaKey;
    if (NON_EDITING_KEYS.has(event.key)) {
      return;
    }
    if (isShortcut && !event.shiftKey && !event.altKey && NON_EDITING_SHORTCUTS.has(event.key.toLowerCase())) {
      return;
    }
    suggestionController.prepareForEdit();
    suggestionController.scheduleRefresh();
  }

  function edgeLeaf(node: Node, direction: -1 | 1): Node {
    let current = node;
    while (current instanceof HTMLElement && !isCommentThreadElement(current) && current.firstChild) {
      current = direction < 0 ? current.lastChild! : current.firstChild;
    }
    return current;
  }

  /** The node a collapsed caret would delete into, within its inline run. */
  function nodeBesideCaret(range: Range, direction: -1 | 1) {
    const { startContainer: container, startOffset: offset } = range;
    if (container instanceof Text) {
      if (direction < 0 ? offset > 0 : offset < container.length) return null;
    } else {
      const child = container.childNodes[direction < 0 ? offset - 1 : offset];
      if (child) return edgeLeaf(child, direction);
    }

    for (let current: Node | null = container; current && current !== editor; current = current.parentNode) {
      if (current instanceof HTMLElement && isInlineRunContainer(editor, current)) {
        // A block-level thread between two blocks sits where a join would happen.
        const neighbour = current.parentNode === editor ? (direction < 0 ? current.previousSibling : current.nextSibling) : null;
        return isCommentThreadElement(neighbour) ? neighbour : null;
      }
      const sibling = direction < 0 ? current.previousSibling : current.nextSibling;
      if (sibling) return edgeLeaf(sibling, direction);
    }
    return null;
  }

  /**
   * Deleting into a comment thread steps over it instead: threads are removed by resolving them, never by a stray
   * Backspace beside the words they discuss.
   */
  function stepOverCommentThread(event: InputEvent) {
    const direction = event.inputType === "deleteContentBackward" ? -1 : event.inputType === "deleteContentForward" ? 1 : 0;
    const selection = window.getSelection();
    if (!direction || !selection?.rangeCount || !selection.isCollapsed) return false;

    const thread = nodeBesideCaret(selection.getRangeAt(0), direction);
    if (!isCommentThreadElement(thread)) return false;

    event.preventDefault();
    const range = document.createRange();
    if (getCommentThreadKind(thread as HTMLElement) === "block") {
      const step = (node: Node) => direction < 0 ? node.previousSibling : node.nextSibling;
      let beyond = step(thread!);
      while (beyond && (beyond instanceof HTMLBRElement || isCommentThreadElement(beyond))) beyond = step(beyond);
      if (!beyond) return true;
      range.selectNodeContents(beyond);
      range.collapse(direction > 0);
    } else {
      if (direction < 0) range.setStartBefore(thread!);
      else range.setStartAfter(thread!);
      range.collapse(true);
    }
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  function beginToolbarInteraction(event: Event) {
    preserveToolbarSelection(event);
  }

  dialogSurface.saveConflict.keepEditing.addEventListener("click", () => {
    hideSaveConflictDialog();
    editor.focus();
  }, { signal });

  dialogSurface.saveConflict.reload.addEventListener("click", () => {
    hideSaveConflictDialog();
    void options.handleReloadConflict();
  }, { signal });

  dialogSurface.saveConflict.overwrite.addEventListener("click", () => {
    hideSaveConflictDialog();
    void options.handleOverwriteConflict();
  }, { signal });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && options.closeActiveDialog()) {
      return;
    }

    // The editor runs its own shortcuts; this saves from the panel's other fields (comments, suggestion originals).
    if (event.defaultPrevented || matchEditorCommand(event) !== "save") {
      return;
    }

    if (!(editorShell ?? editor).contains(document.activeElement)) {
      return;
    }

    event.preventDefault();
    void options.handleSaveCurrentFile();
  }, { signal });

  editor.addEventListener("input", (event) => {
    options.handleEditorInput(event);
  }, { signal });

  editor.addEventListener("beforeinput", (event) => {
    if (event instanceof InputEvent) {
      if (stepOverCommentThread(event)) {
        return;
      }
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") {
        suggestionController.prepareForEdit();
      }
      if (isRichMode() && (tableController.handleBeforeInput(event) || blockStructureController.handleBeforeInput(event))) {
        return;
      }
      options.handleEditorBeforeInput(event);
      if (!event.defaultPrevented && isRichMode()) linkController.handleBeforeInput(event);
    }
  }, { signal });

  editor.addEventListener("keydown", (event) => {
    // Tagging annotates, so its chord must not make the caret's block a suggestion first.
    if (handleMarkTagKeyDown(event)) return;
    prepareForEditKey(event);
    if (isRichMode() && (tableController.handleKeyDown(event) || blockStructureController.handleKeyDown(event))) {
      return;
    }
    options.handleEditorKeyDown(event);
  }, { signal });

  editor.addEventListener("paste", (event) => {
    if (tableController.handleClipboard(event)) return;
    options.handleEditorPaste?.(event);
  }, { signal });

  for (const type of ["copy", "cut"] as const) {
    editor.addEventListener(type, (event) => {
      tableController.handleClipboard(event);
    }, { signal });
  }

  editor.addEventListener("contextmenu", (event) => {
    tableController.handleContextMenu(event);
  }, { signal });

  document.addEventListener("selectionchange", () => {
    // Pruning lands before history learns the new selection, so its frame's "before" is still in what it removes.
    tableController.beforeSelectionChange();
    if (!isSelectionInsideEditor()) {
      scheduleEditorChromeRefresh();
      return;
    }

    options.handleSelectionChange();
    tableController.afterSelectionChange();
    commentController.syncActiveFromSelection();
  }, { signal });

  document.addEventListener("touchend", () => {
    scheduleEditorChromeRefresh();
  }, { signal, passive: true });

  document.addEventListener("pointerup", () => {
    tableController.handlePointerUp();
    scheduleEditorChromeRefresh();
  }, { signal });

  editor.addEventListener("focus", () => {
    options.handleEditorFocus();
  }, { signal });

  editor.addEventListener("blur", () => {
    options.handleEditorBlur();
  }, { signal });

  editor.addEventListener("compositionstart", () => {
    options.handleCompositionStart();
  }, { signal });

  editor.addEventListener("compositionend", () => {
    options.handleCompositionEnd();
    scheduleCustomCaretRefresh();
  }, { signal });

  for (const dialog of dialogs) {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) {
        hideDialog(dialog);
      }
    }, { signal });
  }

  toolbars.revisionHover.addEventListener("mousedown", preserveToolbarSelection, { signal });
  toolbars.revisionHover.addEventListener("pointerdown", preserveToolbarSelection, { signal });
  toolbars.revisionHover.addEventListener("touchstart", preserveToolbarSelection, { signal, passive: false });

  toolbars.revisionAccept.addEventListener("click", () => {
    prepareEditorForToolbarAction();
    applyHoveredRevisionAction("accept");
    clearToolbarInteraction();
  }, { signal });

  toolbars.revisionReject.addEventListener("click", () => {
    prepareEditorForToolbarAction();
    applyHoveredRevisionAction("reject");
    clearToolbarInteraction();
  }, { signal });

  editor.addEventListener("click", (event) => {
    if (linkController.handleClick(event)) return;
    options.handleEditorClick(event);
  }, { signal });

  editor.addEventListener("pointerleave", () => {
    commentController.setHovered(null);
    linkController.syncHoverFromPointer(null);
  }, { signal });

  editor.addEventListener("pointerdown", (event) => {
    preservedToolbarSelection = null;
    tableController.handlePointerDown(event);
    options.handleEditorPointerDown();
  }, { signal });

  document.addEventListener("pointermove", (event) => {
    if (!isEventInsideEditorSurface(event)) {
      return;
    }

    tableController.handlePointerMove(event);
    options.handlePointerMove(event);
  }, { signal });

  // Reflow without an edit (disclosure toggles, late images and fonts) still moves gutter markers, rows and cards.
  // The editor's own box can keep its size through these (it fills the pane), so its resizes are no signal.
  for (const type of ["toggle", "load"]) {
    editor.addEventListener(type, () => {
      options.handleViewportChanged();
    }, { capture: true, signal });
  }
  document.fonts?.addEventListener("loadingdone", () => {
    options.handleViewportChanged();
  }, { signal });

  window.addEventListener("resize", () => {
    options.handleViewportChanged();
  }, { signal });

  // The editor scrolls inside its pane, whose scroll events never bubble; capture sees any scroller holding it.
  window.addEventListener("scroll", (event) => {
    if (event.target instanceof Node && event.target !== document && !event.target.contains(editor)) {
      return;
    }
    options.handleViewportChanged();
  }, { capture: true, signal });

  window.visualViewport?.addEventListener("resize", () => {
    options.handleViewportChanged();
  }, { signal });

  window.visualViewport?.addEventListener("scroll", () => {
    options.handleViewportChanged();
  }, { signal });

  window.addEventListener("beforeunload", (event) => {
    if (!options.shouldBlockBeforeUnload()) {
      return;
    }

    event.preventDefault();
    event.returnValue = "";
  }, { signal });

  const unsubscribeSessionState = options.sessionState.subscribe((snapshot) => {
    const previousSnapshot = previousSessionSnapshot;
    previousSessionSnapshot = snapshot;

    if (
      previousSnapshot.currentPath === snapshot.currentPath
      && previousSnapshot.currentThreadId === snapshot.currentThreadId
    ) {
      return;
    }

    syncEditorLabel();
    refreshStatusMessage();
    refreshToolbarState();
    scheduleDiffGutterRefresh();
  });
  lifecycle.addUnsubscribe(unsubscribeSessionState);

  const unsubscribeFileSessionState = options.fileSessionState.subscribe((snapshot) => {
    const previousSnapshot = previousFileSnapshot;
    previousFileSnapshot = snapshot;

    if (previousSnapshot.mode !== snapshot.mode) {
      // A toolbar press's saved selection belongs to the view it was made in.
      preservedToolbarSelection = null;
      syncEditorModePresentation();
      refreshToolbarState();
      scheduleReviewRefresh();
    }

    if (
      previousSnapshot.mode !== snapshot.mode
      || previousSnapshot.currentContent !== snapshot.currentContent
      || previousSnapshot.headContent !== snapshot.headContent
    ) {
      scheduleDiffGutterRefresh();
    }

    if (showHeadChanges && previousSnapshot.headContent !== snapshot.headContent && isRichMode()) {
      rerenderRich(inspectDraft().content);
    }

    if (
      previousSnapshot.dirty !== snapshot.dirty
      || previousSnapshot.mode !== snapshot.mode
      || previousSnapshot.pendingWriteConflict !== snapshot.pendingWriteConflict
      || previousSnapshot.saveIssue !== snapshot.saveIssue
    ) {
      refreshStatusMessage();
    }
  });
  lifecycle.addUnsubscribe(unsubscribeFileSessionState);

  applyEditorFontSize();
  syncEditorModePresentation();
  syncEditorLabel();
  statusDisplay.statusLine.textContent = state.statusMessage;

  refreshToolbarState();

  return {
    applyFormatCommand,
    applyMarkTag,
    applyHoveredRevisionAction,
    applySourceCommand,
    beginToolbarInteraction,
    canonicalizeAllInlineRunContainers,
    changeFontSize,
    clearPendingInlineFormats,
    codeBlocks: codeBlockController,
    comments: commentController,
    tables: tableController,
    dispose: () => {
      listeners.clear();
      toolbarListeners.clear();
      highlights.clear();
      reviewLayer.replaceChildren();
      lifecycle.dispose();
    },
    getDocumentAdapter: () => documentAdapter,
    getCaretInlineContext,
    getSelectedRevisionToolbarContext,
    getSnapshot,
    getToolbarState,
    handlePendingInlineBeforeInput,
    handlePendingInlineSelectionChange,
    handleRichInput,
    handleListStructureKeyDown,
    hideSaveConflictDialog,
    links: linkController,
    isPointerNearRevisionHoverUi,
    maybeClearPendingInlineFormatsForKey,
    prepareForEdit: suggestionController.prepareForEdit,
    refreshToolbarState,
    scheduleReviewRefresh,
    setMarkTags: (tags) => {
      markTags = tags;
    },
    setReviewMode,
    setShowGitMarkers,
    setShowHeadChanges,
    sourceLines: sourceController.lines,
    setSuggestionLayout: suggestionController.setLayout,
    startCommentDraft,
    startLinkDraft,
    subscribeToolbarState: (listener) => {
      toolbarListeners.add(listener);
      return () => {
        toolbarListeners.delete(listener);
      };
    },
    normalizeRichInputBlocksOutsideSelection,
    refreshEditorChrome,
    refreshStatusMessage,
    runHistoryReplay,
    runInputMutation,
    runStructuralMutation,
    scheduleEditorChromeRefresh,
    scheduleDiffGutterRefresh,
    setHoveredRevisionNode,
    setFontSize,
    setStatusMessage,
    showSaveConflict,
    subscribe,
    syncStructuredBlockStyles,
    updateCustomCaret,
    updateRevisionHoverToolbar,
  };
}

export default WorkbenchEditorClient;
