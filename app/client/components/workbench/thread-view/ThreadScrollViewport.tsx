/*
 * Exports:
 * - default ThreadScrollViewport: own normal-flow end snapping, end placement (initial, then whenever the reader follows the end across layout changes), the reader's anchored position across every layout change (controls activated above the end stay put, end following paused, until the reader moves), the `data-thread-scroll-following` flag end snapping and docked chrome share, gliding back to the end on request, the viewport's jump owner and layer with gliding or flying to content (the reader's own scrolling takes over either), a stationary overlay over the visible viewport, gesture-safe correction, and clipping content above unrevealed history.
 * - ThreadScrollViewportOverlay: draw stationary chrome in the nearest scroll viewport's overlay.
 * - ThreadScrollViewportEnd: register the committed end of the nearest scroll viewport.
 */
"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import {
  didThreadScrollReattach,
  isThreadScrollAtEnd,
  resolveThreadScrollDirection,
  resolveThreadScrollProximity,
  resolveThreadTouchScrollDirection,
  type ThreadScrollDirection,
  type ThreadScrollMetrics,
  type ThreadScrollProximity,
} from "./thread-scroll-snap";
import ThreadEndPlacementController from "./ThreadEndPlacementController";
import ThreadJumpController from "./jump/ThreadJumpController";
import { THREAD_GLIDE_REACH_VIEWPORTS } from "./jump/thread-jump-anchors";
import ThreadJumpLayer from "./jump/ThreadJumpLayer";
import ThreadReadingAnchorController, {
  getThreadContentOffset, pickThreadActivationAnchor, pickThreadReadingAnchor,
} from "./ThreadReadingAnchorController";
import ThreadScrollSettleController from "./ThreadScrollSettleController";
import {
  ThreadScrollViewportContext,
  useThreadScrollViewportContext,
  type ThreadScrollViewportContextValue,
} from "./thread-scroll-viewport-context";
import ThreadViewportVisibilityController from "./ThreadViewportVisibilityController";

interface ThreadScrollViewportProps {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  enabled?: boolean;
  onScrollIntent?: (direction: ThreadScrollDirection, travelPx: number) => void;
  onTouchActivityChange?: (active: boolean) => void;
  resetKey: string;
}

interface ActiveThreadScrollViewportProps extends Omit<ThreadScrollViewportProps, "enabled" | "resetKey"> {
  forwardedRef: ForwardedRef<HTMLDivElement>;
}

// Back-to-back flings never settle, so the reserve must outlast a whole flinging session of history arriving above.
// An empty spacer costs no paint, and this stays far below WebKit's ~33M px layout limit.
const THREAD_SCROLL_TOUCH_RESERVE_PX = 1_000_000;
const THREAD_SCROLL_DOWN_KEYS = new Set(["ArrowDown", "End", "PageDown"]);
const THREAD_SCROLL_UP_KEYS = new Set(["ArrowUp", "Home", "PageUp"]);
/** Where a revealed element lands, as a fraction of the viewport from its top. */
const THREAD_REVEAL_TOP_FRACTION = 0.18;
const THREAD_REVEAL_GLIDE_MS = 900;
const THREAD_FLIGHT_VIEWPORTS_PER_SECOND = 7;
const THREAD_FLIGHT_LAUNCH_MS = 420;
const THREAD_FLIGHT_LANDING_MS = 560;

function easeInOut (progress: number) {
  return progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
}

