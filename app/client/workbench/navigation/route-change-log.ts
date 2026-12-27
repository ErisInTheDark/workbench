/*
 * Exports:
 * - installRouteChangeLog: log the opening url and every later url change (push, replace, back/forward) with its sidebar
 *   project selection change and, for pushes and replaces, the app call sites behind it.
 */
import type { ClientLogRecord } from "workbench-shared/process/client-log";
import { parseWorkbenchRouteFromPath } from "workbench-shared/workbench/navigation/workbench-route";
import type { BrowserNavigationTarget } from "./browser-navigation";

type UrlChange = "load" | "push" | "replace" | "pop";

const TRACE_FRAMES = 6;
const OWN_FRAMES = /route-change-log|browser-navigation/u;

function selectionOf(url: string) {
  const parsed = new URL(url, "http://workbench.local");
  const selected = parseWorkbenchRouteFromPath(parsed.pathname, parsed.search).selectedProjectIds;
  return selected === null ? "all" : selected.length ? selected.join(", ") : "none";
}

/** The app frames that asked for this history write, without origins or cache-busting queries. */
function callSites() {
  return (new Error().stack ?? "").split("\n")
    .filter(line => /^\s+at /u.test(line) && !OWN_FRAMES.test(line))
    .slice(0, TRACE_FRAMES)
    .map(line => line.trim().replace(/https?:\/\/[^/\s)]+\//gu, "").replace(/\?[^:\s)]*(?=:\d)/gu, ""))
    .join("\n");
}

export function installRouteChangeLog(
  log: { record(entry: ClientLogRecord): void },
  target: BrowserNavigationTarget = window,
) {
  const here = () => `${target.location.pathname}${target.location.search}`;
  let current = here();
  const report = (change: UrlChange, from: string, to: string, trace?: string) => {
    const before = selectionOf(from);
    const after = selectionOf(to);
    log.record({
      subject: `url ${change}`,
      status: before === after ? "kept" : "replaced",
      detail: before === after ? `selection ${after}; ${from} -> ${to}` : `selection ${before} -> ${after}; ${from} -> ${to}`,
      ...(trace ? { trace } : {}),
    });
  };
  report("load", current, current);

  const tracked = (change: "push" | "replace", operation: BrowserNavigationTarget["history"]["pushState"]) => function (
    this: BrowserNavigationTarget["history"], data: unknown, unused: string, url?: string | URL | null,
  ) {
    const from = current;
    operation.call(this, data, unused, url);
    current = here();
    if (current !== from) report(change, from, current, callSites());
  };
  // dxlint-ignore es-unbound-method -- tracked rebinds with call
  const originalPushState = target.history.pushState;
  // dxlint-ignore es-unbound-method -- tracked rebinds with call
  const originalReplaceState = target.history.replaceState;
  const pushState = tracked("push", originalPushState);
  const replaceState = tracked("replace", originalReplaceState);
  target.history.pushState = pushState;
  target.history.replaceState = replaceState;
  const onPop = () => {
    const from = current;
    current = here();
    if (current !== from) report("pop", from, current);
  };
  target.addEventListener("popstate", onPop);

  return () => {
    if (target.history.pushState === pushState) target.history.pushState = originalPushState;
    if (target.history.replaceState === replaceState) target.history.replaceState = originalReplaceState;
    target.removeEventListener("popstate", onPop);
  };
}
