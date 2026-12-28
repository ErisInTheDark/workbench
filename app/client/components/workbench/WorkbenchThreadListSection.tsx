/*
 * Exports:
 * - default WorkbenchThreadListSection: one Working, Snoozed or Settled sidebar section whose header counts its threads,
 *   Working in the working colour, and glows in the list while its rows show. Working and Snoozed always show their
 *   rows; Settled opens and closes, and closes itself once scrolling lands its header in the bottom stack. While the
 *   header is past its slot at an edge of the scroll area, a copy of it shows there, stacked with the other sections',
 *   and the header itself hides; clicking the copy goes to the section, opening Settled. Opening Settled low in the list
 *   scrolls its rows into view; Working and Snoozed copies preview their rows, out of sight while copies show.
 * - StuckSectionHeaders: lays out the copies for the sections inside `list` and tracks, as it scrolls, which copies stand
 *   in for their headers, so they take clicks and the scroll area's fade reaches over them.
 * - SectionStackPlace: where a section's header stacks: among the list's own sections, or a folder's.
 * - useRestingSectionsMinHeight: the least height a list's main area needs so the sections after it start out resting
 *   in the bottom stack, their rows below the fold.
 * - ThreadListSectionKind: the section kinds.
 */
"use client";

import {
  createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentType, type MouseEvent, type ReactNode, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { stuckSectionHeaders, type SectionHeaderPlacement } from "../../workbench/thread/stuck-section-headers";
import { getWorkbenchThreadStatusClassName } from "./workbench-thread-status-colors";
import type { IconProps } from "./SvgIcon";
import { capsLabelClassName } from "../ui/caps-label";
import Disclosure, { DISCLOSURE_EASING_ATTRIBUTE } from "../ui/Disclosure";
import TickText from "../ui/TickText";
import { tooltip } from "../ui/tooltip-attributes";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";
import { useSidebarEdgeStacks } from "./sidebar/SidebarEdgeStacks";
import { CheckIcon, EllipsisIcon, SnoozedThreadIcon } from "./workbench-icons";

export type ThreadListSectionKind = "working" | "snoozed" | "settled";

export interface SectionStackPlace {
  /** How many sections in its group follow it. */
  after: number;
  /** The folder whose sub-section it is, or null for the list's own sections. */
  folderId: string | null;
  /** Its position among its group's sections. */
  index: number;
}

const SECTIONS: Record<ThreadListSectionKind, { Icon: ComponentType<IconProps>; label: string }> = {
  working: { Icon: EllipsisIcon, label: "Working" },
  snoozed: { Icon: SnoozedThreadIcon, label: "Snoozed" },
  settled: { Icon: CheckIcon, label: "Settled" },
};

/** Longest an opening section waits for its rows' ease to end before giving up on its second scroll. */
const OPEN_SCROLL_WAIT_MS = 2_000;

/** Sized alike in the list and the stacks, so copies sit exactly over their headers. */
const headerClassName = "h-7 px-2";

/**
 * A section's in-list header glows like a mode switch in a thread while its rows show: a hairline and a glow in its
 * colour, fading down behind its rows and out at both edges, reaching past the header's padding. Copies never glow.
 */
const glowClassName = `
  relative before:pointer-events-none before:absolute before:-inset-x-2 before:top-0 before:-z-10 before:h-16
  before:border-t before:opacity-0 before:[border-color:color-mix(in_srgb,currentColor_60%,transparent)]
  before:[background-image:linear-gradient(to_bottom,color-mix(in_srgb,currentColor_18%,transparent),color-mix(in_srgb,currentColor_7%,transparent)_55%,transparent)]
  before:[mask-image:linear-gradient(to_right,transparent,#000_2rem,#000_calc(100%-2rem),transparent)]
  before:transition-opacity before:duration-surface before:ease-surface motion-reduce:before:transition-none
`;
const glowShownClassName = "before:opacity-100 before:duration-surface-exit";

const WORKING_TEXT = getWorkbenchThreadStatusClassName("working");

/** Its header's colour in the list, and its copies' in the stacks. */
const SECTION_TONE: Record<ThreadListSectionKind, { copy: string; header: string }> = {
  working: { copy: `${WORKING_TEXT} hover:brightness-125`, header: WORKING_TEXT },
  snoozed: { copy: "text-fg/muted hover:text-text", header: "text-fg/muted" },
  settled: { copy: "text-fg/muted hover:text-text", header: "text-fg/muted" },
};

const STACK_ID_ATTRIBUTE = "data-section-stack-id";
const STACK_FOLDER_ATTRIBUTE = "data-section-stack-folder";
/** Marks the list whose sections stack, set by StuckSectionHeaders. */
const STACK_ROOT_ATTRIBUTE = "data-section-stack-root";

const COPY_ID_ATTRIBUTE = "data-section-stack-copy";
/** Marks the header of a section that always shows its rows; a closing section's header is its summary. */
const HEADER_ATTRIBUTE = "data-section-header";

/** Browsers that run animations off scroll positions hand headers over to their copies on the scroll itself. */
const SCROLL_DRIVEN = typeof CSS !== "undefined" && CSS.supports("animation-timeline", "view()");

/**
 * A header's slot in one edge stack: `offset` px in from the stack's edge, reached once the header's anchor sits `range`
 * px above the bottom of the scrollport (its scroll timeline's `cover` offset).
 */
interface StackSlot {
  offset: number;
  range: number;
}

/**
 * Where a section's header and its copies sit. Each copy shows while the header is past its slot, which its timeline
 * follows on the scroll itself; a folder's sub-section copy also needs its folder to reach the slot.
 */
interface StackLayout {
  bottom: StackSlot;
  folder: { bottom: number; timeline: string; top: number } | null;
  left: number;
  timeline: string;
  top: StackSlot;
  width: number;
}

const NO_LAYOUTS: ReadonlyMap<string, StackLayout> = new Map();
const StackLayoutsContext = createContext(NO_LAYOUTS);

/** Registers how to close an open section once scrolling lands its header in the bottom stack; returns the unregister. */
type RegisterBottomStackCloser = (id: string, close: () => void) => () => void;
const BottomStackClosersContext = createContext<RegisterBottomStackCloser | null>(null);

/** An opacity flip at `range` px into a timeline's cover range; `end` counts from its end instead. */
function flip (name: "edge-stack-hide" | "edge-stack-show", timeline: string, range: number, end = false) {
  const at = (px: number) => end ? `cover calc(100% - ${px}px)` : `cover ${px}px`;
  return {
    animationFillMode: "both",
    animationName: name,
    animationRange: `${at(range)} ${at(end ? range - 1 : range + 1)}`,
    animationTimeline: timeline,
    // A hard switch at one offset: a fractional scroll offset inside the range must never show both halfway.
    animationTimingFunction: "step-end",
  };
}

function stackId (place: SectionStackPlace, kind: ThreadListSectionKind) {
  return `${place.folderId ?? ""}:${kind}`;
}

/**
 * A section's scroll timeline, named after the section itself: Chrome freezes an animation whose timeline is renamed
 * under it, so a name must never pass to another section as sections come and go.
 */
function sectionTimeline (id: string) {
  const [folderId, kind] = id.split(":");
  return `--section-stack-${folderId || "list"}-${kind}`;
}

interface SectionBaseProps {
  /** Data attributes for the section, such as its sidebar motion key. */
  attributes?: Readonly<Record<`data-${string}`, string>>;
  children: ReactNode;
  count: number;
  /** Drawn at the end of its header and its copies. */
  metadata?: ReactNode;
  place: SectionStackPlace;
  /** Its rows drawn as previews, shown on hover while they are out of sight. */
  preview?: () => ReactNode;
}

/** Working and Snoozed always show their rows; only Settled opens and closes. */
type SectionProps = SectionBaseProps & (
  | { kind: "snoozed" | "working" }
  | { kind: "settled"; onContentHidden?: () => void; onOpenChange: (open: boolean) => void; open: boolean }
);

export default function WorkbenchThreadListSection (props: SectionProps) {
  const { attributes, children, count, kind, metadata, place, preview } = props;
  const collapse = props.kind === "settled" ? props : null;
  const shown = !collapse || collapse.open;
  const dragging = Boolean(useWorkbenchDrag.activePayload());
  // Marks where its header starts, so measuring and scrolling can find the header.
  const anchorRef = useRef<HTMLDivElement>(null);
  const id = stackId(place, kind);
  const layout = useContext(StackLayoutsContext).get(id);
  const registerCloser = useContext(BottomStackClosersContext);
  const closeRef = useRef(collapse?.onOpenChange);
  closeRef.current = collapse?.onOpenChange;
  const open = collapse?.open ?? false;
  useEffect(() => {
    if (!open || !registerCloser) return;
    return registerCloser(id, () => closeRef.current?.(false));
  }, [id, open, registerCloser]);
  const stacks = useSidebarEdgeStacks();
  const { Icon, label } = SECTIONS[kind];
  const tone = SECTION_TONE[kind];
  const header = (previewShown: boolean) => (
    <span
      className="flex w-full min-w-0 items-center gap-2"
      {...tooltip(previewShown && preview ? preview() : null, { interactive: true, placement: "right" })}
    >
      <Icon className="shrink-0" size={14} />
      <span className={`whitespace-nowrap ${capsLabelClassName}`}>
        {label}
        <TickText className="ml-1.5 font-numeric font-normal tracking-normal" text={String(count)} />
      </span>
      {metadata ? <span className="ml-auto inline-flex shrink-0 items-center text-[0.72rem] text-fg/muted">{metadata}</span> : null}
    </span>
  );
  // Fills the header so its glow spans it whole, and hides with it while a copy stands in.
  const glowing = (
    <span className={`flex h-full w-full min-w-0 items-center ${tone.header} ${glowClassName} ${shown ? glowShownClassName : ""}`}>
      {header(!dragging && !shown)}
    </span>
  );
  // While a copy shows, its header hides on the same scroll frame, so the two never both show or both miss. Keyed by
  // timeline, like the copies, so a changed timeline starts fresh animations instead of freezing the old ones.
  const realHeader = layout && SCROLL_DRIVEN ? (
    <span className="flex h-full w-full min-w-0" key={layout.timeline} style={flip("edge-stack-show", layout.timeline, layout.bottom.range)}>
      <span className="flex h-full w-full min-w-0" style={flip("edge-stack-hide", layout.timeline, layout.top.range)}>
        {glowing}
      </span>
    </span>
  ) : glowing;
  const copy = (edge: "bottom" | "top") => {
    if (!layout || !stacks) return null;
    const slot = layout[edge];
    const button = (
      <button
        aria-hidden="true"
        className={`
          pointer-events-none absolute flex min-w-0 cursor-pointer items-center transition-[color,filter] ${tone.copy}
          ${headerClassName} ${SCROLL_DRIVEN ? "" : "opacity-0"}
        `}
        key={layout.timeline}
        onClick={goTo}
        style={{
          [edge]: slot.offset, left: layout.left, width: layout.width,
          // A header resting on its bottom slot stays stacked, so closed sections never switch at the scroll's end.
          ...SCROLL_DRIVEN
            ? flip(edge === "bottom" ? "edge-stack-hide" : "edge-stack-show", layout.timeline, slot.range) : {},
        }}
        tabIndex={-1}
        type="button"
        {...{ [COPY_ID_ATTRIBUTE]: `${edge}:${id}` }}
      >
        {header(!dragging)}
      </button>
    );
    const folder = layout.folder;
    return createPortal(folder && SCROLL_DRIVEN ? (
      <div
        className="absolute inset-x-0"
        key={folder.timeline}
        style={edge === "bottom"
          ? { bottom: 0, ...flip("edge-stack-show", folder.timeline, folder.bottom) }
          : { top: 0, ...flip("edge-stack-hide", folder.timeline, folder.top, true) }}
      >
        {button}
      </div>
    ) : button, edge === "top" ? stacks.top : stacks.bottom);
  };
  /**
   * A copy's click goes to its section, opening it if closed. A copy over its header resting on its own spot toggles it
   * like the header would.
   */
  const goTo = (event: MouseEvent<HTMLButtonElement>) => {
    const anchor = anchorRef.current;
    const summary = anchor ? headerAfter(anchor) : null;
    if (!anchor || !summary) return;
    if (!collapse) {
      scrollToHeader(summary, place.index);
      return;
    }
    if (Math.abs(summary.getBoundingClientRect().top - event.currentTarget.getBoundingClientRect().top) < 1.5) {
      collapse.onOpenChange(!collapse.open);
      if (!collapse.open) requestAnimationFrame(() => scrollWhileOpening(anchor, () => revealRows(summary, place)));
      return;
    }
    if (collapse.open) {
      scrollToHeader(summary, place.index);
      return;
    }
    collapse.onOpenChange(true);
    requestAnimationFrame(() => scrollWhileOpening(anchor, () => scrollToHeader(summary, place.index)));
  };
  /** Opening at its own spot low in the list, it scrolls just far enough to show its rows. */
  const revealOnOpen = (event: MouseEvent) => {
    const anchor = anchorRef.current;
    const summary = anchor ? headerAfter(anchor) : null;
    if (!collapse || collapse.open || !anchor || !summary || !summary.contains(event.target as Node)) return;
    requestAnimationFrame(() => scrollWhileOpening(anchor, () => revealRows(summary, place)));
  };
  return (
    <div className="contents" onClickCapture={revealOnOpen}>
      <div
        aria-hidden="true"
        className="h-0"
        ref={anchorRef}
        style={layout ? { viewTimelineName: layout.timeline } : undefined}
        {...{ [STACK_ID_ATTRIBUTE]: id, ...place.folderId ? { [STACK_FOLDER_ATTRIBUTE]: place.folderId } : {} }}
      />
      {collapse ? (
        <Disclosure
          {...attributes}
          animated
          // Laid out in the list's flex column, its rows would otherwise hold their full height until the ease ends.
          className="contents details-content:min-h-0"
          hideChevron
          onContentHidden={collapse.onContentHidden}
          onToggle={event => collapse.onOpenChange(event.currentTarget.open)}
          open={collapse.open}
          summary={realHeader}
          summaryClassName={`mt-1 ${headerClassName}`}
          summaryContentClassName="flex self-stretch"
        >
          {children}
        </Disclosure>
      ) : (
        <div {...attributes} className="contents">
          <div className={`mt-1 flex min-w-0 ${headerClassName}`} {...{ [HEADER_ATTRIBUTE]: "" }}>{realHeader}</div>
          <div className="min-w-0 max-w-full">{children}</div>
        </div>
      )}
      {copy("top")}
      {copy("bottom")}
    </div>
  );
}

/** A section header inside a stacking list, as measured. */
interface MeasuredHeader {
  anchor: HTMLElement;
  folder: HTMLElement | null;
  folderId: string | null;
  header: HTMLElement;
  id: string;
}

function measuredHeaders (root: Element): MeasuredHeader[] {
  return [...root.querySelectorAll<HTMLElement>(`[${STACK_ID_ATTRIBUTE}]`)].flatMap(anchor => {
    const header = headerAfter(anchor);
    const id = anchor.getAttribute(STACK_ID_ATTRIBUTE);
    if (!header || !id) return [];
    const folderId = anchor.getAttribute(STACK_FOLDER_ATTRIBUTE);
    const folder = folderId ? anchor.closest<HTMLElement>("[data-home-folder]") : null;
    return [{ anchor, folder, folderId, header, id }];
  });
}

/**
 * Lays out the copies of the section headers inside `list` in the scroll area's edge stacks, and tracks as it scrolls
 * which of them stand in for their headers: those take clicks, and the scroll area's fade reaches over them. Where
 * browsers run animations off scroll positions, copies and headers swap on the scroll itself; elsewhere the swap follows
 * the scroll event. Outside edge stacks, nothing stacks.
 */
export function StuckSectionHeaders ({ children, list }: { children: ReactNode; list: RefObject<HTMLElement | null> }) {
  const stacks = useSidebarEdgeStacks();
  const [layouts, setLayouts] = useState(NO_LAYOUTS);
  const tracking = useRef<(() => void) | null>(null);
  const closers = useRef(new Map<string, () => void>());
  const registerCloser = useCallback<RegisterBottomStackCloser>((id, close) => {
    closers.current.set(id, close);
    return () => {
      if (closers.current.get(id) === close) closers.current.delete(id);
    };
  }, []);
  useEffect(() => {
    const root = list.current;
    if (!stacks || !root) {
      setLayouts(NO_LAYOUTS);
      return;
    }
    const { scroller } = stacks;
    root.setAttribute(STACK_ROOT_ATTRIBUTE, "");
    // Measured on layout changes only, so scrolling reads no computed styles.
    let pitch = 0;
    // The content after the list as last laid out; tracking re-lays out once it measures otherwise.
    let trailing = 0;
    /** Only layout changes move slots: they sit at fixed places in the stacks and scroll timelines. */
    const layOut = () => {
      const headers = measuredHeaders(root);
      const first = headers[0]?.header;
      trailing = stackEdges(scroller, root, stacks.padding()).trailing;
      // A list out of sight (in a closed disclosure) or without a box (measured before a resumed page lays out) has
      // nowhere to stack from: its headers would all stack at the bottom, and the fade would reach over the scroller.
      if (!first || !root.checkVisibility() || !root.getBoundingClientRect().height) {
        stacks.scope([]);
        setLayouts(previous => previous.size ? NO_LAYOUTS : previous);
        return;
      }
      pitch = headerPitch(first);
      const margin = headerMargin(first);
      const { bottom: padBottom, top: padTop } = stacks.padding();
      const listCount = headers.filter(entry => !entry.folderId).length;
      const origin = stacks.top.getBoundingClientRect().left;
      const folderTimelines = new Map<HTMLElement, string>();
      const next = new Map<string, StackLayout>();
      for (const entry of headers) {
        const group = headers.filter(other => other.folderId === entry.folderId);
        const index = group.indexOf(entry);
        // A folder's sub-sections stack above a slot for each of the list's own sections.
        const below = group.length - 1 - index + (entry.folderId ? listCount : 0);
        const bottom = { offset: trailing + below * pitch, range: padBottom + trailing + (below + 1) * pitch };
        const top = { offset: index * pitch + margin, range: scroller.clientHeight - padTop - index * pitch };
        let folder: StackLayout["folder"] = null;
        if (entry.folder) {
          const timeline = `--section-stack-folder-${entry.folderId}`;
          folderTimelines.set(entry.folder, timeline);
          folder = { bottom: bottom.range, timeline, top: padTop + (index + 1) * pitch };
        }
        const box = entry.header.getBoundingClientRect();
        next.set(entry.id, { bottom, folder, left: box.left - origin, timeline: sectionTimeline(entry.id), top, width: box.width });
      }
      for (const [folder, timeline] of folderTimelines) folder.style.setProperty("view-timeline-name", timeline);
      stacks.scope([...[...next.values()].map(layout => layout.timeline), ...folderTimelines.values()]);
      setLayouts(previous => sameLayouts(previous, next) ? previous : next);
    };
    // The bottom stack's sections as last tracked; null until first tracked, so mounting never closes a section.
    let stackedBottom: ReadonlySet<string> | null = null;
    /**
     * Which copies stand in for their headers right now. A scroll that newly lands an open section's header in the
     * bottom stack closes it; layout changes never do.
     */
    const track = (scrolled = false) => {
      // Every read happens before any write, so tracking forces at most one layout per scroll.
      const copies = [stacks.top, stacks.bottom].flatMap(stack => [...stack.querySelectorAll<HTMLElement>(`[${COPY_ID_ATTRIBUTE}]`)]);
      const headers = measuredHeaders(root);
      const edges = stackEdges(scroller, root, stacks.padding());
      // A layout measured mid-change (a page resuming) is wrong until the next resize; any scroll that sees it heals it.
      if (edges.trailing !== trailing) layOut();
      const stuck = headers.length ? stuckSectionHeaders(headers.map(entry => {
        const folder = entry.folder?.getBoundingClientRect();
        const placement: SectionHeaderPlacement = {
          folder: entry.folderId && folder ? { bottom: folder.bottom, id: entry.folderId, top: folder.top } : null,
          id: entry.id,
          top: entry.anchor.getBoundingClientRect().top,
        };
        return placement;
      }), { bottom: edges.bottom, pitch, top: edges.top }) : { bottom: [], top: [] };
      let reachBottom = 0;
      let reachTop = 0;
      const placed = copies.map(copy => {
        const [edge, ...rest] = (copy.getAttribute(COPY_ID_ATTRIBUTE) ?? "").split(":");
        const shown = (edge === "top" ? stuck.top : stuck.bottom).includes(rest.join(":"));
        if (shown && edge === "top") reachTop = Math.max(reachTop, copy.offsetTop + copy.offsetHeight);
        else if (shown) reachBottom = Math.max(reachBottom, -copy.offsetTop);
        return { copy, shown };
      });
      for (const { copy, shown } of placed) {
        copy.style.pointerEvents = shown ? "auto" : "";
        if (!SCROLL_DRIVEN) copy.style.opacity = shown ? "1" : "";
      }
      stacks.reach("top", reachTop || null);
      stacks.reach("bottom", reachBottom || null);
      const bottom = new Set(stuck.bottom);
      if (scrolled && stackedBottom) {
        for (const id of bottom) if (!stackedBottom.has(id)) closers.current.get(id)?.();
      }
      stackedBottom = bottom;
    };
    const trackScroll = () => track(true);
    const refresh = () => {
      layOut();
      track();
    };
    // A page coming back into view may have been measured before it laid out again, so it measures once it has.
    let returnFrame = 0;
    const remeasureOnReturn = () => {
      cancelAnimationFrame(returnFrame);
      if (document.visibilityState === "visible") returnFrame = requestAnimationFrame(refresh);
    };
    tracking.current = track;
    layOut();
    scroller.addEventListener("scroll", trackScroll, { passive: true });
    // A disclosure around the list hides it without resizing it, once it has eased shut.
    const disclosures = new MutationObserver(refresh);
    disclosures.observe(scroller, { attributeFilter: ["open", DISCLOSURE_EASING_ATTRIBUTE], subtree: true });
    document.addEventListener("visibilitychange", remeasureOnReturn);
    const observer = new ResizeObserver(refresh);
    observer.observe(root);
    observer.observe(scroller);
    return () => {
      tracking.current = null;
      root.removeAttribute(STACK_ROOT_ATTRIBUTE);
      stacks.reach("top", null);
      stacks.reach("bottom", null);
      scroller.removeEventListener("scroll", trackScroll);
      disclosures.disconnect();
      document.removeEventListener("visibilitychange", remeasureOnReturn);
      cancelAnimationFrame(returnFrame);
      observer.disconnect();
    };
  }, [list, stacks]);
  // Copies render after their layout lands, so tracking reruns once they exist.
  useEffect(() => tracking.current?.(), [layouts]);
  return (
    <BottomStackClosersContext value={registerCloser}>
      <StackLayoutsContext value={layouts}>{children}</StackLayoutsContext>
    </BottomStackClosersContext>
  );
}

function sameLayouts (left: ReadonlyMap<string, StackLayout>, right: ReadonlyMap<string, StackLayout>) {
  return left.size === right.size && [...right].every(([id, layout]) => JSON.stringify(left.get(id)) === JSON.stringify(layout));
}

/** The header following a section's anchor: its disclosure's summary, or its plain header. */
function headerAfter (anchor: Element): HTMLElement | null {
  return anchor.nextElementSibling?.querySelector<HTMLElement>(`:scope > summary, :scope > [${HEADER_ATTRIBUTE}]`) ?? null;
}

function scrollParent (element: Element | null): Element | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

/** Scrolls a section's header to the top, below the stacked headers of the sections before it, with its rows under it. */
function scrollToHeader (header: HTMLElement, index: number) {
  const scroller = scrollParent(header);
  return scroller ? scrollBy(scroller, headerTopDistance(scroller, header, index)) : false;
}

/** Smoothly scrolls by `distance` when there is anywhere to go; reports whether it scrolled. */
function scrollBy (scroller: Element, distance: number) {
  const top = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + distance));
  if (Math.abs(top - scroller.scrollTop) <= 1) return false;
  scroller.scrollTo({ behavior: "smooth", top });
  return true;
}