function prefersReducedMotion () {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function joinClasses (...values: Array<string | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

function assignRef<T> (ref: ForwardedRef<T>, value: T | null) {
  if (typeof ref === "function") {
    ref(value);
    return;
  }
  if (ref) ref.current = value;
}

function readScrollMetrics (viewport: HTMLDivElement, endTarget: HTMLElement | null): ThreadScrollMetrics {
  return {
    clientHeight: viewport.clientHeight,
    scrollHeight: viewport.scrollHeight,
    scrollTop: viewport.scrollTop,
    endOffsetPx: endTarget
      ? Math.max(0, viewport.scrollHeight - viewport.scrollTop
        - (endTarget.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top))
      : 0,
  };
}

/** Older turns can still load, or the topmost progressive window still hides chunks. */
function hasThreadContentAbove (content: HTMLElement) {
  return Boolean(content.querySelector("[data-thread-history-above]"))
    || Boolean(content.querySelector("[data-thread-progressive-window]")?.hasAttribute("data-thread-progressive-hidden"));
}

// Only the top edge clips; the other edges sit far out so overflowing popovers and shadows stay visible.
const THREAD_REVEAL_CLIP_OUTSET_PX = 100_000;

/**
 * Everything above the last window still hiding chunks is older than those chunks, so showing it would put
 * disconnected content above a hole. Clip it until reveals connect it; the reader sees blank, never wrong order.
 * Only the transcript is clipped: sticky chrome sharing the scroll content must stay visible.
 */
function clipAboveRevealFrontier (content: HTMLElement) {
  const hidden = content.querySelectorAll("[data-thread-progressive-hidden]");
  const frontier = hidden[hidden.length - 1];
  const transcript = frontier?.closest<HTMLElement>("[data-thread-transcript]") ?? null;
  for (const element of content.querySelectorAll<HTMLElement>("[data-thread-transcript]")) {
    const top = element === transcript && frontier
      ? frontier.getBoundingClientRect().top - element.getBoundingClientRect().top : 0;
    const outset = THREAD_REVEAL_CLIP_OUTSET_PX;
    const clip = top > 0 ? `inset(${top}px -${outset}px -${outset}px -${outset}px)` : "";
    if (element.style.clipPath !== clip) element.style.clipPath = clip;
  }
}

function isInteractiveScrollKeyTarget (target: EventTarget | null) {
  return target instanceof HTMLElement
    && Boolean(target.closest("a,button,input,select,textarea,[contenteditable='true']"));
}

function ActiveThreadScrollViewport ({
  children,
  className,
  contentClassName,
  forwardedRef,
  onScrollIntent,
  onTouchActivityChange,
}: ActiveThreadScrollViewportProps) {
  const [jumps] = useState(() => new ThreadJumpController());
  const [overlayHost, setOverlayHost] = useState<HTMLDivElement | null>(null);
  const glideRef = useRef<{ cancel: () => void } | null>(null);
  const directionRef = useRef<ThreadScrollDirection>("down");
  const proximityRef = useRef<ThreadScrollProximity>("far");
  const heldRef = useRef(false);
  const endTargetRef = useRef<HTMLElement | null>(null);
  const endPlacementRef = useRef<ThreadEndPlacementController | null>(null);
  const endPlacement = endPlacementRef.current ??= new ThreadEndPlacementController();
  const pointerScrollActiveRef = useRef(false);
  const pointerScrollMovedRef = useRef(false);
  const previousScrollTopRef = useRef(0);
  const touchClientYRef = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const reserveRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const wasAtEndRef = useRef(true);
  const bottomListeners = useRef(new Set<() => void>());
  const readerMovedListeners = useRef(new Set<() => void>());
  const visibility = useRef<ThreadViewportVisibilityController | null>(null);
  const progressiveWindowStartsRef = useRef(new Map<string, string>());
  // End snapping and the docked bottom UI both assume the reader is carried to the end; one flag keeps them agreeing.
  const isFollowing = useCallback(
    () => directionRef.current === "down" && proximityRef.current === "near" && !heldRef.current, []);
  const syncFollowing = useCallback((viewport: HTMLDivElement) => {
    const following = isFollowing();
    if (following === (viewport.dataset.threadScrollFollowing === "true")) return;
    if (following) viewport.dataset.threadScrollFollowing = "true";
    else delete viewport.dataset.threadScrollFollowing;
  }, [isFollowing]);
  const syncScrollProximity = useCallback((viewport: HTMLDivElement): ThreadScrollProximity => {
    const metrics = readScrollMetrics(viewport, endTargetRef.current);
    const reattached = didThreadScrollReattach(wasAtEndRef.current, metrics);
    wasAtEndRef.current = isThreadScrollAtEnd(metrics);
    const proximity = resolveThreadScrollProximity(metrics);
    proximityRef.current = proximity;
    syncFollowing(viewport);
    if (reattached) bottomListeners.current.forEach(listener => listener());
    return proximity;
  }, [syncFollowing]);
  const settleRef = useRef<ThreadScrollSettleController | null>(null);
  const settle = settleRef.current ??= new ThreadScrollSettleController({
    schedule: (callback, delayMs) => {
      const timer = window.setTimeout(callback, delayMs);
      return () => window.clearTimeout(timer);
    },
    readScrollTop: () => viewportRef.current?.scrollTop ?? 0,
    readScrollMax: () => {
      const viewport = viewportRef.current;
      return viewport ? viewport.scrollHeight - viewport.clientHeight : 0;
    },
    scrollTo: (top) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      viewport.scrollTop = top;
      previousScrollTopRef.current = viewport.scrollTop;
      syncScrollProximity(viewport);
    },
    setContentOffset: (offsetPx) => {
      const content = contentRef.current;
      if (content) content.style.marginTop = offsetPx ? `${offsetPx}px` : "";
    },
    setScrollLocked: (locked) => {
      const viewport = viewportRef.current;
      if (viewport) viewport.style.overflowY = locked ? "hidden" : "";
    },
    setReserve: (heightPx) => {
      const reserve = reserveRef.current;
      if (reserve) reserve.style.height = heightPx ? `${heightPx}px` : "";
    },
    // Only touch scrolling needs it: wheel and trackpad corrections are plain scroll writes that already hold position.
    readReserveTarget: () => {
      const content = contentRef.current;
      return content && window.matchMedia("(pointer: coarse)").matches && hasThreadContentAbove(content)
        ? THREAD_SCROLL_TOUCH_RESERVE_PX : 0;
    },
  });
  const anchorRef = useRef<ThreadReadingAnchorController<HTMLElement> | null>(null);
  const anchor = anchorRef.current ??= new ThreadReadingAnchorController<HTMLElement>({
    pick: () => viewportRef.current && contentRef.current
      ? pickThreadReadingAnchor(viewportRef.current, contentRef.current) : null,
    offset: (element) => {
      const content = contentRef.current;
      return content && element.isConnected && content.contains(element) ? getThreadContentOffset(element, content) : null;
    },
    shift: delta => settle.shift(delta),
    readScroll: () => {
      const viewport = viewportRef.current;
      return viewport ? { max: viewport.scrollHeight - viewport.clientHeight, top: viewport.scrollTop } : { max: 0, top: 0 };
    },
  });
  useEffect(() => () => {
    visibility.current?.dispose();
    visibility.current = null;
  }, []);
  useEffect(() => () => settle.dispose(), [settle]);

  /** True when it placed the reader. Only settled: in flight, corrections belong to the settle reserve. */
  const placeViewportAtEnd = useCallback((following = isFollowing()) => {
    const viewport = viewportRef.current;
    const endTarget = endTargetRef.current;
    if (!viewport || !endTarget || !settle.settled
      || !endPlacement.shouldPlace(viewport.contains(endTarget), following)) return false;
    viewport.scrollTop += endTarget.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top - viewport.clientHeight;
    previousScrollTopRef.current = viewport.scrollTop;
    syncScrollProximity(viewport);
    return true;
  }, [endPlacement, isFollowing, settle, syncScrollProximity]);
  // Snapping alone does not carry a following reader across content that collapses and remounts (a reconnect reloading
  // the transcript): the new end is never snapped to, and docked chrome would float over the transcript. Following is
  // read before the anchor corrects, since that correction's scroll would otherwise read as having left the end.
  const reconcileLayout = useCallback(() => {
    const following = isFollowing();
    anchor.reconcile();
    if (placeViewportAtEnd(following)) return;
    const viewport = viewportRef.current;
    if (viewport && endTargetRef.current && settle.settled) syncScrollProximity(viewport);
  }, [anchor, isFollowing, placeViewportAtEnd, settle, syncScrollProximity]);

  // The caller's ref is handed the scroller apart from attaching it: a new ref each render must never re-attach the
  // scroller, which re-places it at the end.
  const forwarded = useRef(forwardedRef);
  const setViewportRef = useCallback((viewport: HTMLDivElement | null) => {
    viewportRef.current = viewport;
    previousScrollTopRef.current = viewport?.scrollTop ?? 0;
    assignRef(forwarded.current, viewport);
    if (viewport) syncScrollProximity(viewport);
    placeViewportAtEnd();
  }, [placeViewportAtEnd, syncScrollProximity]);
  useLayoutEffect(() => {
    if (forwarded.current === forwardedRef) return;
    assignRef(forwarded.current, null);
    forwarded.current = forwardedRef;
    assignRef(forwardedRef, viewportRef.current);
  }, [forwardedRef]);

  const contextValue = useMemo<ThreadScrollViewportContextValue>(() => ({
    entryMotion: null,
    activityRuns: null,
    jumps,
    overlayHost,
    progressiveWindowing: true,
    progressiveWindowStarts: progressiveWindowStartsRef.current,
    getViewport: () => viewportRef.current,
    reconcileLayout,
    observeContent: (element, listener, range = "viewport") => {
      const root = viewportRef.current;
      if (!root) return () => { };
      visibility.current ??= new ThreadViewportVisibilityController({
        root,
        intersection: (callback, observedRange, rootMarginPx) => new IntersectionObserver(callback, {
          root,
          rootMargin: observedRange === "viewport" ? "0px" : `${rootMarginPx}px 0px`,
        }),
        resize: callback => new ResizeObserver(callback),
      });
      return visibility.current.observe(element, listener, range);
    },
    onBottomReattached: (listener) => {
      bottomListeners.current.add(listener);
      return () => { bottomListeners.current.delete(listener); };
    },
    onReaderMoved: (listener) => {
      readerMovedListeners.current.add(listener);
      return () => { readerMovedListeners.current.delete(listener); };
    },
    setEndTarget: (target) => {
      endTargetRef.current = target;
      placeViewportAtEnd();
    },
    // Follow intent is set up front so end chrome docks once the glide comes near, and an already-ended reader follows.
    revealEnd: () => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      heldRef.current = false;
      directionRef.current = "down";
      syncFollowing(viewport);
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const end = viewport.scrollHeight - viewport.clientHeight;
      // A far end can lie beyond unloaded history: a plain scroll through it stops wherever that history starts
      // loading, so it is flown to instead, and this glide finishes the last stretch.
      if (!reduceMotion && end - viewport.scrollTop > viewport.clientHeight * THREAD_GLIDE_REACH_VIEWPORTS) jumps.request({ end: true });
      else viewport.scrollTo({ top: end, behavior: reduceMotion ? "instant" : "smooth" });
    },
    revealContent: (locate, motion) => new Promise<void>((resolve) => {
      const viewport = viewportRef.current;
      glideRef.current?.cancel();
      if (!viewport) {
        resolve();
        return;
      }
      endPlacement.release();
      heldRef.current = false;
      directionRef.current = "up";
      syncFollowing(viewport);
      // Located and measured every frame: history loading and windows mounting along the way move and redraw the target.
      const remaining = () => {
        const element = locate();
        return element
          ? element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientHeight * THREAD_REVEAL_TOP_FRACTION
          : 0;
      };
      if (motion === "instant" || prefersReducedMotion()) {
        viewport.scrollTop += remaining();
        resolve();
        return;
      }
      const startedAt = performance.now();
      let eased = 0;
      let frame = 0;
      const glide = {
        cancel: () => {
          cancelAnimationFrame(frame);
          if (glideRef.current === glide) glideRef.current = null;
          resolve();
        },
      };
      glideRef.current = glide;
      const step = (now: number) => {
        const next = easeInOut(Math.min(1, (now - startedAt) / THREAD_REVEAL_GLIDE_MS));
        const distance = remaining();
        viewport.scrollTop += eased < 1 ? distance * (next - eased) / (1 - eased) : distance;
        eased = next;
        const blocked = distance < 0 ? viewport.scrollTop <= 0 : viewport.scrollTop >= viewport.scrollHeight - viewport.clientHeight - 1;
        if (next >= 1 || blocked) glide.cancel();
        else frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    }),
    flyToContent: (arrive, direction, onFrame) => new Promise<void>((resolve) => {
      const viewport = viewportRef.current;
      glideRef.current?.cancel();
      if (!viewport) {
        resolve();
        return;
      }
      endPlacement.release();
      heldRef.current = false;
      directionRef.current = "up";
      syncFollowing(viewport);
      const remaining = (locate: () => HTMLElement | "end" | null) => {
        const element = locate();
        if (element === "end") return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
        return element
          ? element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientHeight * THREAD_REVEAL_TOP_FRACTION
          : 0;
      };
      if (prefersReducedMotion()) {
        void arrive().then((locate) => {
          if (locate) viewport.scrollTop += remaining(locate);
        }).finally(resolve);
        return;
      }
      const sign = direction === "up" ? -1 : 1;
      const cruise = viewport.clientHeight * THREAD_FLIGHT_VIEWPORTS_PER_SECOND;
      // Entering this far short of the target at cruising speed, then slowing evenly, lands exactly on it.
      const landingRun = cruise * THREAD_FLIGHT_LANDING_MS / 2000;
      let frame = 0;
      let live = true;
      /** Undefined while the target is still arriving. */
      let target: (() => HTMLElement | "end" | null) | null | undefined;
      let landingAt: number | null = null;
      let landed = 0;
      const flight = {
        cancel: () => {
          if (!live) return;
          live = false;
          cancelAnimationFrame(frame);
          if (glideRef.current === flight) glideRef.current = null;
          onFrame({ velocity: 0, veil: 0 });
          resolve();
        },
      };
      glideRef.current = flight;
      void arrive().then((locate) => { target = locate; }, () => { target = null; });
      const startedAt = performance.now();
      let previous = startedAt;
      const step = (now: number) => {
        const seconds = (now - previous) / 1000;
        previous = now;
        if (landingAt === null) {
          const launch = Math.min(1, (now - startedAt) / THREAD_FLIGHT_LAUNCH_MS);
          const speed = cruise * launch ** 2;
          if (launch < 1) viewport.scrollTop += sign * speed * seconds;
          onFrame({ velocity: sign * speed, veil: launch });
          if (launch >= 1 && target !== undefined) {
            if (!target) {
              flight.cancel();
              return;
            }
            viewport.scrollTop += remaining(target) - sign * landingRun;
            landingAt = now;
          }
        } else if (target) {
          const progress = Math.min(1, (now - landingAt) / THREAD_FLIGHT_LANDING_MS);
          const next = 1 - (1 - progress) ** 2;
          const distance = remaining(target);
          viewport.scrollTop += landed < 1 ? distance * (next - landed) / (1 - landed) : distance;
          landed = next;
          onFrame({ velocity: sign * cruise * (1 - progress), veil: 1 - progress });
          if (progress >= 1) {
            flight.cancel();
            return;
          }
        }
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    }),
  }), [endPlacement, jumps, overlayHost, placeViewportAtEnd, reconcileLayout, syncFollowing]);
  useEffect(() => () => glideRef.current?.cancel(), []);

  // Every layout change is reconciled before it paints: size changes through the resize observer (later ticks of
  // settling content included), and mounts that move the anchor without changing total height through mutations.
  // A reader carried to the end (initial layout, or following it) is placed there instead of held by the anchor.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;
    anchor.record();
    clipAboveRevealFrontier(content);
    const syncOverlayHeight = () => viewport.style.setProperty("--thread-scroll-viewport-height", `${viewport.clientHeight}px`);
    syncOverlayHeight();
    const resize = new ResizeObserver(() => {
      syncOverlayHeight();
      reconcileLayout();
      clipAboveRevealFrontier(content);
      settle.reconcileReserve();
      readerMovedListeners.current.forEach(listener => listener());
    });
    resize.observe(content);
    resize.observe(viewport);
    const mutations = new MutationObserver(() => {
      reconcileLayout();
      clipAboveRevealFrontier(content);
      readerMovedListeners.current.forEach(listener => listener());
    });
    mutations.observe(content, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      mutations.disconnect();
    };
  }, [anchor, reconcileLayout, settle]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const setScrollDirection = (direction: ThreadScrollDirection) => {
      if (direction === directionRef.current) return;
      directionRef.current = direction;
      syncFollowing(viewport);
    };
    // A control activated while reading above the end holds the reader in place until they move on their own: end
    // following and the initial end pin would otherwise carry what it revealed to the new end, and its own correction
    // scrolls must not drop the hold. A reader following the end keeps following it.
    const holdActivation = (control: HTMLElement) => {
      anchor.hold(pickThreadActivationAnchor(control, content));
      endPlacement.release();
      heldRef.current = true;
      syncFollowing(viewport);
    };
    const readerMoved = () => {
      glideRef.current?.cancel();
      endPlacement.release();
      heldRef.current = false;
      syncFollowing(viewport);
    };
    const handleScroll = () => {
      const previousScrollTop = previousScrollTopRef.current;
      const scrollTop = viewport.scrollTop;
      setScrollDirection(resolveThreadScrollDirection(
        directionRef.current,
        previousScrollTop,
        scrollTop,
        pointerScrollActiveRef.current && pointerScrollMovedRef.current,
      ));
      if (Math.abs(scrollTop - previousScrollTop) >= viewport.clientHeight) {
        visibility.current?.refresh("approaching");
        visibility.current?.refresh("nearby");
        visibility.current?.refresh("viewport");
      }
      pointerScrollMovedRef.current = false;
      previousScrollTopRef.current = scrollTop;
      syncScrollProximity(viewport);
      settle.scrolled();
      if (heldRef.current) anchor.reconcile();
      else anchor.record();
      readerMovedListeners.current.forEach(listener => listener());
    };
    const handleScrollEnd = () => settle.scrollEnded();
    // Capture runs before the control's own handlers and default action (a disclosure toggling), whatever they stop.
    // Only expanding controls: one that removes itself would drop the hold and skip correcting its own removal.
    const handleControlActivated = (event: MouseEvent) => {
      const control = event.target instanceof Element
        ? event.target.closest<HTMLElement>("summary, [aria-expanded], [data-thread-expander]") : null;
      if (control && content.contains(control) && !isFollowing()) holdActivation(control);
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-thread-scroll-target]") !== viewport) return;
      const direction = event.deltaY > 0 ? "down" : event.deltaY < 0 ? "up" : null;
      if (!direction) return;
      readerMoved();
      setScrollDirection(direction);
      const distance = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? Math.abs(event.deltaY) * 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? Math.abs(event.deltaY) * viewport.clientHeight
          : Math.abs(event.deltaY);
      onScrollIntent?.(direction, distance);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-thread-scroll-target]") !== viewport) return;
      if (isInteractiveScrollKeyTarget(event.target)) return;
      if (THREAD_SCROLL_DOWN_KEYS.has(event.key) || (event.key === " " && !event.shiftKey)) {
        readerMoved();
        setScrollDirection("down");
        onScrollIntent?.("down", viewport.clientHeight);
      }
      if (THREAD_SCROLL_UP_KEYS.has(event.key) || (event.key === " " && event.shiftKey)) {
        readerMoved();
        setScrollDirection("up");
        onScrollIntent?.("up", viewport.clientHeight);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-thread-scroll-target]") !== viewport) return;
      // The viewport itself is only hit on its scrollbar.
      if (event.target === viewport) readerMoved();
      pointerScrollActiveRef.current = true;
      pointerScrollMovedRef.current = false;
      previousScrollTopRef.current = viewport.scrollTop;
    };
    const handlePointerMove = () => {
      if (pointerScrollActiveRef.current) pointerScrollMovedRef.current = true;
    };
    const handlePointerEnd = () => {
      pointerScrollActiveRef.current = false;
      pointerScrollMovedRef.current = false;
    };
    // A touch's later events go to the element it started on even once that element is unmounted (history landing,
    // windows remounting), and then never bubble to the viewport; listening on the start target never loses the lift.
    const touchTargets = new Set<GlobalEventHandlers>();
    const releaseTouchTargets = () => {
      for (const target of touchTargets) {
        target.removeEventListener("touchmove", handleTouchMove);
        target.removeEventListener("touchend", handleTouchEnd);
        target.removeEventListener("touchcancel", handleTouchEnd);
      }
      touchTargets.clear();
    };
    const handleTouchStart = (event: TouchEvent) => {
      if (!(event.target instanceof HTMLElement || event.target instanceof SVGElement)) return;
      if (event.target.closest("[data-thread-scroll-target]") !== viewport) return;
      const target: GlobalEventHandlers = event.target;
      if (!touchTargets.has(target)) {
        touchTargets.add(target);
        target.addEventListener("touchmove", handleTouchMove, { passive: true });
        target.addEventListener("touchend", handleTouchEnd, { passive: true });
        target.addEventListener("touchcancel", handleTouchEnd, { passive: true });
      }
      touchClientYRef.current = event.touches.length === 1 ? event.touches[0].clientY : null;
      settle.touchStarted();
      onTouchActivityChange?.(touchClientYRef.current !== null);
    };
    function handleTouchMove (event: TouchEvent) {
      const previousClientY = touchClientYRef.current;
      if (event.touches.length !== 1 || previousClientY === null) {
        touchClientYRef.current = null;
        onTouchActivityChange?.(false);
        return;
      }
      const currentClientY = event.touches[0].clientY;
      const direction = resolveThreadTouchScrollDirection(
        directionRef.current,
        previousClientY,
        currentClientY,
      );
      setScrollDirection(direction);
      if (currentClientY !== previousClientY) {
        readerMoved();
        onScrollIntent?.(direction, Math.abs(currentClientY - previousClientY));
      }
      touchClientYRef.current = currentClientY;
    }
    function handleTouchEnd (event: TouchEvent) {
      touchClientYRef.current = null;
      if (event.touches.length === 0) {
        releaseTouchTargets();
        settle.touchEnded();
      }
      onTouchActivityChange?.(false);
    }

    content.addEventListener("click", handleControlActivated, { capture: true, passive: true });
    viewport.addEventListener("keydown", handleKeyDown);
    viewport.addEventListener("pointerdown", handlePointerDown, { passive: true });
    viewport.addEventListener("pointermove", handlePointerMove, { passive: true });
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    viewport.addEventListener("scrollend", handleScrollEnd, { passive: true });
    viewport.addEventListener("touchstart", handleTouchStart, { passive: true });
    viewport.addEventListener("wheel", handleWheel, { passive: true });
    viewport.ownerDocument.addEventListener("pointercancel", handlePointerEnd, { passive: true });
    viewport.ownerDocument.addEventListener("pointerup", handlePointerEnd, { passive: true });
    return () => {
      pointerScrollActiveRef.current = false;
      pointerScrollMovedRef.current = false;
      touchClientYRef.current = null;
      content.removeEventListener("click", handleControlActivated, { capture: true });
      viewport.removeEventListener("keydown", handleKeyDown);
      viewport.removeEventListener("pointerdown", handlePointerDown);
      viewport.removeEventListener("pointermove", handlePointerMove);
      viewport.removeEventListener("scroll", handleScroll);
      viewport.removeEventListener("scrollend", handleScrollEnd);
      releaseTouchTargets();
      viewport.removeEventListener("touchstart", handleTouchStart);
      viewport.removeEventListener("wheel", handleWheel);
      viewport.ownerDocument.removeEventListener("pointercancel", handlePointerEnd);
      viewport.ownerDocument.removeEventListener("pointerup", handlePointerEnd);
    };
  }, [anchor, isFollowing, onScrollIntent, onTouchActivityChange, settle, syncFollowing, syncScrollProximity]);

  return (
    <div
      ref={setViewportRef}
      className={joinClasses(
        "scrollbar-hover-reveal flex min-h-0 flex-col overflow-x-hidden overflow-y-auto",
        "[--thread-scroll-inline-padding:1.25rem] md:[--thread-scroll-inline-padding:1.5rem]",
        "[--thread-scroll-snap-distance:0px] [overflow-anchor:none] snap-none",
        "[&[data-thread-scroll-following]]:[scroll-snap-type:y_proximity]",
        "[&[data-thread-scroll-following]]:[--thread-scroll-snap-distance:calc(100dvh-1px)]",
        className,
      )}
      data-thread-scroll-target="true"
    >
      <ThreadScrollViewportContext.Provider value={contextValue}>
        {/* Zero-height and stuck to the top: its layer spans the visible viewport without scrolling or taking space. */}
        <div className="pointer-events-none sticky top-0 z-10 h-0 shrink-0">
          <div ref={setOverlayHost} className="absolute inset-x-0 top-0 h-[var(--thread-scroll-viewport-height)]">
            <ThreadJumpLayer />
          </div>
        </div>
        {/* Room above the content that history arriving mid-fling fills without a scroll write. Outside the content so content-relative positions stay stable. */}
        <div ref={reserveRef} className="shrink-0" aria-hidden="true" />
        <div ref={contentRef} className={joinClasses("min-h-full shrink-0", contentClassName)}>
          {children}
        </div>
      </ThreadScrollViewportContext.Provider>
    </div>
  );
}

