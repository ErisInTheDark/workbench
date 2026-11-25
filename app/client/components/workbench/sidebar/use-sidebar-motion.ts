/*
 * Exports:
 * - default useSidebarMotion: one list's motion controller, captured on every render of the list and played after its
 *   commit. Call it in the component that re-renders when the list changes. Put `container` on a positioned list root,
 *   `overlay` on an empty absolutely-inset child, and `motionKey(key)` (or `sidebarMotionKey`) on each element that
 *   should animate.
 */
"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import SidebarMotionController, { sidebarMotionKey } from "./SidebarMotionController";

export default function useSidebarMotion() {
  const [controller] = useState(() => new SidebarMotionController());
  controller.capture();
  useLayoutEffect(() => { controller.play(); });
  useEffect(() => () => controller.dispose(), [controller]);
  return { container: controller.attachContainer, overlay: controller.attachOverlay, motionKey: sidebarMotionKey };
}
