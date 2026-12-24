/*
 * Exports:
 * - SpringLoadTargetOptions: which drags open the element by resting on it, and how it opens.
 * - default useSpringLoadTarget: a ref that makes its element spring-loaded: a drag resting on it opens it, by default as a tap would.
 */
"use client";

import { useCallback, useEffect, useRef } from "react";

import type { WorkbenchDragPayload } from "../../../workbench/layout/workbench-drag";
import { useWorkbenchDrag } from "./workbench-drag-context";

export interface SpringLoadTargetOptions<T extends HTMLElement> {
  disabled?: boolean;
  enabled?: (payload: WorkbenchDragPayload) => boolean;
  /** Defaults to clicking the element, so opening does exactly what tapping it does. */
  open?: (element: T) => void;
}

export default function useSpringLoadTarget<T extends HTMLElement>({ disabled = false, enabled, open }: SpringLoadTargetOptions<T> = {}) {
  const controller = useWorkbenchDrag.optional();
  const latest = useRef({ enabled, open });
  useEffect(() => { latest.current = { enabled, open }; });
  return useCallback((element: T | null) => {
    if (!element || !controller || disabled) return;
    return controller.registerSpringTarget({
      element,
      enabled: payload => latest.current.enabled?.(payload) ?? true,
      open: () => {
        const { open: opener } = latest.current;
        if (opener) opener(element);
        else element.click();
      },
    });
  }, [controller, disabled]);
}
