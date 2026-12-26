/*
 * Exports:
 * - DockItem: one thing the dock can show: a live vis page (which may have ended), a file the agent reads or edits
 *   (each revision a cumulative patch, the latest shown), a set of changes to review, a file the user opened, a git view,
 *   another thread, or any other view (settings, statistics…).
 * - DockView: one view's dock: open, its tab strip (item ids, under the shell strip's open, keep and close rules),
 *   the focused tab, picked lines, and its edge with a size per edge.
 * - DockFileView: how a file view opens in the dock (always showing its changes, picking lines).
 * - CHAT_TAB: the focus id of the view's own column, the first tab on phones.
 * - getPickedFileLines: the lines picked in each reviewed file, as line ranges.
 * - default WorkbenchDock: a view (a thread's transcript and composer, a file, git, settings…) split between its own
 *   column and a dock at its right or bottom edge, its own tab row under the shell strip's rules. A thread's agent opens
 *   what it works on as the strip's preview tab, which follows it until pressing or typing in it keeps it; the agent's tab
 *   carries its glyph and its name sweeps one shimmer per change. Every tab stays mounted, so switching keeps its state,
 *   and an ended vis keeps showing its last page until its tab closes. A hide/show button sits at the shell header's end like the sidebar's.
 *   Anything dockable dragged to the view's right side (its bottom when docked there, the dock itself while it shows)
 *   opens as a tab, and a middle click closes one. On desktop the shell header tops the column and the dock sits beside
 *   or below the shell; on phones the dock fills the shell under its header, its tabs led by the view's own.
 */
"use client";

