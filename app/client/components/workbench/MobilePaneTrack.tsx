/*
 * Exports:
 * - default MobilePaneTrack: present finger-follow navigation between the mobile explorer and editor panes, and a slide-then-navigate action for pane buttons; the sidebar opens over the current route so its main pane stays mounted. During a drag, a spring-loaded screen edge slides to the other pane.
 */
"use client";

import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode, type Touch as ReactTouch, type TouchEvent } from "react";
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import MobilePaneSwipeController, { type MobilePaneDestination } from "../../workbench/navigation/MobilePaneSwipeController";
import { useWorkbenchNavigate } from "../../workbench/navigation/use-workbench-project-navigation";
import { MOBILE_MEDIA_QUERY, mobileSidebarHref, type MobilePane } from "../../workbench/state/mobile-pane-url-state";
import useMediaQuery from "../../workbench/dom/layout/use-media-query";
import useSpringLoadTarget from "./drag/use-spring-load-target";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";

const BLOCKED_TARGETS = "input,textarea,select,button,a,label,summary,[contenteditable],[role='button'],[role='link'],[role='textbox'],[role='combobox'],[role='slider'],[role='spinbutton'],[role='switch']";

interface Motion {
  dragging: boolean;
  positionPx: number;
  targetPane: MobilePane | null;
}

function canStartSwipe(target: EventTarget | null, boundary: HTMLElement) {
  if (!(target instanceof Element) || target.closest(BLOCKED_TARGETS)) return false;
  let current: Element | null = target;
  while (current && current !== boundary) {
    if (current instanceof HTMLElement) {
      const style = getComputedStyle(current);
      if (style.touchAction === "none") return false;
      if (current.scrollWidth > current.clientWidth + 1
        && (style.overflowX === "auto" || style.overflowX === "scroll")) return false;
    }
    current = current.parentElement;
  }
  return current === boundary;
}

function touchPoint(touch: ReactTouch, timeMs: number) {
  return {
    touchId: touch.identifier,
    touchCount: 1,
    x: touch.clientX,
    y: touch.clientY,
    timeMs,
  };
}

function clampPosition(positionPx: number, width: number) {
  return Math.min(0, Math.max(-width, positionPx));
}

