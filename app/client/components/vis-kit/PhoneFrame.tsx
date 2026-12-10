/*
 * Exports:
 * - default PhoneFrame: render real components as a phone shows them: inside an iframe at phone width, so width media queries
 *   (`md:` and friends) answer as on a phone, with touch-pointer (`coarse-touch:`) rules forced on; the page's styles, theme and
 *   React contexts carry in, and the page's DOM checks accept the frame's nodes and events. JS media checks still see the page.
 */
"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Copies the page's styles and theme attributes into the frame, again whenever they change. */
function mirrorPage(target: Document) {
  const sync = () => {
    target.head.replaceChildren(...[...document.head.querySelectorAll("style, link[rel='stylesheet']")].map(node => node.cloneNode(true)));
    for (const { name, value } of [...document.documentElement.attributes]) target.documentElement.setAttribute(name, value);
    target.documentElement.style.height = "100%";
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  observer.observe(document.documentElement, { attributes: true });
  return () => observer.disconnect();
}

const ordinaryHasInstance = Function.prototype[Symbol.hasInstance];
let crossRealmInstanceof = false;

/**
 * The page's code runs against the frame's nodes and events, whose classes come from the frame's window, so `instanceof Element`
 * would fail and real handlers would ignore them. Once a frame exists, the page's DOM classes also recognise their frame twins.
 */
function recogniseFrameNodes() {
  if (crossRealmInstanceof) return;
  crossRealmInstanceof = true;
  const page = window as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(window)) {
    if (!/^(Node|Element|Document|Text|HTML\w*Element|SVG\w*Element|\w*Event)$/u.test(name) || typeof page[name] !== "function") continue;
    Object.defineProperty(page[name], Symbol.hasInstance, {
      configurable: true,
      value(this: unknown, value: unknown) {
        if (ordinaryHasInstance.call(this, value)) return true;
        const frame = (value as { ownerDocument?: Document | null; view?: Window | null; target?: { ownerDocument?: Document } } | null);
        const realm = (frame?.ownerDocument ?? frame?.target?.ownerDocument)?.defaultView as unknown as Record<string, unknown> | null | undefined;
        const twin = realm && realm !== page ? realm[name] : null;
        return typeof twin === "function" && ordinaryHasInstance.call(twin, value);
      },
    });
  }
}

/** `width` and `height` in CSS pixels; a common phone by default. */
export default function PhoneFrame({ children, height = 760, width = 390 }: { children: ReactNode; height?: number; width?: number }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [body, setBody] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const target = frameRef.current?.contentDocument;
    if (!target) return;
    recogniseFrameNodes();
    const stop = mirrorPage(target);
    target.body.dataset.visCoarseTouch = "true";
    target.body.className = "m-0 h-full bg-canvas text-text";
    setBody(target.body);
    return stop;
  }, []);
  return <>
    <iframe className="block max-w-full rounded-[1.75rem] border-4 border-fg/15" ref={frameRef} style={{ height, width }} title="Phone" />
    {body ? createPortal(children, body) : null}
  </>;
}