import {
  useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode,
  type RefObject,
} from "react";
import type MobileShellHeaderVisibilityController from "../MobileShellHeaderVisibilityController";
import useMobileShellHeader from "../use-mobile-shell-header";
import { describeWorkingTreeDiff } from "workbench-shared/workbench/git/working-tree-selection";
import { WorkbenchTabStrip } from "workbench-shared/workbench/navigation/workbench-tabs";
import { FileLineRanges } from "../../../workbench/file/file-line-ranges";
import { WORKBENCH_DOCK_DROP_TARGET_ID, workbenchViewDragLabel, type WorkbenchDragPayload } from "../../../workbench/layout/workbench-drag";
import { WORKBENCH_STICKY_CHROME_ATTRIBUTE } from "../../../workbench/workbench-dom";
import IconButton from "../../ui/IconButton";
import ShimmerText from "../../ui/ShimmerText";
import { codeTokens } from "../../../workbench/code/code-tokens";
import WorkbenchLineEditor, { type WorkbenchLineEditorPicking } from "../code/WorkbenchLineEditor";
import WorkbenchViewMenu from "../display/WorkbenchViewMenu";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import WorkbenchDiffControls from "../diff/WorkbenchDiffControls";
import ProjectFilePath from "../ProjectFilePath";
import useDiffPreference from "../../../workbench/git/diff-preference";
import WorkbenchGitTabLabel from "../git/WorkbenchGitTabLabel";
import WorkbenchGitView from "../git/WorkbenchGitView";
import { WorkbenchGitTarget } from "workbench-shared/workbench/navigation/git-route-target";
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import DropTarget from "../drag/DropTarget";
import FileKindIcon from "../file-kind-icon";
import { Tab } from "../../ui/Tabs";
import { describeThreadEntry } from "../thread-entry-presentation";
import { useThread } from "../use-thread";
import type { WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";
import {
  AppWindowIcon, BotIcon, CompletedThreadIcon, DraftThreadIcon, MaximizeIcon, GitArcProposalIcon, MessageCircleIcon, NeedsAttentionThreadIcon, PanelBottomCloseIcon,
  PanelBottomIcon, PanelBottomOpenIcon, PanelRightCloseIcon, PanelRightIcon, PanelRightOpenIcon, StoppedThreadIcon,
  ExternalLinkIcon, RefreshCwIcon, WallpaperIcon, WorkingThreadIcon, XIcon,
} from "../workbench-icons";
import { getWorkbenchThreadStatusClassName, type WorkbenchThreadStatusTone } from "../workbench-thread-status-colors";

export type DockItem =
  | { kind: "vis"; id: string; sessionId: string; path: string; ended?: boolean }
  | { kind: "file"; id: string; path: string; revisions: readonly string[] }
  | { kind: "changes"; id: string; title: string; files: readonly { path: string; patch: string }[] }
  | { kind: "view"; id: string; path: string }
  | { kind: "git"; id: string; route: WorkbenchRoute; location: ProjectLocationReference | null }
  | { kind: "thread"; id: string; threadId: RouteThreadId | null; route: WorkbenchRoute }
  | { kind: "route"; id: string; route: WorkbenchRoute; icon: ReactNode; label: string };

type RouteThreadId = Extract<WorkbenchThreadRouteTarget, { kind: "provider" }>["threadId"];

export const CHAT_TAB = "chat";

export interface DockView {
  open: boolean;
  strip: WorkbenchTabStrip;
  /** An item id, `CHAT_TAB`, or null for the strip's first tab (the chat tab on phones). */
  focus: string | null;
  /** Picked diff line ids per file path. */
  picked: Readonly<Record<string, readonly string[]>>;
  edge: "right" | "bottom";
  /** Beside the thread at `edge` (default), over the thread beside the sidebar, or over everything. */
  mode?: "dock" | "theatre" | "full";
  /** Width while docked right and height while docked at the bottom, in pixels; each survives the other edge. */
  width: number;
  height: number;
}


/** The view's own column's phone tab. */
interface DockColumnTab {
  icon: ReactNode;
  label: string;
}

/** How a file view in the dock opens; every one opens showing its changes. */
export interface DockFileView {
  /** Lines picked in the file's diff, by the line ids of its whole-file diff, which the composer's chips read. */
  picking: WorkbenchLineEditorPicking;
}

/** A diff's picking over the dock's stored picks for one file. */
function dockPicking(picked: readonly string[], onPick: (ids: readonly string[]) => void): WorkbenchLineEditorPicking {
  return {
    selected: new Set(picked),
    setLines: (ids, included) => onPick(included ? [...new Set([...picked, ...ids])] : picked.filter(id => !ids.includes(id))),
  };
}

/** Below this width there is no room beside the transcript. */
const NARROW_PX = 640;
const ICON_SIZE = 14;

type Update = (next: Partial<DockView>) => void;
type FileView = (path: string, options: DockFileView) => ReactNode;
type ThreadView = (item: Extract<DockItem, { kind: "thread" }>) => ReactNode;
type RouteView = (item: Extract<DockItem, { kind: "route" }>) => ReactNode;
type VisView = (item: Extract<DockItem, { kind: "vis" }>, reload: number) => ReactNode;
type Action = () => void;

function basename(path: string) {
  return path.split("/").at(-1) ?? path;
}

function itemLabel(item: DockItem) {
  return item.kind === "changes" ? item.title : item.kind === "git" ? "Changes" : item.kind === "thread" ? "Thread"
    : item.kind === "route" ? item.label : basename(item.path);
}

/** A thread tab's status icon and title, as its sidebar row shows them. */
function ThreadLabel({ part, threadId }: { part: "icon" | "label"; threadId: RouteThreadId | null }) {
  const thread = useThread.summary(threadId);
  const entry = thread?.summary.row ?? null;
  if (part === "label") return <>{entry?.title || "Thread"}</>;
  const shown = entry ? describeThreadEntry(entry, { facts: thread?.summary.facts }) : null;
  const Icon = shown?.Icon ?? DraftThreadIcon;
  return <Icon className={shown?.statusClassName} size={ICON_SIZE} />;
}

/** A git view's icon and name, as its shell tab draws them. */
function GitLabel({ item, part }: { item: Extract<DockItem, { kind: "git" }>; part: "icon" | "label" }) {
  const target = item.route.gitTarget;
  return (
    <WorkbenchGitTabLabel
      location={item.location}
      object={target?.object ?? WorkbenchGitTarget.changes}
      path={target?.path ?? null}
      render={tab => part === "icon" ? tab.icon : tab.label}
    />
  );
}

function ItemIcon({ item }: { item: DockItem }) {
  if (item.kind === "git") return <GitLabel item={item} part="icon" />;
  if (item.kind === "thread") return <ThreadLabel part="icon" threadId={item.threadId} />;
  if (item.kind === "vis") return <WallpaperIcon size={ICON_SIZE} />;
  if (item.kind === "changes") return <GitArcProposalIcon size={ICON_SIZE} />;
  if (item.kind === "route") return <>{item.icon}</>;
  return <FileKindIcon path={item.path} size={ICON_SIZE} />;
}

/**
 * The preview tab's name sweeps one shimmer each time the agent moves it on; a move during a sweep lands without its own,
 * and reduced motion never sweeps. The sweep starts and ends in the shell tab's own ink, so it never cuts.
 */
function PreviewLabel({ arrived, item, selected }: {
  /** The preview tab opened after the dock was already showing, so its first file is a move too. */
  arrived: boolean;
  item: DockItem;
  selected: boolean;
}) {
  const [sweeping, setSweeping] = useState(false);
  const previous = useRef(arrived ? null : item.id);
  useEffect(() => {
    if (previous.current === item.id) return;
    previous.current = item.id;
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) setSweeping(true);
  }, [item.id]);
  return (
    <ShimmerText
      className="truncate"
      copyClassName="truncate"
      // A sweep ends where the next would begin, so stopping at its first loop never jumps.
      onAnimationIteration={() => setSweeping(false)}
      shimmering={sweeping}
      // WorkbenchShellTab's selected `text-text` or idle `text-fg/muted`.
      style={{
        "--shimmer-muted": selected ? "var(--text)" : "color-mix(in srgb, var(--text) var(--muted-strength), var(--fg-bg, var(--bg)))",
      } as CSSProperties}
    >
      {itemLabel(item)}
    </ShimmerText>
  );
}

