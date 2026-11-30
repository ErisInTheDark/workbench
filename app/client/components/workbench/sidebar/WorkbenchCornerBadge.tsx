/*
 * Exports:
 * - SIDEBAR_TAB_ICON_SIZE: the glyph size every sidebar footer tab draws.
 * - default WorkbenchCornerBadge: a footer tab glyph with a small badge (presence, git work, device attention) set into
 *   a disc cut out of its bottom-right corner.
 */
"use client";

import type { CSSProperties, ReactNode } from "react";
import { presenceHiddenClassName, presenceMotionClassName, presenceShownClassName } from "../../../tailwind/enter-motion-classes";

export const SIDEBAR_TAB_ICON_SIZE = 16;

/** Badge diameter, the bare ring around it, and how far its centre tucks inside the glyph's corner. */
const PIP = SIDEBAR_TAB_ICON_SIZE * 0.5;
const BADGE_VARS = { "--pip": `${PIP}px`, "--pip-gap": "1.5px", "--pip-inset": `${PIP * 0.15}px` } as CSSProperties;

/** The glyph shows through only beyond `--pip / 2 + --pip-gap` from the badge's centre. */
const HOLE = `
  [mask-image:radial-gradient(circle_at_calc(100%-var(--pip-inset))_calc(100%-var(--pip-inset)),transparent_calc(var(--pip)/2+var(--pip-gap)),#000_calc(var(--pip)/2+var(--pip-gap)+0.5px))]
`;

export default function WorkbenchCornerBadge({ icon, badge, shown = true }: {
  icon: ReactNode;
  /** Fills the badge's box: a coloured dot span or a glyph. */
  badge: ReactNode;
  shown?: boolean;
}) {
  return (
    <span className="relative inline-flex" style={BADGE_VARS}>
      <span className={`inline-flex ${shown ? HOLE : ""}`}>{icon}</span>
      <span className={`
        absolute flex size-(--pip) right-[calc(var(--pip-inset)-var(--pip)/2)] bottom-[calc(var(--pip-inset)-var(--pip)/2)]
        ${presenceMotionClassName} ${shown ? presenceShownClassName : presenceHiddenClassName}
      `}>{badge}</span>
    </span>
  );
}
