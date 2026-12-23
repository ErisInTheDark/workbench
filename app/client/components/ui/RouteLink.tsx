/*
 * Exports:
 * - default RouteLink: an `<a>` whose in-app route renders without `href` on coarse touch (`useRouteLink`), for anchors
 *   rendered inside lists and callbacks where a hook cannot be called.
 */
"use client";

import type { ComponentPropsWithRef } from "react";

import useRouteLink from "../../workbench/navigation/use-route-link";

export default function RouteLink({ href, role, tabIndex, ...props }: ComponentPropsWithRef<"a">) {
  return <a {...props} {...useRouteLink(href, { role, tabIndex })} />;
}