/** The space above a header, which its copy in a stack keeps too. */
function headerMargin (header: HTMLElement) {
  return Number.parseFloat(getComputedStyle(header).marginTop) || 0;
}

/** How far apart headers stack: one header and the space above it, as the list spaces them. */
function headerPitch (header: HTMLElement) {
  return header.offsetHeight + headerMargin(header);
}

/**
 * Where the stacks' slots start at each edge, in viewport space. The bottom stack rests where the list's own headers
 * land when scrolled to the end, `trailing` above the scroller's padding: the content after the list.
 */
function stackEdges (scroller: Element, root: Element, padding: { bottom: number; top: number }) {
  const box = scroller.getBoundingClientRect();
  const contentEnd = box.top + scroller.clientTop + scroller.scrollHeight - scroller.scrollTop - padding.bottom;
  const trailing = Math.max(0, Math.round(contentEnd - root.getBoundingClientRect().bottom));
  return { bottom: box.bottom - padding.bottom - trailing, top: box.top + padding.top, trailing };
}

function scrollerPadding (scroller: Element) {
  const style = getComputedStyle(scroller);
  return { bottom: Number.parseFloat(style.paddingBottom) || 0, top: Number.parseFloat(style.paddingTop) || 0 };
}

/** How far a header sits below its slot in the top stack. */
function headerTopDistance (scroller: Element, header: HTMLElement, index: number) {
  const top = scroller.getBoundingClientRect().top + (Number.parseFloat(getComputedStyle(scroller).paddingTop) || 0);
  return header.getBoundingClientRect().top - headerMargin(header) - top - index * headerPitch(header);
}

