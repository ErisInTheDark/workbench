/*
 * Exports:
 * - default Tooltip: the delayed, surface-styleable portal tooltip DelegatedTooltips binds to one hovered anchor element,
 *   opening right of, above or below it within its owner document's viewport. A context menu on the anchor closes it; empty content never opens. An anchor
 *   inside another tooltip's surface opens one layer higher and keeps that tooltip open while the pointer is on it. Inside
 *   a warm section that just showed a tooltip, it opens without the delay. It fades in and out, and glides from a warm neighbour's spot when taking over from it (tooltip-motion).
 *   Open state, exclusivity and pointer safety live in tooltip-layers. Hover content comes from `tooltip()`. The surface
 *   carries its anchor's `--transcript-scale`, so `text-transcript` content reads at the thread's Text size.
 */
"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useOwnerDocument, type OwnerDocument } from "./owner-document";
import { TOOLTIP_SURFACE_ATTRIBUTE, TOOLTIP_WARM_SECTION_ATTRIBUTE, tooltipAnchorLayer } from "./tooltip-attributes";
import {
  getTooltipPosition,
  isTooltipPointerSupported,
  isPointWithinTooltipArea,
  type TooltipPlacement,
} from "./tooltip-geometry";
import { tooltipLayers } from "./tooltip-layers";
import { animateTooltipEnter, animateTooltipExit } from "./tooltip-motion";

const DEFAULT_DELAY_MS = 500;
const HOVER_DISTANCE_PX = 12;
const BASE_LAYER_Z_INDEX = 90;
/** Portals land under the document root's scale of 1, so the anchor's transcript scale is carried onto the surface. */
const TRANSCRIPT_SCALE = "--transcript-scale";

interface TooltipPosition {
  left: number;
  maxHeight: number;
  maxWidth: number;
  ready: boolean;
  top: number;
}

const SURFACE_MARKER = { [TOOLTIP_SURFACE_ATTRIBUTE]: "" };
const layerHosts = new WeakMap<Document, Map<number, HTMLElement>>();
/** Which open tooltip each surface belongs to, so anchors inside it know their owner. */
const surfaceOwners = new WeakMap<Element, symbol>();

