/*
 * Exports:
 * - registerFrameRealm: let the page's code work on a vis preview frame's document as if it were the page's own: its
 *   DOM classes recognise the frame's nodes (copies included), and while the frame has focus the page's selection, active
 *   element, point lookups and `selectionchange` events are the frame's. Custom highlights the page sets paint in it too.
 *   Returns the unregister.
 */

/** Preview frames now mounted; the page's patched globals consult these. */
const frames = new Set<Window>();
const ordinaryHasInstance = Function.prototype[Symbol.hasInstance];
/** The page's own focus getter, captured on first registration: modules also load outside browsers. */
let pageActiveElement: (() => Element | null) | null = null;

/** The registered frame whose iframe holds the page's focus. */
function focusedFrame(): Window | null {
  const active = pageActiveElement?.();
  const view = active instanceof HTMLIFrameElement ? active.contentWindow : null;
  return view && frames.has(view) ? view : null;
}

/**
 * The page's code runs against the frame's nodes and events, whose classes come from the frame's window, so `instanceof
 * Element` would fail and real handlers would ignore them. Each page DOM class also recognises its twin in every frame,
 * whatever document a node has since moved into.
 */
function recogniseFrameNodes() {
  const page = window as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(window)) {
    if (!/^(Node|Element|Document|Text|Range|HTML\w*Element|SVG\w*Element|\w*Event)$/u.test(name) || typeof page[name] !== "function") continue;
    Object.defineProperty(page[name], Symbol.hasInstance, {
      configurable: true,
      value(this: unknown, value: unknown) {
        if (ordinaryHasInstance.call(this, value)) return true;
        if (typeof value !== "object" || value === null) return false;
        for (const frame of frames) {
          const twin = (frame as unknown as Record<string, unknown>)[name];
          if (typeof twin === "function" && ordinaryHasInstance.call(twin, value)) return true;
        }
        return false;
      },
    });
  }
}

/** Selection, focus and point lookups answer for the focused frame, as they would if its content were the page's. */
function followFocusedFrame() {
  const pageSelection = window.getSelection.bind(window);
  const selection = () => focusedFrame()?.getSelection() ?? pageSelection();
  window.getSelection = selection;
  document.getSelection = selection;
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get() {
      return focusedFrame()?.document.activeElement ?? pageActiveElement?.() ?? null;
    },
  });
  const lookups = ["elementFromPoint", "elementsFromPoint", "caretRangeFromPoint", "caretPositionFromPoint"] as const;
  for (const name of lookups) {
    const own = (document as unknown as Record<string, unknown>)[name];
    if (typeof own !== "function") continue;
    Object.defineProperty(document, name, {
      configurable: true,
      value: (...args: unknown[]) => {
        const frame = focusedFrame();
        return frame
          ? (frame.document as unknown as Record<string, (...rest: unknown[]) => unknown>)[name](...args)
          : own.apply(document, args);
      },
    });
  }
}

/** A window's custom highlight registry, where the browser has one. */
function highlightsOf(view: Window): HighlightRegistry | null {
  const css = (view as Window & { CSS?: typeof CSS }).CSS;
  return css && "highlights" in css ? css.highlights : null;
}

/** The page's custom highlight registry, mirrored into every frame so ranges over a frame's text paint there. */
function mirrorHighlights() {
  const registry = highlightsOf(window);
  if (!registry) return;
  const set = registry.set.bind(registry);
  const remove = registry.delete.bind(registry);
  registry.set = (name, highlight) => {
    for (const frame of frames) highlightsOf(frame)?.set(name, highlight);
    return set(name, highlight);
  };
  registry.delete = (name) => {
    for (const frame of frames) highlightsOf(frame)?.delete(name);
    return remove(name);
  };
}

function patchPage() {
  if (pageActiveElement) return;
  const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "activeElement");
  pageActiveElement = () => (descriptor?.get?.call(document) ?? null) as Element | null;
  recogniseFrameNodes();
  followFocusedFrame();
  mirrorHighlights();
}

export function registerFrameRealm(frame: Window) {
  patchPage();
  frames.add(frame);
  const pageHighlights = highlightsOf(window);
  if (pageHighlights) for (const [name, highlight] of pageHighlights) highlightsOf(frame)?.set(name, highlight);
  const forward = () => document.dispatchEvent(new Event("selectionchange"));
  frame.document.addEventListener("selectionchange", forward);
  return () => {
    frames.delete(frame);
    frame.document.removeEventListener("selectionchange", forward);
  };
}
