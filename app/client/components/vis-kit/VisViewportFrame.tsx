/*
 * Exports:
 * - default VisViewportFrame: render real components inside an iframe that is their viewport: the page's styles, theme
 *   and React contexts carry in, while menus, tooltips, popovers and dialogs draw, clamp and dismiss inside it (it owns
 *   their document, a menu owner and tooltips), width media queries answer for its width, and the page's code works on
 *   its document as its own (frame-realms). Its height follows its content unless given a size; `inert` makes it ignore every
 *   input, and `act` puts it into one moment once its content stops growing. JS media checks still see the page.
 */
"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import DelegatedTooltips from "../ui/DelegatedTooltips";
import { frameOwnerDocument, OwnerDocumentContext } from "../ui/owner-document";
import WorkbenchContextMenuProvider from "../workbench/WorkbenchContextMenuProvider";
import { registerFrameRealm } from "./frame-realms";

/** Copies the page's styles and theme attributes into the frame, again whenever they change. */
function mirrorPage(target: Document, fill: boolean) {
  const sync = () => {
    target.head.replaceChildren(...[...document.head.querySelectorAll("style, link[rel='stylesheet']")].map(node => node.cloneNode(true)));
    for (const { name, value } of [...document.documentElement.attributes]) target.documentElement.setAttribute(name, value);
    // A content-sized frame measures its body, so the root must not stretch it to the frame.
    target.documentElement.style.height = fill ? "100%" : "auto";
    target.documentElement.style.background = "transparent";
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  observer.observe(document.documentElement, { attributes: true });
  return () => observer.disconnect();
}

/** Animation frames the content height must hold still before `act` runs, so async mounts land first. */
const QUIET_FRAMES = 3;

/**
 * Follows the body's height onto the frame and, once it held still, the vis frame has grown too (`wb.whenSized`), runs
 * `act` once: menus close when their window resizes, so a moment set up during growth would undo itself.
 */
function useContentHeight(frame: { current: HTMLIFrameElement | null }, body: HTMLElement | null, follow: boolean, act: ((body: HTMLElement) => void) | undefined) {
  const latest = useRef(act);
  latest.current = act;
  useLayoutEffect(() => {
    const element = frame.current;
    if (!body || !element) return;
    const view = body.ownerDocument.defaultView;
    let live = true;
    let quiet = 0;
    let acted = !latest.current;
    let tick = 0;
    const measure = () => {
      if (!follow) return false;
      const height = `${Math.ceil(body.getBoundingClientRect().height)}px`;
      if (element.style.height === height) return false;
      element.style.height = height;
      return true;
    };
    const observer = follow ? new ResizeObserver(() => { if (measure()) quiet = 0; }) : null;
    observer?.observe(body);
    measure();
    const step = () => {
      if (!live || acted) return;
      quiet = measure() ? 0 : quiet + 1;
      if (quiet < QUIET_FRAMES) { tick = requestAnimationFrame(step); return; }
      acted = true;
      const run = () => { if (live) latest.current?.(body); };
      if (window.wb) window.wb.whenSized(run); else run();
    };
    if (!acted && view) tick = requestAnimationFrame(step);
    return () => { live = false; observer?.disconnect(); cancelAnimationFrame(tick); };
  }, [body, follow, frame]);
}

export default function VisViewportFrame({ act, children, className = "", frameRef, inert = false, size, title, touch = false }: {
  /** Runs once on the frame's body after its content settles, putting the mockup into one moment. */
  act?: (body: HTMLElement) => void;
  children: ReactNode;
  className?: string;
  /** The iframe, for owners measuring the preview (an agent's grade). */
  frameRef?: Ref<HTMLIFrameElement>;
  inert?: boolean;
  /** A fixed size in CSS pixels, as a device screen; without it the frame is as wide as its box and as tall as its content. */
  size?: { width: number; height: number };
  title: string;
  /** Forces touch-pointer (`coarse-touch:`) rules on, as a phone. */
  touch?: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [owner, setOwner] = useState<Document | null>(null);
  const sized = Boolean(size);
  useEffect(() => {
    const target = frame.current?.contentDocument;
    const view = target?.defaultView;
    if (!target || !view) return;
    const unregister = registerFrameRealm(view);
    const stop = mirrorPage(target, sized);
    if (touch) target.body.dataset.visCoarseTouch = "true";
    target.body.className = sized ? "m-0 h-full bg-canvas text-text" : "m-0 text-text";
    setOwner(target);
    return () => { stop(); unregister(); };
  }, [sized, touch]);
  // Chromium keeps focus working inside an inert frame's document, and a focused frame blurs on the page's next press,
  // closing whatever menu a state opened; an inert body inside freezes it for real.
  useLayoutEffect(() => { if (owner) owner.body.inert = inert; }, [inert, owner]);
  const floating = useMemo(() => owner ? frameOwnerDocument(owner) : null, [owner]);
  useContentHeight(frame, owner?.body ?? null, !sized, act);
  const setRef = useCallback((element: HTMLIFrameElement | null) => {
    frame.current = element;
    if (typeof frameRef === "function") return frameRef(element);
    if (frameRef) frameRef.current = element;
  }, [frameRef]);
  return <>
    <iframe
      className={`block border-0 ${size ? "max-w-full" : "w-full"} ${className}`}
      inert={inert}
      ref={setRef}
      style={size ? { height: size.height, width: size.width } : undefined}
      title={title}
    />
    {owner && floating ? createPortal(
      <OwnerDocumentContext.Provider value={floating}>
        <WorkbenchContextMenuProvider>{children}</WorkbenchContextMenuProvider>
        <DelegatedTooltips />
      </OwnerDocumentContext.Provider>,
      owner.body,
    ) : null}
  </>;
}