function AgentGlyph() {
  return <span aria-label="The agent is here" className="inline-flex shrink-0 text-accent" role="img"><BotIcon size={12} /></span>;
}

/**
 * A dock tab's filled pill, the shell tab's: the fill sits on the whole tab, its close x inside it, shown on the selected
 * tab, on hover and always on touch.
 */
function pillClassName(selected: boolean) {
  return `group/dock-tab flex shrink-0 items-center rounded-lg pl-2 pr-1 transition-colors duration-surface ease-surface motion-reduce:transition-none ${
    selected ? "bg-fg/8 duration-surface-exit" : "hover:(bg-fg/5 duration-surface-exit)"}`;
}
const TAB_CLASS_NAME = "shrink-0 !px-0 !opacity-100";

/** A tab control shown on the selected tab, on hover or focus within, and always on touch. */
function hoverReveal(selected: boolean) {
  return `transition-opacity duration-surface ease-surface motion-reduce:transition-none ${selected ? "duration-surface-exit" : `
    opacity-0 coarse-touch:opacity-100 group-hover/dock-tab:(opacity-100 duration-surface-exit)
    group-focus-within/dock-tab:(opacity-100 duration-surface-exit)
  `}`;
}

/** WorkbenchShellTab's close control, for the filled pill. */
function PillClose({ label, onClose, selected }: { label: string; onClose: Action; selected: boolean }) {
  return (
    <button
      aria-label={label}
      className={`
        ml-1 grid size-5 shrink-0 place-items-center rounded-md text-fg/muted
        transition-[color,background-color] duration-surface ease-surface motion-reduce:transition-none
        hover:(bg-fg/10 text-text duration-surface-exit) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
      `}
      onClick={onClose}
      type="button"
    >
      <XIcon className={hoverReveal(selected)} size={12} />
    </button>
  );
}

/** One dock item's tab: the agent's glyph where it works, then its kind's icon and name, `ended` on an ended vis, a close x. */
function ItemTab({ agentHere, arrived, item, onClose, onSelect, preview, selected }: {
  agentHere: boolean; arrived: boolean; item: DockItem; onClose: Action; onSelect: Action; preview: boolean; selected: boolean;
}) {
  const ended = item.kind === "vis" && item.ended;
  return (
    // A middle click closes the tab, as on the shell's tabs.
    <span className={pillClassName(selected)} onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(); } }}>
      <Tab as="button" className={TAB_CLASS_NAME} onClick={onSelect} selected={selected} variant="inline">
        {agentHere ? <AgentGlyph /> : null}
        <ItemIcon item={item} />
        <span className={`max-w-36 truncate text-[0.8rem] ${item.kind === "thread" ? "" : "font-mono"}`}>
          {preview ? <PreviewLabel arrived={arrived} item={item} selected={selected} />
            : item.kind === "git" ? <GitLabel item={item} part="label" />
            : item.kind === "thread" ? <ThreadLabel part="label" threadId={item.threadId} /> : itemLabel(item)}
        </span>
        {ended ? <span className="text-[0.72rem] text-fg/muted">ended</span> : null}
      </Tab>
      <PillClose label={`Close ${itemLabel(item)}`} onClose={onClose} selected={selected} />
    </span>
  );
}

/** A thread column's phone tab: Chat, its glyph the thread's status as the sidebar colours it. */
function chatTab(status: WorkbenchThreadStatusTone): DockColumnTab {
  const Icon = status === "working" ? WorkingThreadIcon : status === "stopped" ? StoppedThreadIcon
    : status === "completed" ? CompletedThreadIcon : status === "waiting" ? MessageCircleIcon : NeedsAttentionThreadIcon;
  return { icon: <span className={`flex shrink-0 ${getWorkbenchThreadStatusClassName(status)}`}><Icon size={14} /></span>, label: "Chat" };
}

