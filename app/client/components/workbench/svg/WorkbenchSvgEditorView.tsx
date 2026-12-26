/*
 * Exports:
 * - default WorkbenchSvgEditorView: one SVG file as a live canvas beside its highlighted source, sharing selection, history, drafts,
 *   saves and Save as (always Save as for an unsaved new file). The shared Display button, a Diff toggle here, turns the diff
 *   against sealed on for both panes; each pane's View menu picks how it shows it: the canvas the previous drawing over or
 *   beside it, the source Unified or Split.
 *   Mount with `key={path}` so selection and the last valid preview belong to one file.
 */
"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { TextFileEditOptions } from "../../../workbench/file/TextFileDocumentController";
import textFileDocumentPort from "../../../workbench/file/text-file-document-port";
import useFileDocument from "../../../workbench/file/use-file-document";
import useTextFileDocument from "../../../workbench/file/use-text-file-document";
import useDiffPreference from "../../../workbench/git/diff-preference";
import { changeSummary } from "../../../workbench/file/line-diff";
import WorkbenchDisplayMenu from "../display/WorkbenchDisplayMenu";
import {
  buildSvgHighlights, SVG_SEGMENT_PALETTE, SVG_SELECTED_EMPHASIS_CLASS, SVG_SELECTED_SOURCE_CLASS, SVG_SELECTED_TINT_CLASS,
  type SvgSourceEmphasis,
} from "../../../workbench/svg/svg-highlights";
import { buildSvgPreview, readSvgViewBox } from "../../../workbench/svg/svg-preview-dom";
import { getSvgSegments, groupSvgSelection, svgElementSelectionKeys, SVG_SEGMENT_TAGS } from "../../../workbench/svg/svg-segments";
import { formatSvgSource } from "../../../workbench/svg/svg-source-edits";
import { findSvgElementAt, getSvgAttribute, parseSvgSource, type SvgSourceElement } from "../../../workbench/svg/svg-source";
import IconButton from "../../ui/IconButton";
import TooltipWarmSection from "../../ui/TooltipWarmSection";
import WorkbenchLineEditor, { type WorkbenchLineEditorPicking } from "../code/WorkbenchLineEditor";
import WorkbenchFileActions from "../file-actions/WorkbenchFileActions";
import WorkbenchSaveAsRow from "../file-actions/WorkbenchSaveAsRow";
import DraftResetButton from "../markdown-editor/DraftResetButton";
import { PilcrowIcon, ResetIcon, SquareAxisVerticalIcon, SquareTextIcon, WandSparklesIcon, WrapTextIcon } from "../workbench-icons";
import WorkbenchSvgCanvas, { type SvgCanvasAction, type SvgCanvasTool } from "./WorkbenchSvgCanvas";
import WorkbenchSvgToolbar, { type SvgViewOptions } from "./WorkbenchSvgToolbar";
import WorkbenchViewMenu from "../display/WorkbenchViewMenu";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import WorkbenchLoadingSpinner from "../WorkbenchLoadingSpinner";
import { tooltip } from "../../ui/tooltip-attributes";

const TYPING_COALESCE = { key: "typing", windowMs: 1000 };
const REAL_SIZES = [16, 24, 32, 48];
const DEFAULT_VIEW: SvgViewOptions = { colors: true, grid: true, guides: true, previous: "over", snap: "0.5" };
type DistributiveOmit<Value, Key extends PropertyKey> = Value extends unknown ? Omit<Value, Key> : never;

function describeSelection(elements: readonly SvgSourceElement[], selection: ReadonlySet<string>) {
  const grouped = groupSvgSelection(selection);
  if (!grouped.size) return null;
  if (grouped.size > 1) return `${grouped.size} shapes`;
  const [[index, segments]] = [...grouped];
  const element = elements[index];
  if (!element) return null;
  const id = getSvgAttribute(element, "id");
  const name = id ? `<${element.name}#${id}>` : `<${element.name}>`;
  const total = getSvgSegments(element).length;
  return segments && total > 1 && segments.size < total ? `${segments.size} of ${total} segments of ${name}` : name;
}

/** One isolated copy per size so ids and styles cannot collide; it inherits the app text colour as currentColor. */
function RealSizePreview({ root, size }: { root: SvgSourceElement; size: number }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    const preview = buildSvgPreview(window.document, root);
    preview.setAttribute("width", String(size));
    preview.setAttribute("height", String(size));
    preview.style.display = "block";
    shadow.replaceChildren(preview);
  }, [root, size]);
  return <span {...tooltip(`${size}px`, { ref: hostRef })} role="img" aria-label={`${size}px`} className="block text-text" style={{ width: size, height: size }} />;
}

