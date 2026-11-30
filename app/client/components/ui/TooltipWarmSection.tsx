/*
 * Exports:
 * - default TooltipWarmSection: wrap a row of neighbouring controls (a toolbar, the sidebar footer) so once one of their
 *   tooltips shows, the others open at once while the pointer glides between them. Lays out as `contents` by default.
 */
"use client";

import type { ReactNode } from "react";

import { TOOLTIP_WARM_SECTION_ATTRIBUTE } from "./tooltip-attributes";

export default function TooltipWarmSection({ children, className = "contents" }: { children: ReactNode; className?: string }) {
  return <div className={className} {...{ [TOOLTIP_WARM_SECTION_ATTRIBUTE]: "" }}>{children}</div>;
}