/**
 * Scrolls a header's rows into view above the stacked headers of the sections after it, but never past bringing the
 * header itself to the top.
 */
function revealRows (header: HTMLElement, place: SectionStackPlace) {
  const scroller = scrollParent(header);
  const rows = header.nextElementSibling;
  if (!scroller || !rows) return false;
  const root = header.closest(`[${STACK_ROOT_ATTRIBUTE}]`);
  const bottom = root ? stackEdges(scroller, root, scrollerPadding(scroller)).bottom
    : scroller.getBoundingClientRect().bottom - (Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
  const visibleBottom = bottom - place.after * headerPitch(header);
  const rowsBottom = header.getBoundingClientRect().bottom + rows.getBoundingClientRect().height;
  const distance = Math.min(rowsBottom - visibleBottom, headerTopDistance(scroller, header, place.index));
  return distance > 0 && scrollBy(scroller, distance);
}

/**
 * Scrolls now, then once more when its rows finish easing open: until then the list is shorter, so the first scroll
 * may stop at its end, or have nowhere to go at all.
 */
function scrollWhileOpening (anchor: HTMLElement, scroll: () => void) {
  scroll();
  const details = anchor.nextElementSibling;
  if (!(details instanceof HTMLDetailsElement)) return;
  // Its toggle event, which starts the ease, may still be queued, so it waits to see the ease start before its end.
  let easing = details.hasAttribute(DISCLOSURE_EASING_ATTRIBUTE);
  const observer = new MutationObserver(() => {
    if (details.hasAttribute(DISCLOSURE_EASING_ATTRIBUTE)) {
      easing = true;
      return;
    }
    if (!easing) return;
    observer.disconnect();
    if (details.open) scroll();
  });
  observer.observe(details, { attributeFilter: [DISCLOSURE_EASING_ATTRIBUTE] });
  setTimeout(() => observer.disconnect(), OPEN_SCROLL_WAIT_MS);
}

/**
 * The height `main` must at least take, at the scroll's start, for the list's own section headers after it to rest in
 * their slots of the bottom stack, their rows below the fold. It gives way as the list above them grows; their own rows
 * never change it.
 */
export function useRestingSectionsMinHeight (main: RefObject<HTMLElement | null>, element: RefObject<HTMLElement | null>) {
  const [minHeight, setMinHeight] = useState(0);
  useEffect(() => {
    const list = element.current;
    const area = main.current;
    const scroller = scrollParent(list);
    if (!list || !area || !scroller) return;
    const measure = () => {
      const anchors = list.querySelectorAll<HTMLElement>(`[${STACK_ID_ATTRIBUTE}]:not([${STACK_FOLDER_ATTRIBUTE}])`);
      const first = anchors[0];
      const header = first ? headerAfter(first) : null;
      if (!first || !header) {
        setMinHeight(0);
        return;
      }
      const padding = scrollerPadding(scroller);
      const room = scroller.clientHeight - padding.top - padding.bottom;
      const contentTop = scroller.getBoundingClientRect().top + scroller.clientTop + padding.top - scroller.scrollTop;
      // What follows the list, out to the scroller: each ancestor's room below it, padding, borders and margins included.
      let below = 0;
      let inner: HTMLElement = list;
      for (let parent = list.parentElement; parent; parent = parent.parentElement) {
        if (parent === scroller) {
          below += Number.parseFloat(getComputedStyle(inner).marginBottom) || 0;
          break;
        }
        if (getComputedStyle(parent).display === "contents") continue;
        below += parent.getBoundingClientRect().bottom - inner.getBoundingClientRect().bottom;
        inner = parent;
      }
      // The first header's anchor rests this far down: its whole group stacked above what follows the list.
      const resting = room - below - anchors.length * headerPitch(header);
      const shortBy = resting - (first.getBoundingClientRect().top - contentTop);
      // Rounded up, so the headers land on or just past their slots, where they count as stacked.
      const next = Math.max(0, Math.ceil(area.getBoundingClientRect().height + shortBy));
      setMinHeight(previous => previous === next ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const watched of [scroller, list, ...scroller.children]) observer.observe(watched);
    return () => observer.disconnect();
  }, [element, main]);
  return minHeight;
}