/** Each layer is one fixed, pointer-transparent host per document, stacked above the layer below it. */
function getLayerHost(owner: Document, layer: number) {
  const hosts = layerHosts.get(owner) ?? new Map<number, HTMLElement>();
  layerHosts.set(owner, hosts);
  const existing = hosts.get(layer);
  if (existing?.isConnected) return existing;
  const host = owner.createElement("div");
  host.dataset.tooltipLayer = String(layer);
  host.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${BASE_LAYER_Z_INDEX + layer}`;
  owner.body.append(host);
  hosts.set(layer, host);
  return host;
}

function viewport(owner: OwnerDocument) {
  const view = owner.window();
  return {
    viewportHeight: view.visualViewport?.height ?? owner.document().documentElement.clientHeight ?? view.innerHeight,
    viewportWidth: view.visualViewport?.width ?? owner.document().documentElement.clientWidth ?? view.innerWidth,
  };
}

function samePosition(a: TooltipPosition, b: TooltipPosition) {
  return a.left === b.left && a.top === b.top && a.maxHeight === b.maxHeight && a.maxWidth === b.maxWidth && a.ready === b.ready;
}

/** Runs `run` at most once per frame. Scroll and pointer events dispatch before that frame's callbacks, so nothing lags a paint. */
function frameCoalesced(view: Window, run: () => void) {
  let frame: number | null = null;
  return {
    schedule: () => {
      if (frame !== null) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        run();
      });
    },
    cancel: () => {
      if (frame !== null) view.cancelAnimationFrame(frame);
      frame = null;
    },
  };
}

function warmSection(anchor: Element) {
  return anchor.closest(`[${TOOLTIP_WARM_SECTION_ATTRIBUTE}]`);
}

function anchorOwner(anchor: Element) {
  const surface = anchor.closest(`[${TOOLTIP_SURFACE_ATTRIBUTE}]`);
  return surface ? surfaceOwners.get(surface) ?? null : null;
}

export default function Tooltip({
  anchor,
  content,
  delayMs = DEFAULT_DELAY_MS,
  interactive = false,
  placement = "right",
  surfaceClassName = "",
}: {
  anchor: Element;
  content: ReactNode;
  delayMs?: number;
  interactive?: boolean;
  placement?: TooltipPlacement;
  surfaceClassName?: string;
}) {
  const enabled = content !== null && content !== undefined && content !== false && content !== "";
  const owner = useOwnerDocument();
  const ownerRef = useRef(Symbol("workbench-tooltip"));
  const id = ownerRef.current;
  const surfaceRef = useRef<HTMLDivElement>(null);
  const showTimerRef = useRef<number | null>(null);
  const [mounted, setMounted] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const [transcriptScale, setTranscriptScale] = useState<string | undefined>(undefined);
  const [trackingPointer, setTrackingPointer] = useState(false);
  const [visible, setVisible] = useState(false);
  const tooltipId = useId();

  const clearShowTimer = useCallback(() => {
    if (showTimerRef.current === null) return;
    window.clearTimeout(showTimerRef.current);
    showTimerRef.current = null;
  }, []);

  const enteredRef = useRef(false);

  /** Plays a shown surface out once, whether it closes or its anchor's tooltip unmounts for a neighbour's. */
  const leave = useCallback(() => {
    const panel = surfaceRef.current;
    if (panel && enteredRef.current) animateTooltipExit(panel, warmSection(anchor));
    enteredRef.current = false;
  }, [anchor]);
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  // Layout cleanup runs before the portal's surface leaves the document, so it can still be copied out.
  useLayoutEffect(() => () => leaveRef.current(), []);

  /** Called by the registry once this tooltip and everything it held open are closed. */
  const reset = useCallback(() => {
    leave();
    clearShowTimer();
    setPosition(null);
    setTrackingPointer(false);
    setVisible(false);
  }, [clearShowTimer, leave]);

  const hide = useCallback(() => {
    if (tooltipLayers.isOpen(id)) tooltipLayers.close(id);
    else reset();
  }, [id, reset]);

  const isPointerLocallySafe = useCallback((x: number, y: number) => isPointWithinTooltipArea(
    x,
    y,
    anchor.getBoundingClientRect(),
    surfaceRef.current?.getBoundingClientRect() ?? null,
    HOVER_DISTANCE_PX,
    interactive,
  ), [anchor, interactive]);

  const show = useCallback(() => {
    if (!enabled) return;
    clearShowTimer();
    if (tooltipLayers.isOpen(id)) return;
    tooltipLayers.open({ id, layer: tooltipAnchorLayer(anchor), owner: anchorOwner(anchor), section: warmSection(anchor) }, { close: reset, isPointerLocallySafe });
    setPosition({
      ...getTooltipPosition({ placement, tooltipHeight: 0, triggerRect: anchor.getBoundingClientRect(), ...viewport(owner) }),
      ready: false,
    });
    setTranscriptScale(getComputedStyle(anchor).getPropertyValue(TRANSCRIPT_SCALE) || undefined);
    setTrackingPointer(true);
    setVisible(true);
  }, [anchor, clearShowTimer, enabled, id, isPointerLocallySafe, owner, placement, reset]);

  const beginShowing = useCallback(() => {
    if (!enabled) return;
    setTrackingPointer(true);
    if (visible || showTimerRef.current !== null) return;
    if (tooltipLayers.isWarm(warmSection(anchor))) show();
    else showTimerRef.current = window.setTimeout(show, Math.max(0, delayMs));
  }, [anchor, delayMs, enabled, show, visible]);

  const reconcilePointer = useCallback((x: number, y: number) => {
    if (tooltipLayers.isOpen(id) ? !tooltipLayers.isPointerSafe(id, x, y) : !isPointerLocallySafe(x, y)) hide();
  }, [hide, id, isPointerLocallySafe]);

  const handlers = useRef({ beginShowing, hide, reconcilePointer });
  handlers.current = { beginShowing, hide, reconcilePointer };

  useEffect(() => {
    setMounted(true);
    return () => {
      clearShowTimer();
      if (tooltipLayers.isOpen(id)) tooltipLayers.close(id);
    };
  }, [clearShowTimer, id]);

  useEffect(() => {
    if (!enabled) hide();
  }, [enabled, hide]);

  useEffect(() => {
    if (!trackingPointer) return;
    const view = owner.window();
    const page = owner.document();
    let pointer = { x: 0, y: 0 };
    const reconcile = frameCoalesced(view, () => handlers.current.reconcilePointer(pointer.x, pointer.y));
    const handleMouseMove = (event: globalThis.MouseEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
      reconcile.schedule();
    };
    page.addEventListener("mousemove", handleMouseMove, { passive: true });
    view.addEventListener("blur", hide);
    return () => {
      reconcile.cancel();
      page.removeEventListener("mousemove", handleMouseMove);
      view.removeEventListener("blur", hide);
    };
  }, [hide, owner, trackingPointer]);

  useEffect(() => {
    if (!visible || !interactive) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const page = owner.document();
    page.addEventListener("keydown", handleKeyDown);
    return () => page.removeEventListener("keydown", handleKeyDown);
  }, [hide, interactive, owner, visible]);

  useLayoutEffect(() => {
    const panel = surfaceRef.current;
    if (!visible || !panel) return;
    surfaceOwners.set(panel, id);

    const updatePosition = () => {
      const measured = panel.getBoundingClientRect();
      const next = {
        ...getTooltipPosition({
          placement,
          tooltipHeight: panel.scrollHeight + measured.height - panel.clientHeight,
          tooltipWidth: measured.width,
          triggerRect: anchor.getBoundingClientRect(),
          ...viewport(owner),
        }),
        ready: true,
      };
      setPosition(previous => previous && samePosition(previous, next) ? previous : next);
    };

    updatePosition();
    const view = owner.window();
    const update = frameCoalesced(view, updatePosition);
    const schedule = update.schedule;
    // Resize observations arrive after this frame's callbacks, so a deferred measure would paint one frame late.
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updatePosition);
    resizeObserver?.observe(panel);
    view.addEventListener("resize", schedule);
    view.addEventListener("scroll", schedule, true);
    view.visualViewport?.addEventListener("resize", schedule);
    view.visualViewport?.addEventListener("scroll", schedule);
    return () => {
      update.cancel();
      resizeObserver?.disconnect();
      view.removeEventListener("resize", schedule);
      view.removeEventListener("scroll", schedule, true);
      view.visualViewport?.removeEventListener("resize", schedule);
      view.visualViewport?.removeEventListener("scroll", schedule);
    };
  }, [anchor, id, owner, placement, visible]);

  const ready = Boolean(visible && position?.ready);
  useLayoutEffect(() => {
    const panel = surfaceRef.current;
    if (!ready || !panel || enteredRef.current) return;
    enteredRef.current = true;
    animateTooltipEnter(panel, warmSection(anchor));
  }, [anchor, ready]);

  useLayoutEffect(() => {
    const enter = (event: Event) => {
      if (event instanceof PointerEvent && isTooltipPointerSupported(event.pointerType)) handlers.current.beginShowing();
    };
    const leave = (event: Event) => {
      if (event instanceof PointerEvent && isTooltipPointerSupported(event.pointerType)) handlers.current.reconcilePointer(event.clientX, event.clientY);
    };
    // A context menu opening on the anchor replaces its hover card instead of stacking under it.
    const contextMenu = () => handlers.current.hide();
    anchor.addEventListener("pointerenter", enter);
    anchor.addEventListener("pointerleave", leave);
    anchor.addEventListener("contextmenu", contextMenu);
    // DelegatedTooltips mounts this on the hover that found the anchor, after its pointerenter already fired. `:hover`
    // cannot confirm it: Chromium never sets it inside nested frames (vis previews); a pointer already gone is caught by
    // the next mouse move.
    handlers.current.beginShowing();
    return () => {
      anchor.removeEventListener("pointerenter", enter);
      anchor.removeEventListener("pointerleave", leave);
      anchor.removeEventListener("contextmenu", contextMenu);
    };
  }, [anchor]);

  useEffect(() => {
    if (!enabled || !visible) return;
    const reference = interactive ? "aria-controls" : "aria-describedby";
    const previous = [reference, "aria-expanded"].map(name => [name, anchor.getAttribute(name)] as const);
    anchor.setAttribute(reference, [anchor.getAttribute(reference), tooltipId].filter(Boolean).join(" "));
    if (interactive) anchor.setAttribute("aria-expanded", "true");
    return () => {
      for (const [name, value] of previous) {
        if (value === null) anchor.removeAttribute(name);
        else anchor.setAttribute(name, value);
      }
    };
  }, [anchor, enabled, interactive, tooltipId, visible]);

  const tooltipStyle: CSSProperties | undefined = position ? {
    [TRANSCRIPT_SCALE]: transcriptScale,
    left: position.left,
    maxHeight: position.maxHeight,
    maxWidth: position.maxWidth,
    top: position.top,
    visibility: position.ready ? "visible" : "hidden",
  } as CSSProperties : undefined;

  if (!enabled || !visible || !mounted || !position) return null;
  return createPortal(
    <div
      id={tooltipId}
      ref={surfaceRef}
      role={interactive ? "dialog" : "tooltip"}
      aria-modal={interactive ? false : undefined}
      {...SURFACE_MARKER}
      className={`
        scrollbar-hover-reveal fixed flex w-max flex-col overflow-x-hidden overflow-y-auto rounded-[1.1rem] border border-[color-mix(in srgb, var(--text) 10%, transparent)] bg-overlay-glass px-3 py-2.5 text-sm text-text shadow-float backdrop-blur-xl
        ${interactive ? "pointer-events-auto" : "pointer-events-none"}
        ${surfaceClassName}
      `}
      style={tooltipStyle}
      onClick={interactive ? event => event.stopPropagation() : undefined}
      onContextMenu={interactive ? event => event.stopPropagation() : undefined}
      onKeyDown={interactive ? event => {
        event.stopPropagation();
        if (event.key === "Escape") hide();
      } : undefined}
      onKeyUp={interactive ? event => event.stopPropagation() : undefined}
      onPointerDown={interactive ? event => event.stopPropagation() : undefined}
      onPointerUp={interactive ? event => event.stopPropagation() : undefined}
    >
      {content}
    </div>,
    getLayerHost(owner.document(), tooltipAnchorLayer(anchor)),
  );
}