/** HEAD's drawing, isolated like the real-size previews, filling its box at the canvas's fit. */
function HeadDrawing({ root, className = "" }: { root: SvgSourceElement; className?: string }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    const preview = buildSvgPreview(window.document, root);
    preview.setAttribute("width", "100%");
    preview.setAttribute("height", "100%");
    preview.style.display = "block";
    shadow.replaceChildren(preview);
  }, [root]);
  return <span ref={hostRef} role="img" aria-label="As sealed" className={`block text-text ${className}`} />;
}

function RealSizePreviews({ root }: { root: SvgSourceElement }) {
  return (
    <div aria-label="Real-size previews" className="flex items-end justify-center gap-5 py-1" role="group">
      {REAL_SIZES.map(size => <RealSizePreview key={size} root={root} size={size} />)}
    </div>
  );
}

export default function WorkbenchSvgEditorView({
  location,
  onDiscarded,
  onOpenCopy,
  path,
  picking,
  showChanges = false,
}: {
  location: ProjectLocationReference | null;
  /** The picked lines of the source's diff, by the line ids of its whole-file diff, which the composer's chips read. */
  picking?: WorkbenchLineEditorPicking;
  /** Open comparing the drawing with how it was last sealed. */
  showChanges?: boolean;
  /** An unsaved new file was discarded; leave this view. Without it, new files cannot be discarded here. */
  onDiscarded?: () => void;
  /** Show the copy Save as wrote in place of this file. Without it, Save as is not offered. */
  onOpenCopy?: (path: string) => void;
  path: string;
}) {
  const file = useFileDocument(location, path);
  const port = useMemo(() => file.document ? textFileDocumentPort(file.document) : null, [file.document]);
  const portError = location ? "" : "Choose a folder before opening an editor.";
  const { controller, state } = useTextFileDocument(port);
  const head = file.snapshot.data?.headContent ?? null;
  const headParsed = useMemo(() => head === null || head === state.content ? null : parseSvgSource(head), [head, state.content]);
  const headRoot = headParsed?.ok ? headParsed.root : null;
  const [preference, setPreference] = useDiffPreference();
  // One Diff for the file; each pane picks its own way to show it: the source Unified or Split, the canvas the previous
  // drawing over or beside itself.
  const [diffShown, setDiffShown] = useState(showChanges);
  const summary = useMemo(() => head === null || head === state.content ? null : changeSummary(head, state.content), [head, state.content]);
  const [view, setView] = useState<SvgViewOptions>(DEFAULT_VIEW);
  const sealedShown = headRoot === null || !diffShown ? "off" : view.previous;
  const parsed = useMemo(() => parseSvgSource(state.content), [state.content]);
  const lastValid = useRef<Extract<typeof parsed, { ok: true }> | null>(null);
  if (parsed.ok) lastValid.current = parsed;
  const shown = parsed.ok ? parsed : lastValid.current;
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
  const selectionOrigin = useRef<"canvas" | "source">("canvas");
  const [tool, setTool] = useState<SvgCanvasTool>("select");
  const [action, setAction] = useState<SvgCanvasAction | null>(null);
  const sourceRef = useRef<HTMLDivElement>(null);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const openSaveAs = onOpenCopy && state.status === "ready" ? () => setSaveAsOpen(true) : undefined;

  const segmentRanges = useMemo(() => {
    if (!parsed.ok) return [];
    let colorIndex = 0;
    return parsed.elements.flatMap(element => SVG_SEGMENT_TAGS.has(element.name) ? getSvgSegments(element).map(segment => ({
      segment, color: SVG_SEGMENT_PALETTE[colorIndex++ % SVG_SEGMENT_PALETTE.length]!.sourceClass,
    })) : []);
  }, [parsed]);

  const highlights = useMemo(() => {
    const emphases: SvgSourceEmphasis[] = [];
    if (view.colors) {
      for (const { segment, color } of segmentRanges) if (segment.range) emphases.push({ ...segment.range, className: color });
    }
    const selectedClass = view.colors ? SVG_SELECTED_EMPHASIS_CLASS : `${SVG_SELECTED_EMPHASIS_CLASS} ${SVG_SELECTED_TINT_CLASS}`;
    if (parsed.ok) {
      for (const [index, segments] of groupSvgSelection(selection)) {
        const element = parsed.elements[index];
        if (!element) continue;
        const all = getSvgSegments(element);
        const partial = segments && all.length > 1 && segments.size < all.length;
        if (!partial) emphases.push({ start: element.start, end: element.end, className: selectedClass });
        else for (const segment of all) if (segments.has(segment.index) && segment.range) {
          emphases.push({ ...segment.range, className: selectedClass });
        }
      }
    }
    return buildSvgHighlights(state.content, parsed.tokens, emphases);
  }, [parsed, segmentRanges, selection, state.content, view.colors]);
  // The editor draws a just-typed edit before this view re-renders with it; that one draw goes plain.
  const highlight = useCallback((text: string) => text === state.content ? highlights : [], [highlights, state.content]);

  useEffect(() => {
    if (selectionOrigin.current !== "canvas" || !selection.size) return;
    sourceRef.current?.querySelector(`.${SVG_SELECTED_SOURCE_CLASS}`)?.scrollIntoView({ block: "nearest" });
  }, [selection]);

  const selectFromCanvas = (keys: ReadonlySet<string>) => {
    selectionOrigin.current = "canvas";
    setSelection(keys);
  };

  function selectFromSource(range: { start: number; end: number } | null) {
    if (!range || !parsed.ok) return;
    selectionOrigin.current = "source";
    if (range.end > range.start) {
      const keys = segmentRanges.filter(({ segment }) => segment.range && segment.range.start < range.end && range.start < segment.range.end)
        .map(({ segment }) => segment.key);
      if (keys.length) { setSelection(new Set(keys)); return; }
    }
    const inSegment = segmentRanges.find(({ segment }) => segment.kind !== "shape" && segment.range
      && segment.range.start <= range.start && range.start < segment.range.end);
    if (inSegment) { setSelection(new Set([inSegment.segment.key])); return; }
    const element = findSvgElementAt(parsed.elements, range.start);
    setSelection(element && element.index > 0 ? new Set(svgElementSelectionKeys(element)) : new Set());
  }

  const edit = (next: string, options?: TextFileEditOptions) => controller?.edit(next, options);
  const format = () => {
    const formatted = formatSvgSource(state.content);
    if (formatted !== null) controller?.edit(formatted);
  };
  const runAction = (command: SvgCanvasAction["kind"] | DistributiveOmit<SvgCanvasAction, "id">) =>
    setAction(current => ({ id: (current?.id ?? 0) + 1, ...(typeof command === "string" ? { kind: command } : command) } as SvgCanvasAction));

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === "s") {
      event.preventDefault();
      if (event.shiftKey || state.isNew) openSaveAs?.();
      else void controller?.save();
    } else if (key === "z" || key === "y") {
      event.preventDefault();
      if (key === "y" || event.shiftKey) controller?.redo();
      else controller?.undo();
    }
  }

  const status = portError || state.error
    || (state.saving ? "Saving..." : state.isNew ? "Not saved yet. Name it with Save as."
      : state.dirty ? "Unsaved changes. Save with Ctrl/Cmd+S." : state.status === "ready" ? "Saved" : "");
  const parseMessage = parsed.ok ? null : `Line ${parsed.error.line}, column ${parsed.error.column}: ${parsed.error.message}`;
  const selectionLabel = shown ? describeSelection(shown.elements, selection) : null;
  const canCirclify = parsed.ok && [...groupSvgSelection(selection)].some(([index, segments]) =>
    segments && parsed.elements[index] && getSvgSegments(parsed.elements[index]!).some(segment =>
      segments.has(segment.index) && segment.kind === "arc" && segment.circle));

  const sourceDiff = diffShown && summary !== null;
  const sourceLayout = preference.layout === "split" ? "split" : "unified";
  const displayMenu = <WorkbenchDisplayMenu id="svg-display" layouts={false} asToggle changes={summary ? { shown: diffShown, onShow: setDiffShown, ...summary } : null} />;
  const formatButton = (
    <IconButton label="Format source" size="small" display="hover-border" disabled={!parsed.ok || state.status !== "ready"}
      onClick={format}><WandSparklesIcon size={16} /></IconButton>
  );
  const fileActions = (
    <WorkbenchFileActions
      history={{ canUndo: state.canUndo, canRedo: state.canRedo, onUndo: () => controller?.undo(), onRedo: () => controller?.redo() }}
      save={{
        onSave: () => { void controller?.save(); },
        onSaveAs: openSaveAs,
        saveAsDisabled: state.status !== "ready",
        saveAsOnly: state.isNew,
        saveDisabled: !state.dirty || state.saving,
        saving: state.saving,
      }}
      reset={state.isNew ? (onDiscarded ? (
        <DraftResetButton
          hasDraft
          isNewFile
          onDeleteDraft={async () => {
            await controller?.discard();
            onDiscarded();
          }}
          savedDiffersFromHead={false}
        />
      ) : null) : (
        <IconButton label="Revert to saved" tooltip="Revert to saved (undoable)" size="small" display="hover-border" tone="danger"
          disabled={!state.dirty} onClick={() => controller?.revert()}><ResetIcon size={16} /></IconButton>
      )}
    />
  );
  const canvasToolbar = (
    <WorkbenchSvgToolbar
      canCirclify={canCirclify}
      canvasSize={shown ? readSvgViewBox(shown.root) : null}
      diffShown={sealedShown !== "off"}
      onCirclify={() => runAction("circlify")}
      onFlip={axis => runAction(axis === "horizontal" ? "flip-horizontal" : "flip-vertical")}
      onResize={(width, height, scaleContent) => runAction({ kind: "resize-canvas", width, height, scaleContent })}
      onOptionsChange={setView}
      onToolChange={setTool}
      options={view}
      tool={tool}
    />
  );
  const sourceMenu: WorkbenchContextMenuDefinition = {
    id: "svg-source-view",
    label: "View",
    items: [
      ...sourceDiff ? [{ id: "diff", kind: "control-group" as const, label: "Diff", presentation: "connected" as const, closeOnSelect: false,
        controls: [
          { id: "unified", icon: <SquareTextIcon size={16} />, label: "Unified", checked: sourceLayout === "unified", onSelect: () => setPreference({ layout: "unified" }) },
          { id: "split", icon: <SquareAxisVerticalIcon size={16} />, label: "Split", checked: sourceLayout === "split", onSelect: () => setPreference({ layout: "split" }) },
        ] }] : [],
      { id: "text", kind: "control-group", label: "Text", presentation: "independent", closeOnSelect: false, controls: [
        { id: "wrap", icon: <WrapTextIcon size={16} />, label: "Wrap long lines", checked: preference.wrap, onSelect: () => setPreference({ wrap: !preference.wrap }) },
        ...sourceDiff ? [{ id: "whitespace", icon: <PilcrowIcon size={16} />, label: "Whitespace changes", checked: preference.whitespace,
          onSelect: () => setPreference({ whitespace: !preference.whitespace }) }] : [],
      ] },
    ],
  };
  const sourceToolbar = (
    <TooltipWarmSection className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1.5 py-2">
      {formatButton}
      <span className="ml-auto flex"><WorkbenchViewMenu menu={sourceMenu} pressed={!preference.wrap} tooltip="View: layout and text" /></span>
    </TooltipWarmSection>
  );
  // Plain layout boxes: each pane's controls over its editor, the panes wrapping onto rows when the pane is narrow.
  const box = "flex min-h-0 min-w-[min(100%,18rem)] flex-col gap-2";

  return (
    // Isolated, so the canvas's own stacking (overlays, the sealed drawing) never rises over a sticky header around it.
    <div className="@container/svg-editor isolate flex min-h-0 min-w-0 flex-1 flex-col" data-svg-editor-path={path} onKeyDown={handleKeyDown}>
      {saveAsOpen && controller && onOpenCopy ? (
        <WorkbenchSaveAsRow
          initialPath={path}
          location={location}
          onCancel={() => setSaveAsOpen(false)}
          onWritten={async (target) => {
            await controller.handOffToCopy({ samePath: target === path });
            setSaveAsOpen(false);
            if (target !== path) onOpenCopy(target);
          }}
          readContent={() => controller.getSnapshot().content}
        />
      ) : null}
      {/* What lays out both panes and acts on the whole file sits above them. */}
      <TooltipWarmSection className="flex items-center justify-between gap-2 py-2">{displayMenu}{fileActions}</TooltipWarmSection>

      {state.conflict ? (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-[0.9rem] bg-danger/10 px-3 py-2 text-[0.84rem] text-danger">
          <span className="mr-auto">{state.conflict}</span>
          <button type="button" className="rounded-lg px-2 py-1 hover:bg-danger/10" onClick={() => { void controller?.reloadFromDisk(); }}>Reload from disk</button>
          <button type="button" className="rounded-lg px-2 py-1 hover:bg-danger/10" onClick={() => { void controller?.save({ force: true }); }}>Overwrite anyway</button>
          <button type="button" className="rounded-lg px-2 py-1 text-fg/muted hover:bg-fg/5" onClick={() => controller?.dismissConflict()}>Keep editing</button>
        </div>
      ) : null}

      {state.status === "failed" || portError ? (
        <p role="alert" className="py-8 text-danger">{portError || state.error}</p>
      ) : state.status === "loading" ? (
        <WorkbenchLoadingSpinner label="Loading file" />
      ) : (
        <div className="flex min-h-0 flex-1 flex-wrap items-start gap-x-6 gap-y-3 pb-5">
          <section aria-label="Canvas" className={`${box} flex-[1.15_1_20rem]`}>
            {canvasToolbar}
            <div className={`min-h-0 w-full ${sealedShown === "beside" ? "grid grid-cols-2 gap-2" : ""}`}>
            {sealedShown === "beside" && headRoot ? (
              <div className="relative aspect-square min-h-0 rounded-[1rem] bg-fg/5">
                <HeadDrawing className="absolute inset-6" root={headRoot} />
                <span className="absolute left-3 top-2 font-sans text-[0.72rem] font-semibold uppercase tracking-[0.06em] text-fg/55">Previous</span>
              </div>
            ) : null}
            <div className="relative aspect-square min-h-0 w-full">
              {sealedShown === "over" && headRoot ? (
                <HeadDrawing
                  className="pointer-events-none absolute inset-6 z-10 opacity-35"
                  root={headRoot}
                />
              ) : null}
              {shown ? (
                <WorkbenchSvgCanvas
                  action={action}
                  colors={view.colors}
                  document={shown}
                  grid={view.grid}
                  guides={view.guides}
                  onEdit={parsed.ok ? edit : () => undefined}
                  onEditSettled={() => controller?.persistDraft()}
                  onSelectionChange={selectFromCanvas}
                  onToolChange={setTool}
                  selection={selection}
                  snap={view.snap === "off" ? null : Number(view.snap)}
                  text={state.content}
                  tool={tool}
                />
              ) : (
                <div className="flex size-full items-center justify-center rounded-[1rem] bg-fg/5 p-6 text-center text-[0.84rem] text-fg/muted">
                  Fix the source to see a preview.
                </div>
              )}
            </div>
            </div>
            <p className="m-0 min-h-[2lh] text-[0.78rem] text-fg/muted">
              {!parsed.ok && shown ? "Showing the last valid preview; editing on the canvas resumes once the source parses. "
                : selectionLabel ? `${selectionLabel} selected. Drag to move (Alt: free), arrows nudge, Del removes, Ctrl/Cmd+D duplicates, Ctrl/Cmd+C/V copies between tabs.`
                : "Click a segment; Shift-click selects the full element (then adds segments); double-click for the whole shape; drag empty space to box-select."}
            </p>
            {shown ? <RealSizePreviews root={shown.root} /> : null}
          </section>

          <section aria-label="Source" className={`${box} flex-[1_1_20rem]`}>
            {sourceToolbar}
            <div ref={sourceRef} className="scrollbar-hover-reveal min-h-[16rem] flex-1 overflow-auto">
              <WorkbenchLineEditor
                ariaLabel={`${path} source`}
                base={head}
                highlight={highlight}
                identity={`svg:${path}`}
                layout={sourceDiff ? sourceLayout : "markers"}
                onChange={value => edit(value, { coalesce: TYPING_COALESCE })}
                onRedo={() => controller?.redo()}
                onSelectionChange={selectFromSource}
                onUndo={() => controller?.undo()}
                path={path}
                picking={picking}
                placeholder={'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>'}
                value={state.content}
                whitespace={preference.whitespace}
                wrap={preference.wrap}
              />
            </div>
            <div className="flex min-h-[2lh] items-start text-[0.78rem]">
              {parseMessage
                ? <p role="alert" className="m-0 min-w-0 text-danger">{parseMessage}</p>
                : <p role="status" className={`m-0 min-w-0 ${portError || state.error ? "text-danger" : "text-fg/muted"}`}>{status || "Loading..."}</p>}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