/** The view's own column as the first tab on phones. */
function ColumnTab({ onSelect, selected, tab }: { onSelect: Action; selected: boolean; tab: DockColumnTab }) {
  return (
    <span className={`${pillClassName(selected)} pr-2`}>
      <Tab as="button" className={TAB_CLASS_NAME} onClick={onSelect} selected={selected} variant="inline">
        {tab.icon}
        <span className="text-[0.8rem]">{tab.label}</span>
      </Tab>
    </span>
  );
}

function diffFiles(item: DockItem) {
  if (item.kind === "file") return [{ path: item.path, patch: item.revisions.at(-1) ?? "" }];
  return item.kind === "changes" ? item.files : [];
}

export function getPickedFileLines(items: readonly DockItem[], picked: DockView["picked"]): FileLineRanges[] {
  const patches = new Map(items.flatMap(diffFiles).map(file => [file.path, file.patch]));
  return Object.entries(picked).flatMap(([path, ids]) => {
    const patch = patches.get(path);
    if (!patch || !ids.length) return [];
    const wanted = new Set(ids);
    const rows = describeWorkingTreeDiff(patch).rows.filter(row => wanted.has(row.id));
    return [FileLineRanges.fromNumbers(path, rows.flatMap(row => row.newLineNumber ?? row.oldLineNumber ?? []))];
  });
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry!.contentRect.width, height: entry!.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

/**
 * The sidebar's hide button, mirrored. The sidebar keeps its gap as its own padding, the dock as a line, so it sits a
 * whole button outside that line: at the shell header's end beside a right dock, at the right end of a bottom dock's top
 * edge. Hidden, it stays where that edge was.
 */
function DockToggle({ edge, open, onToggle }: { edge: "right" | "bottom"; open: boolean; onToggle: Action }) {
  const Icon = edge === "right"
    ? open ? PanelRightCloseIcon : PanelRightOpenIcon
    : open ? PanelBottomCloseIcon : PanelBottomOpenIcon;
  const place = edge === "right" ? open ? "-left-11 top-2" : "right-3 top-2" : "-top-11 right-3";
  return (
    <IconButton className={`absolute z-20 ${place}`} display="hover-border" label={open ? "Hide dock" : "Show dock"} onClick={onToggle}>
      <Icon size={20} />
    </IconButton>
  );
}

function FileDiff({ heading, path, patch, picked, onPick }: {
  /** The other paths beside it, when it is one file of several: it heads itself with a file link told apart from them. */
  heading: readonly string[] | null;
  path: string;
  patch: string;
  picked: readonly string[];
  onPick: (ids: readonly string[]) => void;
}) {
  const model = useMemo(() => describeWorkingTreeDiff(patch), [patch]);
  const picking = useMemo(() => dockPicking(picked, onPick), [picked, onPick]);
  const [{ layout, whitespace, wrap }] = useDiffPreference();
  return (
    <section className="min-w-0">
      {heading ? <header className="min-w-0 py-1">
        <ProjectFilePath interactive path={path} disambiguationPaths={heading} className="max-w-full" />
      </header> : null}
      <WorkbenchLineEditor ariaLabel={`Changes to ${path}`} diff={model} highlight={codeTokens} identity={path}
        layout={layout === "split" ? "split" : "unified"} path={path} picking={picking} whitespace={whitespace} wrap={wrap} />
    </section>
  );
}

function ItemBody({ fileView, item, onView, reload, routeView, threadView, view, visView }: {
  fileView?: FileView; item: DockItem; onView: Update; reload: number; routeView?: RouteView; threadView?: ThreadView; view: DockView;
  visView: VisView;
}) {
  if (item.kind === "git") return <WorkbenchGitView route={item.route} />;
  if (item.kind === "thread") return <>{threadView?.(item)}</>;
  if (item.kind === "route") return <>{routeView?.(item)}</>;
  // A file's own editor shows its changes, with the shared diff controls in its toolbar.
  if ((item.kind === "view" || item.kind === "file") && fileView) {
    // Every file's diff picks lines, the agent's and the user's own alike.
    const picking = dockPicking(view.picked[item.path] ?? [], ids => onView({ picked: { ...view.picked, [item.path]: ids } }));
    return <>{fileView(item.path, { picking })}</>;
  }
  if (item.kind === "vis") {
    return <>{visView(item, reload)}</>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-end gap-2"><WorkbenchDiffControls /></div>
      {diffFiles(item).map((file, _, files) => (
        <FileDiff
          heading={item.kind === "changes" ? files.map(other => other.path) : null}
          key={file.path}
          onPick={ids => onView({ picked: { ...view.picked, [file.path]: ids } })}
          patch={file.patch}
          path={file.path}
          picked={view.picked[file.path] ?? []}
        />
      ))}
    </div>
  );
}

/**
 * The dock's own tab row: tabs scroll under edge fades over an always-reserved scrollbar gutter. Its buttons float over
 * the row's end, outside the mask; the tabs fade to clear before them and stay clear beneath.
 */
function DockTabRow({ actions, actionCount, children }: { actions: ReactNode; actionCount: number; children: ReactNode }) {
  const clear = `${actionCount * 2}rem`;
  return (
    <div className="relative min-w-0 px-[var(--dock-pad-x)] pt-2">
      <div className="scrollbar-hover-reveal scroll-edge-fade-x-gutter min-w-0" style={{ "--scroll-fade-end-inset": clear } as CSSProperties}>
        <div className="flex w-max items-stretch gap-1" role="tablist" aria-label="Dock">
          {children}
          <span aria-hidden="true" className="shrink-0" style={{ width: clear }} />
        </div>
      </div>
      {actions ? (
        <span className="absolute right-[var(--dock-pad-x)] top-2 flex h-9 items-center gap-0.5">{actions}</span>
      ) : null}
    </div>
  );
}

export default function WorkbenchDock({
  agentFocus = null, column, columnTab, columnViewportRef: columnViewport, composer, fileView, header, height, items, onCloseItem,
  onOpenExternal, onOpenRoute, onOpenThread, onView, routeView, shownTab = null, textSize, threadView, view, visView,
}: {
  /** A tab closed; a vis tab's vis ends with it. */
  onCloseItem?: (item: DockItem) => void;
  /** A thread row dropped on the dock; it should join the items so its tab can show, or return null to refuse it. */
  onOpenThread?: (target: WorkbenchThreadRouteTarget, ownerProjectId: string) => string | null;
  /** Another thread shown as a dock tab. */
  threadView?: ThreadView;
  /** Any other view (settings, statistics…) shown as a dock tab. */
  routeView?: RouteView;
  /** A vis tab's page, live or as it ended; `reload` bumps when its refresh button is pressed. */
  visView: VisView;
  /**
   * The view itself in its own scroller, `header` sticking over its content and `footer` (a thread's composer) laid out
   * under it.
   */
  column: (chrome: {
    header: ReactNode;
    footer: ReactNode;
    viewport: {
      onScrollIntent: (direction: "up" | "down", travelPx: number) => void;
      onTouchActivityChange: (active: boolean) => void;
    };
  }) => ReactNode;
  /** Opens a project file in the external editor. */
  onOpenExternal?: (path: string) => void;
  /** The main pane's own file view for a project file, which the dock shows as that file's tab. */
  fileView?: FileView;
  /** The view's own phone tab: a thread's status as its Chat tab's glyph, or the view's icon and name. */
  columnTab: { status: WorkbenchThreadStatusTone } | DockColumnTab;
  /** The shell's text size control, in the shell header. */
  textSize?: ReactNode;
  /** The item a thread's agent is reading, editing or rendering right now; each new one opens as the strip's preview tab. */
  agentFocus?: string | null;
  /** The dock tab the view itself is, which a drop never opens beside it. */
  shownTab?: string | null;
  /** A thread's composer, its view's footer. */
  composer?: ReactNode;
  /**
   * The shell header: over the dock's own tab row on phones, where the dock fills the shell; over the thread column on
   * desktop, the dock beside or below the shell. `dockToggle` says the dock's button sits at its row's end.
   */
  header?: (shell: {
    textSize: ReactNode;
    dockToggle: boolean;
    below: ReactNode;
    visibility: MobileShellHeaderVisibilityController;
  }) => ReactNode;
  /** The view's height in pixels; without one the dock fills its parent. */
  height?: number;
  /** The column's scroller, which `column` attaches; the dock reads it for the shell header's auto-hide. */
  columnViewportRef: RefObject<HTMLDivElement | null>;
  items: readonly DockItem[];
  /** A dragged destination dropped on the view; it should join the items so its tab can show, or return null to refuse it. */
  onOpenRoute?: (route: WorkbenchRoute) => string | null;
  onView: Update;
  view: DockView;
}) {
  const [ref, size] = useSize();
  const phone = size.width > 0 && size.width < NARROW_PX;
  const edge = view.edge;
  const style = {
    ...height === undefined ? {} : { height },
    "--dock-pad-x": "12px",
    "--dock-pad-y": "6px",
    "--dock-width": `${Math.min(view.width, Math.max(size.width - 320, 280))}px`,
    "--dock-height": `${Math.min(view.height, Math.max(size.height - 220, 180))}px`,
  } as CSSProperties;
  const resizing = useRef<{ at: number; size: number } | null>(null);

  const byId = (id: string | null) => items.find(item => item.id === id) ?? null;
  // Tabs whose items are gone drop out, the preview keeping its tab rather than its place.
  const storedPreview = view.strip.preview === null ? null : view.strip.tabs[view.strip.preview] ?? null;
  const liveTabs = view.strip.tabs.filter(id => byId(id));
  const stored: WorkbenchTabStrip = { tabs: liveTabs, preview: storedPreview && liveTabs.includes(storedPreview) ? liveTabs.indexOf(storedPreview) : null };
  // The agent's item is always open, as the preview tab unless kept; derived here rather than written, so a stored strip
  // that never saw the agent's latest item still shows it.
  const agentOpen = agentFocus !== null && byId(agentFocus) !== null && !stored.tabs.includes(agentFocus);
  const strip = agentOpen ? WorkbenchTabStrip.open(stored, agentFocus, { focused: view.focus }) : stored;
  // While you watch the preview (or have picked nothing), you follow the agent to what it moves on to.
  const following = agentOpen && (view.focus === null || view.focus === storedPreview);
  const wanted = following ? agentFocus : view.focus;
  const focus = wanted === CHAT_TAB && phone ? CHAT_TAB
    : strip.tabs.includes(wanted ?? "") ? wanted : phone ? CHAT_TAB : strip.tabs[0] ?? null;
  const previewId = strip.preview === null ? null : strip.tabs[strip.preview] ?? null;
  /** Pressing or typing in the preview tab keeps it, so the agent moving on opens a new preview beside it. */
  const keep = (id: string) => { if (id === previewId) onView({ strip: WorkbenchTabStrip.pin(strip, id) }); };
  const close = (id: string) => {
    const closed = WorkbenchTabStrip.close(strip, id, focus);
    onView({ strip: closed.strip, focus: closed.focus ?? (phone ? CHAT_TAB : null) });
    const item = byId(id);
    if (item) onCloseItem?.(item);
  };
  const shown = view.open && strip.tabs.length > 0;

  // Tabs drawn after the dock's first paint arrived while it showed; the ones it opened with did not.
  const [settled, setSettled] = useState(false);
  /** How often each vis tab was refreshed; its frame remounts on each. */
  const [reloads, setReloads] = useState<Record<string, number>>({});
  useEffect(() => setSettled(true), []);
  // The strip's rules place the preview; the row draws the agent's preview ahead of the kept tabs.
  const order = previewId ? [previewId, ...strip.tabs.filter(id => id !== previewId)] : strip.tabs;
  const tabs = order.map(id => (
    <ItemTab
      agentHere={id === agentFocus}
      arrived={settled}
      item={byId(id)!}
      // The preview stays one tab as the agent moves it on, so its name can sweep for each move.
      key={id === previewId ? "preview" : id}
      onClose={() => close(id)}
      onSelect={() => onView({ focus: id })}
      preview={id === previewId}
      selected={id === focus}
    />
  ));
  // The app's own auto-hide, fed by whichever scroller shows: the thread's viewport on the chat tab, else the tab's body.
  const focusedBody = useRef<HTMLDivElement>(null);
  const shellHeaderMotion = useMobileShellHeader({
    isMobile: phone, shouldShowShellHeader: true, showThreadView: !phone || focus === CHAT_TAB,
    mainPaneRef: focusedBody, threadViewportRef: columnViewport, mainPaneScrollKey: "", surfaceKey: String(focus),
  });

  const mode = view.mode ?? "dock";
  const displayMenu: WorkbenchContextMenuDefinition = {
    id: "dock-display",
    label: "Dock display",
    items: [
      { id: "size", kind: "control-group", label: "Show as", presentation: "connected", closeOnSelect: false, controls: [
        { id: "dock", icon: edge === "right" ? <PanelRightIcon size={16} /> : <PanelBottomIcon size={16} />, label: "Docked beside the view",
          checked: mode === "dock", onSelect: () => onView({ mode: "dock" }) },
        { id: "theatre", icon: <AppWindowIcon size={16} />, label: "Theatre: over the view, beside the sidebar",
          checked: mode === "theatre", onSelect: () => onView({ mode: "theatre" }) },
        { id: "full", icon: <MaximizeIcon size={16} />, label: "Full screen", checked: mode === "full", onSelect: () => onView({ mode: "full" }) },
      ] },
      ...mode === "dock" ? [{ id: "edge", kind: "control-group" as const, label: "Docked at", presentation: "connected" as const, closeOnSelect: false, controls: [
        { id: "right", icon: <PanelRightIcon size={16} />, label: "Right", checked: edge === "right", onSelect: () => onView({ edge: "right" }) },
        { id: "bottom", icon: <PanelBottomIcon size={16} />, label: "Bottom", checked: edge === "bottom", onSelect: () => onView({ edge: "bottom" }) },
      ] }] : [],
    ],
  };
  const button = <WorkbenchViewMenu menu={displayMenu} pressed={mode !== "dock"} tooltip="Dock display" />;
  // Project files open in the dock; this sends the shown one on to the external editor instead.
  const shownItem = byId(focus);
  // A vis contributes its own action in the same place: reloading its page.
  const externalButton = shownItem?.kind === "vis" ? (
    <IconButton display="hover-border" label="Refresh vis" onClick={() => setReloads(counts => ({ ...counts, [shownItem.id]: (counts[shownItem.id] ?? 0) + 1 }))} size="compact">
      <RefreshCwIcon size={14} />
    </IconButton>
  ) : onOpenExternal && shownItem && (shownItem.kind === "view" || shownItem.kind === "file") ? (
    <IconButton display="hover-border" label="Open in external editor" onClick={() => onOpenExternal(shownItem.path)} size="compact">
      <ExternalLinkIcon size={14} />
    </IconButton>
  ) : null;
  const row = phone ? (
    <DockTabRow actionCount={0} actions={null}>
      <ColumnTab onSelect={() => onView({ focus: CHAT_TAB })} selected={focus === CHAT_TAB}
        tab={"status" in columnTab ? chatTab(columnTab.status) : columnTab} />
      {tabs}
    </DockTabRow>
  ) : (
    <DockTabRow actionCount={externalButton ? 2 : 1} actions={<>{externalButton}{button}</>}>{tabs}</DockTabRow>
  );
  // On phones the dock fills the shell: its row rides in the shell header, hiding and returning with it. On desktop the
  // header tops the thread column and the row tops each dock tab.
  const shellHeader = header?.({
    below: phone ? row : null,
    dockToggle: !phone && strip.tabs.length > 0 && edge === "right",
    textSize,
    visibility: shellHeaderMotion.visibility,
  });
  // Like the shell header over a view, the shown tab's content scrolls under this chrome in one scroller, and the
  // file view's toolbar sticks just below it.
  const chrome = phone ? shellHeader : (
    <div {...{ [WORKBENCH_STICKY_CHROME_ATTRIBUTE]: "" }} className="sticky top-0 z-10 pb-3">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[linear-gradient(to_bottom,var(--app-bg-solid)_calc(100%-var(--spacing)*3),transparent)]"
      />
      {row}
    </div>
  );
  const bodies = strip.tabs.map(id => {
    // The git and thread views own their own scrolling, as they do in the main pane.
    const fills = byId(id)?.kind === "git" || byId(id)?.kind === "thread";
    return (
      <div
        className={`scrollbar-hover-reveal min-h-0 flex-1 ${fills ? "flex-col overflow-hidden" : "overflow-x-hidden overflow-y-auto"} ${
          id === focus ? fills ? "flex" : "" : "hidden"}`}
        key={id}
        ref={id === focus ? focusedBody : undefined}
        onFocusCapture={() => keep(id)}
        onPointerDownCapture={() => keep(id)}
      >
        {id === focus ? chrome : null}
        <div className={`px-[var(--dock-pad-x)] pb-[var(--dock-pad-y)] ${fills ? "flex min-h-0 flex-1 flex-col" : ""}`}>
          <ItemBody fileView={fileView} item={byId(id)!} onView={onView} reload={reloads[id] ?? 0} routeView={routeView} threadView={threadView}
            view={view} visView={visView} />
        </div>
      </div>
    );
  });
  /** The view's own column: one scroller, the shell header sticking over its content and a thread's composer under it. */
  const own = (corner?: ReactNode) => (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {corner}
      <div className="min-h-0 flex-1">
        {column({
          header: phone && focus !== CHAT_TAB ? null : shellHeader,
          footer: composer,
          viewport: {
            onScrollIntent: shellHeaderMotion.onScrollIntent,
            onTouchActivityChange: shellHeaderMotion.onTouchActivity,
          },
        })}
      </div>
    </div>
  );
  /** A dragged destination or thread row opens as a kept tab and is shown. */
  const openDropped = (id: string | null | undefined) => {
    if (!id || id === shownTab) return;
    onView({ open: true, focus: id, strip: WorkbenchTabStrip.open(strip, id, { durable: true, focused: focus }) });
  };
  const threadRow = (payload: WorkbenchDragPayload) => payload.type === "thread-row" || payload.type === "home-thread-row";
  // The zone a drop lands in: the dock itself while it shows (all of it in theatre and full screen), else the view's right
  // side, or its bottom when docked there. Specific targets inside it, such as the composer, take a drag first.
  const zone = shown && mode !== "dock" ? "inset-0"
    : phone || edge === "right" ? `inset-y-0 right-0 ${shown ? "w-[var(--dock-width)]" : "w-[40%]"}`
      : `inset-x-0 bottom-0 ${shown ? "h-[var(--dock-height)]" : "h-[35%]"}`;
  const frame = (body: ReactNode, className: string) => (
    <div className={`relative h-full min-h-0 min-w-0 ${className}`} style={style}>
      {body}
      <DropTarget
        className={`pointer-events-none absolute z-30 ${zone}`}
        dropTargetId={WORKBENCH_DOCK_DROP_TARGET_ID}
        enabled={payload => payload.type === "view" ? Boolean(onOpenRoute) : threadRow(payload) && Boolean(onOpenThread)}
        onDrop={payload => {
          if (payload.type === "view") openDropped(onOpenRoute?.(payload.route));
          else if (payload.type === "thread-row" || payload.type === "home-thread-row") openDropped(onOpenThread?.(payload.target, payload.ownerProjectId));
        }}
        preview={payload => payload.type === "view" ? { action: "attach", label: `dock ${workbenchViewDragLabel(payload.route)} here` }
          : threadRow(payload) ? { action: "attach", label: "dock the thread here" } : null}
        selectionPriority={-1}
      >
        {({ selected }) => selected ? (
          <div aria-hidden="true" className="absolute inset-2 rounded-xl border-2 border-dashed border-accent bg-accent/10" />
        ) : null}
      </DropTarget>
    </div>
  );

  if (phone) {
    return (
      <div ref={ref} className="h-full min-h-0">{frame(<div className="relative flex h-full min-h-0 flex-col">
        <div className={`min-h-0 flex-1 flex-col ${focus === CHAT_TAB ? "flex" : "hidden"}`}>{own()}</div>
        {bodies}
      </div>, "flex flex-col")}</div>
    );
  }

  const surface = <div className="flex min-h-0 flex-1 flex-col">{bodies}</div>;
  // Theatre takes the thread's place, under the app's own chrome so the sidebar keeps its toggle; full screen covers everything.
  if (shown && mode !== "dock") {
    return (
      <div ref={ref} className="h-full min-h-0">{frame(
        <div className={mode === "full" ? "fixed inset-0 z-50 flex flex-col bg-(--app-bg-solid)" : "flex h-full min-h-0 flex-1 flex-col"}>{surface}</div>,
        "flex flex-col",
      )}</div>
    );
  }
  const toggle = (open: boolean) => strip.tabs.length
    ? <DockToggle edge={edge} onToggle={() => onView({ open: !open })} open={open} />
    : null;
  const handle = (axis: "x" | "y") => (
    <div
      aria-label="Resize dock"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      className={`shrink-0 hover:bg-fg/10 ${axis === "x" ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize"}`}
      onPointerDown={(event: ReactPointerEvent) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        resizing.current = axis === "x" ? { at: event.clientX, size: view.width } : { at: event.clientY, size: view.height };
      }}
      onPointerMove={event => {
        const start = resizing.current;
        if (!start) return;
        if (axis === "x") onView({ width: Math.max(280, start.size + start.at - event.clientX) });
        else onView({ height: Math.max(160, start.size + start.at - event.clientY) });
      }}
      onPointerUp={() => { resizing.current = null; }}
      role="separator"
    />
  );
  if (edge === "bottom") {
    return (
      <div ref={ref} className="h-full min-h-0">{frame(<div className="flex h-full min-h-0 flex-col">
        {own()}
        {shown ? handle("y") : null}
        {shown ? (
          <div className="relative flex h-[var(--dock-height)] min-h-0 shrink-0 flex-col border-t border-fg/10">
            {toggle(true)}
            {surface}
          </div>
        ) : <div className="relative h-0">{toggle(false)}</div>}
      </div>, "flex flex-col")}</div>
    );
  }
  return (
    <div ref={ref} className="h-full min-h-0">{frame(<div className="flex h-full min-w-0 flex-1">
      {own(shown ? null : toggle(false))}
      {shown ? handle("x") : null}
      {shown ? (
        <div className="relative flex min-h-0 w-[var(--dock-width)] shrink-0 flex-col border-l border-fg/10">
          {toggle(true)}
          {surface}
        </div>
      ) : toggle(false)}
    </div>, "flex")}</div>
  );
}
