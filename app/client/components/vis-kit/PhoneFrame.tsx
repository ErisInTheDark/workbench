/*
 * Exports:
 * - default PhoneFrame: render real components as a phone shows them: a phone-sized VisViewportFrame, so width media
 *   queries (`md:` and friends) answer as on a phone, touch-pointer (`coarse-touch:`) rules are forced on, and menus and
 *   tooltips open inside the phone.
 */
"use client";

import type { ReactNode } from "react";
import VisViewportFrame from "./VisViewportFrame";

/** `width` and `height` in CSS pixels; a common phone by default. */
export default function PhoneFrame({ children, height = 760, width = 390 }: { children: ReactNode; height?: number; width?: number }) {
  return (
    <VisViewportFrame className="rounded-[1.75rem] border-4! border-fg/15" size={{ height, width }} title="Phone" touch>
      {children}
    </VisViewportFrame>
  );
}
