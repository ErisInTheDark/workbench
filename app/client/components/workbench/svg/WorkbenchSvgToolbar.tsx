/*
 * Exports:
 * - SvgViewOptions: canvas display choices owned by the editor view.
 * - SvgSnapChoice: snap step choices.
 * - SvgPreviousChoice: how the canvas shows the previous drawing while the diff is on.
 * - default WorkbenchSvgToolbar: the canvas's controls in one wrapping row: drawing tools and shape transforms, then canvas
 *   size and the canvas's View menu (overlays to show, snapping and, while the diff is on, the previous drawing over or beside).
 */
"use client";

import { useState, type ReactNode } from "react";
import IconButton from "../../ui/IconButton";
import RadioRow from "../../ui/RadioRow";
import TooltipWarmSection from "../../ui/TooltipWarmSection";
import { tooltip } from "../../ui/tooltip-attributes";
import type { WorkbenchContextMenuControl, WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import WorkbenchViewMenu from "../display/WorkbenchViewMenu";
import {
  CircleDotIcon, CircleIcon, Columns2Icon, FlipHorizontalIcon, FlipVerticalIcon, Grid3x3Icon, Layers2Icon, MagnetOffIcon,
  MousePointerIcon, PaletteIcon, PenToolIcon, RulerIcon, SlashIcon, SquareIcon,
} from "../workbench-icons";
import type { SvgCanvasTool } from "./WorkbenchSvgCanvas";

export type SvgSnapChoice = "off" | "1" | "0.5" | "0.25";

/** How the canvas shows the drawing as last sealed while the file's diff is on. */
export type SvgPreviousChoice = "over" | "beside";

export interface SvgViewOptions {
  colors: boolean;
  grid: boolean;
  guides: boolean;
  previous: SvgPreviousChoice;
  snap: SvgSnapChoice;
}

const PREVIOUS_CHOICES: Array<{ value: SvgPreviousChoice; label: string; icon: ReactNode }> = [
  { value: "over", label: "Previous drawing over the canvas", icon: <Layers2Icon size={16} /> },
  { value: "beside", label: "Previous drawing beside the canvas", icon: <Columns2Icon size={16} /> },
];

const TOOLS: Array<{ tool: SvgCanvasTool; label: string; icon: ReactNode }> = [
  { tool: "select", label: "Select (V)", icon: <MousePointerIcon size={16} /> },
  { tool: "pen", label: "Pen (P): click for corners, drag for curves, Enter finishes, click the start to close", icon: <PenToolIcon size={16} /> },
  { tool: "line", label: "Line (L)", icon: <SlashIcon size={16} /> },
  { tool: "rect", label: "Rectangle (R)", icon: <SquareIcon size={16} /> },
  { tool: "circle", label: "Circle (C)", icon: <CircleIcon size={16} /> },
];

const SNAP_LABELS: Record<SvgSnapChoice, string> = { off: "Off", "1": "1", "0.5": "1/2", "0.25": "1/4" };
const SNAP_ORDER: SvgSnapChoice[] = ["1", "0.5", "0.25", "off"];

/** The canvas's View menu: overlays to show, and snapping; on while an overlay is hidden, away from the editing defaults. */
function CanvasViewMenu({ options, onChange, previous }: {
  options: SvgViewOptions;
  onChange: (options: SvgViewOptions) => void;
  /** The diff is on and the canvas picks how to show the previous drawing in this menu. */
  previous: boolean;
}) {
  const set = (next: Partial<SvgViewOptions>) => onChange({ ...options, ...next });
  const toggle = (key: "colors" | "grid" | "guides", label: string, icon: ReactNode): WorkbenchContextMenuControl => ({
    id: key, icon, label, checked: options[key], onSelect: () => set({ [key]: !options[key] }),
  });
  const menu: WorkbenchContextMenuDefinition = {
    id: "svg-canvas-view",
    label: "View",
    items: [
      ...previous ? [{ id: "previous", kind: "control-group" as const, label: "Previous drawing", presentation: "connected" as const,
        closeOnSelect: false, controls: PREVIOUS_CHOICES.map(choice => ({
          id: choice.value, icon: choice.icon, label: choice.value === "over" ? "Over" : "Beside",
          tooltip: choice.label, checked: options.previous === choice.value, onSelect: () => set({ previous: choice.value }),
        })) }] : [],
      { id: "show", kind: "control-group", label: "Show", presentation: "independent", closeOnSelect: false, controls: [
        toggle("colors", "Segment colours", <PaletteIcon size={16} />),
        toggle("guides", "Guides and violations", <RulerIcon size={16} />),
        toggle("grid", "Grid", <Grid3x3Icon size={16} />),
      ] },
      { id: "snap", kind: "control-group", label: "Snap points to", presentation: "connected", closeOnSelect: false,
        controls: SNAP_ORDER.map(id => ({
          id, label: id === "off" ? "No snapping" : `${SNAP_LABELS[id]} unit`, checked: id === options.snap, onSelect: () => set({ snap: id }),
          // A unit's icon is its size, already readable under the group's label.
          tooltip: id === "off" ? undefined : false,
          icon: id === "off" ? <MagnetOffIcon size={16} /> : <span className="font-mono text-[0.7rem] font-semibold">{SNAP_LABELS[id]}</span>,
        })) },
    ],
  };
  return <WorkbenchViewMenu menu={menu} pressed={!options.colors || !options.guides || !options.grid} tooltip="View: overlays and snapping" />;
}

function CanvasSizeControl({ size, onResize }: {
  size: { width: number; height: number };
  onResize: (width: number, height: number, scaleContent: boolean) => void;
}) {
  const [draft, setDraft] = useState<{ width: string; height: string } | null>(null);
  const format = (value: number) => String(Math.round(value * 1000) / 1000);
  if (!draft) {
    return <button type="button" {...tooltip("Canvas size")} className="rounded-lg px-2 py-1 font-mono text-[0.78rem] text-fg/muted hover:bg-fg/5 hover:text-text"
      onClick={() => setDraft({ width: format(size.width), height: format(size.height) })}>
      {format(size.width)}x{format(size.height)}
    </button>;
  }
  const width = Number(draft.width);
  const height = Number(draft.height);
  const valid = width > 0 && height > 0;
  const input = (key: "width" | "height") => (
    <input aria-label={`Canvas ${key}`} inputMode="decimal" value={draft[key]}
      className="w-12 rounded-md bg-fg/5 px-1.5 py-0.5 text-center font-mono text-[0.78rem] text-text outline-none focus:bg-fg/8"
      onChange={event => setDraft({ ...draft, [key]: event.target.value })}
      onKeyDown={event => { if (event.key === "Escape") setDraft(null); }} />
  );
  const apply = (scaleContent: boolean) => {
    if (!valid) return;
    onResize(width, scaleContent ? size.height * width / size.width : height, scaleContent);
    setDraft(null);
  };
  return (
    <div className="flex items-center gap-1 text-[0.78rem]" role="group" aria-label="Canvas size">
      {input("width")}<span className="text-fg/muted">x</span>{input("height")}
      <button type="button" disabled={!valid} {...tooltip("Change the canvas, keeping shapes where they are")}
        className="rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-soft disabled:opacity-50" onClick={() => apply(false)}>Resize</button>
      <button type="button" disabled={!valid} {...tooltip("Scale shapes with the canvas (keeps the aspect ratio of the width)")}
        className="rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-soft disabled:opacity-50" onClick={() => apply(true)}>Scale</button>
      <button type="button" className="rounded-md px-1.5 py-0.5 text-fg/muted hover:bg-fg/5" onClick={() => setDraft(null)}>Cancel</button>
    </div>
  );
}

export default function WorkbenchSvgToolbar({
  canCirclify,
  canvasSize,
  diffShown,
  onCirclify,
  onFlip,
  onOptionsChange,
  onResize,
  onToolChange,
  options,
  tool,
}: {
  canCirclify: boolean;
  canvasSize: { width: number; height: number } | null;
  /** The file's diff is on and there is a previous drawing to show. */
  diffShown: boolean;
  onCirclify: () => void;
  onFlip: (axis: "horizontal" | "vertical") => void;
  onOptionsChange: (options: SvgViewOptions) => void;
  onResize: (width: number, height: number, scaleContent: boolean) => void;
  onToolChange: (tool: SvgCanvasTool) => void;
  options: SvgViewOptions;
  tool: SvgCanvasTool;
}) {
  return (
    <TooltipWarmSection className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1.5 py-2">
      <RadioRow<SvgCanvasTool> ariaLabel="Canvas tool" value={tool} onChange={onToolChange}
        options={TOOLS.map(item => ({ value: item.tool, label: item.icon, ariaLabel: item.label, tooltip: item.label }))} />
      <span aria-hidden="true" className="mx-1 h-5 w-px bg-fg/10" />
      <IconButton label="Flip horizontally" tooltip="Flip horizontally (selection, or everything)" size="small" display="hover-border"
        onClick={() => onFlip("horizontal")}><FlipHorizontalIcon size={16} /></IconButton>
      <IconButton label="Flip vertically" tooltip="Flip vertically (selection, or everything)" size="small" display="hover-border"
        onClick={() => onFlip("vertical")}><FlipVerticalIcon size={16} /></IconButton>
      <IconButton label="Circlify" tooltip="Replace selected circular arcs with circles" size="small" display="hover-border"
        disabled={!canCirclify} onClick={onCirclify}><CircleDotIcon size={16} /></IconButton>
      <div className="ml-auto flex items-center gap-1">
        {canvasSize ? <CanvasSizeControl size={canvasSize} onResize={onResize} /> : null}
        <CanvasViewMenu options={options} onChange={onOptionsChange} previous={diffShown} />
      </div>
    </TooltipWarmSection>
  );
}
