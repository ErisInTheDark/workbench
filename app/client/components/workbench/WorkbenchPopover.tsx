/*
 * Exports:
 * - default WorkbenchPopover: own non-modal anchored popup positioning, portal-event isolation, dismissal and focus restoration.
 */
"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOwnerDocument, viewportBounds } from "../ui/owner-document";
import { positionWorkbenchPopover } from "./workbench-popover-geometry";

export default function WorkbenchPopover({
  anchor, trigger = anchor, children, label, onClose, width = 440, height = 560,
}: {
  anchor: HTMLElement;
  trigger?: HTMLElement;
  children: ReactNode;
  label: string;
  onClose: () => void;
  width?: number;
  height?: number;
}) {
  const owner = useOwnerDocument();
  const element = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<ReturnType<typeof positionWorkbenchPopover> | null>(null);
  useLayoutEffect(() => {
    const view = owner.window();
    const viewport = view.visualViewport;
    let bounds = anchor.getBoundingClientRect();
    const update = () => {
      if (anchor.isConnected) bounds = anchor.getBoundingClientRect();
      setPosition(positionWorkbenchPopover(bounds, viewportBounds(view), { width, height, align: "end" }));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(anchor);
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update, true);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      view.removeEventListener("resize", update);
      view.removeEventListener("scroll", update, true);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [anchor, owner, width, height]);

  useLayoutEffect(() => {
    const popup = element.current;
    popup?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup?.contains(event.target) && !anchor.contains(event.target)) onClose();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    const page = owner.document();
    page.addEventListener("pointerdown", outside);
    page.addEventListener("keydown", keyboard);
    return () => {
      page.removeEventListener("pointerdown", outside);
      page.removeEventListener("keydown", keyboard);
      if (page.activeElement === page.body || popup?.contains(page.activeElement)) {
        const target = trigger.isConnected ? trigger : anchor.querySelector<HTMLElement>("button:not(:disabled)");
        if (target?.isConnected) target.focus({ preventScroll: true });
      }
    };
  }, [anchor, owner, trigger, onClose]);

  return createPortal(
    <div
      ref={element}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      style={position ?? { visibility: "hidden" }}
      className="fixed z-50 grid min-h-0 grid-rows-[auto minmax(0, 1fr)] overflow-hidden rounded-[1.1rem] border border-[color-mix(in srgb, var(--text) 10%, transparent)] bg-overlay-glass text-text shadow-float backdrop-blur-xl focus:outline-none"
      onClick={event => event.stopPropagation()}
      onContextMenu={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        onClose();
      }}
      onKeyUp={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onPointerUp={event => event.stopPropagation()}
    >
      {children}
    </div>,
    owner.document().body,
  );
}
