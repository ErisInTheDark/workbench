/*
 * Exports:
 * - BrowserNavigationTarget: minimal browser boundary used by the navigation store and link interception.
 * - installBrowserNavigationEvents: publish push and replace navigation through one browser event.
 * - installBrowserLinkNavigation: turn plain clicks on in-app route links (`href`, or `data-route-href` where touch renders them
 *   without one) into history pushes instead of document loads; Enter activates `data-route-href` links like real ones.
 * - isPlainLinkClick: whether a click is a plain primary click a link's own handler may take over (no modifier, not handled).
 * - isWorkbenchRouteHref: whether an href resolves to a same-origin Workbench route.
 * - ROUTE_HREF_ATTRIBUTE: the attribute carrying a route link's href where it renders without `href`.
 * - subscribeBrowserNavigation: subscribe to push, replace, back, and forward navigation.
 * - usePathname/useSearchParams: browser history hooks for route consumers.
 */
import { useMemo, useSyncExternalStore } from "react";
import { WORKBENCH_ROUTE_MARKER } from "workbench-shared/workbench/navigation/workbench-route";

const NAVIGATION_EVENT = "workbench:navigation";

export interface BrowserNavigationTarget {
  addEventListener(type: string, listener: EventListener, options?: AddEventListenerOptions): void;
  dispatchEvent(event: Event): boolean;
  history: {
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
  location: {
    href: string;
    origin: string;
    pathname: string;
    search: string;
  };
  removeEventListener(type: string, listener: EventListener, options?: EventListenerOptions): void;
}

interface LinkClick {
  altKey: boolean;
  button: number;
  ctrlKey: boolean;
  defaultPrevented: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
  preventDefault(): void;
}

interface LinkKey {
  altKey: boolean;
  ctrlKey: boolean;
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
}

interface RouteLink {
  /** Resolved absolute href of a real link; empty when it renders without one. */
  href: string;
  target: string;
  click(): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}

export const ROUTE_HREF_ATTRIBUTE = "data-route-href";

function currentWindow(): BrowserNavigationTarget {
  return window;
}

function closestLink(target: EventTarget | null): RouteLink | null {
  const closest = (target as { closest?: unknown } | null)?.closest;
  return typeof closest === "function"
    ? closest.call(target, `a[href], a[${ROUTE_HREF_ATTRIBUTE}]`) as RouteLink | null : null;
}

function linkUrl(link: RouteLink, target: BrowserNavigationTarget) {
  const routeHref = link.getAttribute(ROUTE_HREF_ATTRIBUTE);
  return new URL(routeHref ?? link.href, target.location.href);
}

/** Workbench routes are `/` or carry the route marker segment; other same-origin paths are assets or apis. */
function isWorkbenchRoutePath(pathname: string) {
  return pathname === "/" || pathname.split("/").includes(WORKBENCH_ROUTE_MARKER);
}

export function isWorkbenchRouteHref(href: string, target: Pick<BrowserNavigationTarget, "location"> = currentWindow()) {
  const url = new URL(href, target.location.href);
  return url.origin === target.location.origin && isWorkbenchRoutePath(url.pathname);
}

export function isPlainLinkClick(click: Pick<LinkClick, "altKey" | "button" | "ctrlKey" | "defaultPrevented" | "metaKey" | "shiftKey">) {
  return !click.defaultPrevented && click.button === 0 && !click.altKey && !click.ctrlKey && !click.metaKey && !click.shiftKey;
}

/**
 * Capture arms every eligible click, so a link stays ours even when a component stops the click bubbling (tooltips,
 * popovers, row actions). The last moment the click is still ours (window bubble, or that `stopPropagation`) decides:
 * unless a component called `preventDefault`, the document load is blocked and the href pushed.
 */
export function installBrowserLinkNavigation(target: BrowserNavigationTarget = currentWindow()) {
  const armed = new WeakMap<Event, () => void>();
  const arm = (event: Event) => {
    const click = event as unknown as LinkClick;
    if (!isPlainLinkClick(click)) return;
    const link = closestLink(click.target);
    if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
    const url = linkUrl(link, target);
    if (url.origin !== target.location.origin || !isWorkbenchRoutePath(url.pathname)) return;
    let decided = false;
    const decide = () => {
      if (decided) return;
      decided = true;
      if (event.defaultPrevented) return;
      event.preventDefault();
      const href = `${url.pathname}${url.search}${url.hash}`;
      if (href !== `${target.location.pathname}${target.location.search}`) {
        target.history.pushState({ workbench: true }, "", href);
      }
    };
    armed.set(event, decide);
    for (const method of ["stopPropagation", "stopImmediatePropagation"] as const) {
      const stop = event[method].bind(event);
      Object.defineProperty(event, method, { configurable: true, value: () => { stop(); decide(); } });
    }
  };
  const settle = (event: Event) => armed.get(event)?.();
  // Real links activate on Enter natively; a link rendered without `href` would not, so it clicks itself the same way.
  const activate = (event: Event) => {
    const key = event as unknown as LinkKey;
    if (key.defaultPrevented || key.key !== "Enter" || key.altKey || key.ctrlKey || key.metaKey || key.shiftKey) return;
    const link = closestLink(key.target);
    if (!link?.hasAttribute(ROUTE_HREF_ATTRIBUTE)) return;
    link.click();
  };
  target.addEventListener("click", arm, { capture: true });
  target.addEventListener("click", settle);
  target.addEventListener("keydown", activate);
  return () => {
    target.removeEventListener("click", arm, { capture: true });
    target.removeEventListener("click", settle);
    target.removeEventListener("keydown", activate);
  };
}

export function installBrowserNavigationEvents(target: BrowserNavigationTarget = currentWindow()) {
  // dxlint-ignore es-unbound-method -- rebound by operation.call
  const originalPushState = target.history.pushState;
  // dxlint-ignore es-unbound-method -- rebound by operation.call
  const originalReplaceState = target.history.replaceState;

  const publishAfter = (operation: typeof originalPushState) => function (
    this: BrowserNavigationTarget["history"],
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ) {
    operation.call(this, data, unused, url);
    target.dispatchEvent(new Event(NAVIGATION_EVENT));
  };

  const installedPushState = publishAfter(originalPushState);
  const installedReplaceState = publishAfter(originalReplaceState);
  target.history.pushState = installedPushState;
  target.history.replaceState = installedReplaceState;

  return () => {
    if (target.history.pushState === installedPushState) target.history.pushState = originalPushState;
    if (target.history.replaceState === installedReplaceState) target.history.replaceState = originalReplaceState;
  };
}

export function subscribeBrowserNavigation(
  listener: () => void,
  target: BrowserNavigationTarget = currentWindow(),
) {
  target.addEventListener(NAVIGATION_EVENT, listener);
  target.addEventListener("popstate", listener);
  return () => {
    target.removeEventListener(NAVIGATION_EVENT, listener);
    target.removeEventListener("popstate", listener);
  };
}

function pathnameSnapshot() {
  return currentWindow().location.pathname || "/";
}

function searchSnapshot() {
  return currentWindow().location.search;
}

export function usePathname() {
  return useSyncExternalStore(subscribeBrowserNavigation, pathnameSnapshot, () => "/");
}

export function useSearchParams() {
  const search = useSyncExternalStore(subscribeBrowserNavigation, searchSnapshot, () => "");
  return useMemo(() => new URLSearchParams(search), [search]);
}
