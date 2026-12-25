/*
 * Exports:
 * - OwnerDocument: the document and window floating layers (menus, tooltips, popovers, dialogs) draw into, listen on and
 *   measure, read when they run, so rendering without a DOM (static markup) never touches either.
 * - OwnerDocumentContext/useOwnerDocument: the app's own outside any frame; a frame rendering app components (a vis
 *   preview, a phone) provides its own (frameOwnerDocument), so they stay inside it.
 * - frameOwnerDocument: the OwnerDocument of a frame's document.
 * - viewportBounds: the visible part of a window, where floating layers clamp.
 */
import { createContext, useContext } from "react";

export interface OwnerDocument {
  document(): Document;
  window(): Window;
}

const APP_OWNER: OwnerDocument = { document: () => document, window: () => window };

export const OwnerDocumentContext = createContext<OwnerDocument>(APP_OWNER);

export function useOwnerDocument(): OwnerDocument {
  return useContext(OwnerDocumentContext);
}

export function frameOwnerDocument(frame: Document): OwnerDocument {
  return { document: () => frame, window: () => frame.defaultView ?? window };
}

export function viewportBounds(view: Window) {
  const viewport = view.visualViewport;
  return {
    width: viewport?.width ?? view.innerWidth, height: viewport?.height ?? view.innerHeight,
    left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0,
  };
}
