/*
 * Exports:
 * - RouteLinkProps: what a link spreads in place of its own `href`, `role` and `tabIndex`.
 * - default useRouteLink: a real `href` where a pointer can middle-click or open it elsewhere; on coarse touch an in-app route
 *   renders without one (`data-route-href`, still a focusable link), so a hold opens Workbench's menu, never the browser's link
 *   sheet. External, download and in-page hrefs stay real links.
 */
"use client";

import { useCoarseTouchEnvironment } from "../dom/layout/coarse-touch-environment";
import { isWorkbenchRouteHref, ROUTE_HREF_ATTRIBUTE } from "./browser-navigation";

/** A link's own role and tab order, such as a row that is a tab or an option; a link without `href` defaults them. */
interface LinkRole {
  role?: string;
  tabIndex?: number;
}

export type RouteLinkProps = LinkRole & { href?: string; [ROUTE_HREF_ATTRIBUTE]?: string };

export default function useRouteLink(href: string | undefined, { role, tabIndex }: LinkRole = {}): RouteLinkProps {
  const coarseTouch = useCoarseTouchEnvironment();
  if (href === undefined || !coarseTouch || href.startsWith("#") || !isWorkbenchRouteHref(href)) return { href, role, tabIndex };
  return { role: role ?? "link", tabIndex: tabIndex ?? 0, [ROUTE_HREF_ATTRIBUTE]: href };
}