/** Stationary chrome over the visible part of the nearest scroll viewport; it takes no space and scrolls with nothing. */
export function ThreadScrollViewportOverlay ({ children }: { children: ReactNode }) {
  const host = useThreadScrollViewportContext().overlayHost;
  return host ? createPortal(children, host) : null;
}

export function ThreadScrollViewportEnd () {
  const viewport = useThreadScrollViewportContext();
  return <div ref={viewport.setEndTarget} data-thread-scroll-end="true" className="h-px shrink-0 [scroll-margin-block-start:var(--thread-scroll-snap-distance)] snap-end" aria-hidden="true" />;
}

const ThreadScrollViewport = forwardRef<HTMLDivElement, ThreadScrollViewportProps>(function ThreadScrollViewport ({
  children,
  className,
  contentClassName,
  enabled = true,
  onScrollIntent,
  onTouchActivityChange,
  resetKey,
}, ref) {
  if (!enabled) {
    return <>{children}</>;
  }

  return (
    <ActiveThreadScrollViewport
      key={resetKey}
      className={className}
      contentClassName={contentClassName}
      forwardedRef={ref}
      onScrollIntent={onScrollIntent}
      onTouchActivityChange={onTouchActivityChange}
    >
      {children}
    </ActiveThreadScrollViewport>
  );
});

ThreadScrollViewport.displayName = "ThreadScrollViewport";

export default ThreadScrollViewport;