export default function MobilePaneTrack({ children, pane, route, slideRef }: {
  children: ReactNode;
  pane: MobilePane;
  route: WorkbenchRoute;
  /** Filled with the slide-then-navigate action while mobile, for controls outside the swipe gesture. */
  slideRef?: MutableRefObject<((destination: MobilePaneDestination) => void) | null>;
}) {
  const navigateToRoute = useWorkbenchNavigate();
  const isMobile = useMediaQuery(MOBILE_MEDIA_QUERY);
  const [controller] = useState(() => new MobilePaneSwipeController());
  const [motion, setMotion] = useState<Motion | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragOriginX = useRef<number | null>(null);
  const gestureStarted = useRef(false);
  const pendingNavigation = useRef<MobilePaneDestination | null>(null);
  const pendingNavigationFrame = useRef<number | null>(null);
  const previousRoute = useRef(route);
  const dragPayload = useWorkbenchDrag.activePayload();
  // A drag resting on the screen edge slides to the other pane, so it can drop there.
  const edgeToOtherPane = useSpringLoadTarget<HTMLDivElement>({
    open: () => {
      const destination = pane === "editor" ? "sidebar" : controller.editorRoute();
      if (destination) slideTo(destination);
    },
  });

  const cancelPendingNavigation = () => {
    pendingNavigation.current = null;
    if (pendingNavigationFrame.current !== null) {
      window.cancelAnimationFrame(pendingNavigationFrame.current);
      pendingNavigationFrame.current = null;
    }
  };
  const commitPendingNavigation = () => {
    const destination = pendingNavigation.current;
    if (!destination) return;
    cancelPendingNavigation();
    const previousHref = window.location.href;
    if (destination === "sidebar") window.history.pushState({ workbench: true }, "", mobileSidebarHref(window.location));
    else navigateToRoute(destination);
    if (window.location.href === previousHref) setMotion(null);
  };

  useLayoutEffect(() => {
    controller.observeRoute(route);
    if (previousRoute.current !== route) {
      cancelPendingNavigation();
      dragOriginX.current = null;
      gestureStarted.current = false;
      setMotion(current => current?.targetPane === pane ? current : null);
      previousRoute.current = route;
    }
  }, [controller, pane, route]);
  useEffect(() => {
    if (!motion?.targetPane || motion.targetPane !== pane) return;
    const target = pane === "explorer" ? 0 : -window.innerWidth;
    if (Math.abs((trackRef.current?.getBoundingClientRect().left ?? target) - target) < 1) {
      setMotion(null);
    }
  }, [motion?.targetPane, pane]);
  useEffect(() => {
    const cancel = () => {
      controller.cancel();
      cancelPendingNavigation();
      dragOriginX.current = null;
      gestureStarted.current = false;
      setMotion(null);
    };
    window.addEventListener("resize", cancel);
    return () => window.removeEventListener("resize", cancel);
  }, [controller]);
  useEffect(() => () => {
    cancelPendingNavigation();
    controller.dispose();
  }, [controller]);

  const stop = () => {
    controller.cancel();
    cancelPendingNavigation();
    dragOriginX.current = null;
    gestureStarted.current = false;
    setMotion(null);
  };
  const move = (touch: ReactTouch, timeMs: number) => {
    const progress = controller.move(touchPoint(touch, timeMs));
    if (progress === null) {
      if (dragOriginX.current !== null) stop();
      return;
    }
    if (dragOriginX.current === null) {
      dragOriginX.current = trackRef.current?.getBoundingClientRect().left ?? (pane === "explorer" ? 0 : -window.innerWidth);
    }
    setMotion({
      dragging: true,
      positionPx: clampPosition(dragOriginX.current + progress, window.innerWidth),
      targetPane: null,
    });
  };
  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (!isMobile || event.touches.length !== 1) {
      if (gestureStarted.current) stop();
      return;
    }
    if (motion?.targetPane && motion.targetPane !== pane) {
      controller.cancel();
      return;
    }
    const touch = event.touches[0]!;
    gestureStarted.current = controller.start({
      ...touchPoint(touch, event.timeStamp),
      eligibleTarget: canStartSwipe(event.target, event.currentTarget),
      pane,
      route,
      viewportWidth: window.innerWidth,
    });
  };
  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    if (!gestureStarted.current) return;
    if (!isMobile || event.touches.length !== 1) {
      stop();
      return;
    }
    move(event.touches[0]!, event.timeStamp);
  };
  const onTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    if (!gestureStarted.current) return;
    if (!isMobile || event.touches.length !== 0 || event.changedTouches.length !== 1) {
      stop();
      return;
    }
    const touch = event.changedTouches[0]!;
    move(touch, event.timeStamp);
    const destination = controller.finish(touchPoint(touch, event.timeStamp));
    dragOriginX.current = null;
    gestureStarted.current = false;
    if (!destination) {
      setMotion(null);
      return;
    }
    slideTo(destination);
  };
  /** Slide to the other pane first and navigate once it lands, so the navigation's render never stalls the slide. */
  const slideTo = (destination: MobilePaneDestination) => {
    const targetPane: MobilePane = pane === "editor" ? "explorer" : "editor";
    setMotion({
      dragging: false,
      positionPx: targetPane === "explorer" ? 0 : -window.innerWidth,
      targetPane,
    });
    pendingNavigation.current = destination;
    const targetPosition = targetPane === "explorer" ? 0 : -window.innerWidth;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches
      || Math.abs((trackRef.current?.getBoundingClientRect().left ?? targetPosition) - targetPosition) < 1) {
      commitPendingNavigation();
      return;
    }
    // A slide that never starts (no layout change to animate) still navigates after two frames.
    pendingNavigationFrame.current = window.requestAnimationFrame(() => {
      pendingNavigationFrame.current = window.requestAnimationFrame(() => {
        pendingNavigationFrame.current = null;
        commitPendingNavigation();
      });
    });
  };

  if (slideRef) slideRef.current = isMobile ? slideTo : null;

  const otherPane = pane === "editor" ? "sidebar" : controller.editorRoute();
  const transform = motion
    ? `translateX(${motion.positionPx}px)`
    : pane === "explorer" ? "translateX(0)" : "translateX(-50%)";
  return (
    <>
    {/* Outside the track: a transformed ancestor would pin a fixed edge to the track instead of the screen. */}
    {isMobile && dragPayload && otherPane ? (
      <div
        ref={edgeToOtherPane}
        aria-hidden="true"
        className={`
          fixed inset-y-0 z-40 w-6 md:hidden
          ${pane === "editor"
            ? "left-0 bg-[linear-gradient(to_right,color-mix(in_srgb,var(--accent)_28%,transparent),transparent)]"
            : "right-0 bg-[linear-gradient(to_left,color-mix(in_srgb,var(--accent)_28%,transparent),transparent)]"}
        `}
      />
    ) : null}
    <div
      ref={trackRef}
      className={`
        mobile-workbench-track flex h-dvh w-[200vw] overflow-hidden transition-transform duration-200 ease-out motion-reduce:transition-none
        md:contents md:h-auto md:w-auto md:overflow-visible md:transform-none
        ${motion?.dragging ? "transition-none" : ""}
        ${motion ? "will-change-transform" : ""}
      `}
      style={isMobile ? { transform } : undefined}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={() => { if (gestureStarted.current) stop(); }}
      onTransitionStart={(event) => {
        if (event.target !== event.currentTarget || event.propertyName !== "transform" || !pendingNavigation.current) return;
        if (pendingNavigationFrame.current !== null) window.cancelAnimationFrame(pendingNavigationFrame.current);
        pendingNavigationFrame.current = null;
      }}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget || event.propertyName !== "transform") return;
        if (pendingNavigation.current) commitPendingNavigation();
        else if (motion?.targetPane === pane) setMotion(null);
      }}
      onTransitionCancel={(event) => {
        if (event.target === event.currentTarget && event.propertyName === "transform") commitPendingNavigation();
      }}
    >
      {children}
    </div>
    </>
  );
}
