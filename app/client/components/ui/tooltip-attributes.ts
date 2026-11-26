/*
 * Exports:
 * - TooltipOptions: placement, interactivity, show delay and surface classes for `tooltip()`.
 * - TooltipAttributes: props `tooltip()` returns for spreading onto the hovered element.
 * - DelegatedTooltip: one anchor's current content and options.
 * - tooltip: bind hover content to an element; plain text becomes `data-tooltip`, anything richer registers through a ref.
 * - readDelegatedTooltip: an anchor's current tooltip, or null once it has none.
 * - tooltipAnchorChain: the anchors at and around a pointer target on its layer, outermost first; their contents stack.
 * - tooltipAnchorLayer: the tooltip layer an anchor opens on; one above the tooltip surface holding it.
 * - subscribeDelegatedTooltips: hear rich content registering on or leaving an element.
 */
import type { ReactNode, Ref, RefCallback } from "react";

import type { TooltipPlacement } from "./tooltip-geometry";

export interface TooltipOptions {
  placement?: TooltipPlacement;
  /** The pointer may move onto the tooltip to use controls inside it. */
  interactive?: boolean;
  delayMs?: number;
  surfaceClassName?: string;
}

export interface TooltipAttributes {
  "aria-haspopup"?: "dialog";
  "data-tooltip"?: string;
  "data-tooltip-placement"?: TooltipPlacement;
  ref?: RefCallback<Element>;
}

export interface DelegatedTooltip extends Required<Pick<TooltipOptions, "placement" | "interactive">> {
  content: ReactNode;
  delayMs?: number;
  surfaceClassName?: string;
}

const PLACEMENTS: ReadonlySet<string> = new Set<TooltipPlacement>(["right", "top", "bottom"]);
const DEFAULT_PLACEMENT: TooltipPlacement = "top";
/** Tooltip surfaces carry this; anchors inside one belong to a higher layer than anchors around it. */
export const TOOLTIP_SURFACE_ATTRIBUTE = "data-tooltip-surface";

const rich = new WeakMap<Element, DelegatedTooltip>();
const listeners = new Set<(anchor: Element) => void>();

function changed(anchor: Element) {
  for (const listener of listeners) listener(anchor);
}

/** Binds the element's own ref and returns how to unbind it. */
function bindOwnRef<T>(ref: Ref<T> | undefined, element: T): () => void {
  if (typeof ref === "function") {
    const cleanup = ref(element);
    return typeof cleanup === "function" ? cleanup : () => { ref(null); };
  }
  if (ref) {
    ref.current = element;
    return () => { ref.current = null; };
  }
  return () => {};
}

export function tooltip(content: ReactNode, options?: TooltipOptions): TooltipAttributes;
/** Takes the element's own ref, which a spread `ref` would otherwise replace; rich content rebinds it each render. */
export function tooltip<T extends Element>(
  content: ReactNode,
  options: TooltipOptions & { ref: Ref<T> | undefined },
): Omit<TooltipAttributes, "ref"> & { ref?: Ref<T> | RefCallback<T> };
export function tooltip<T extends Element>(
  content: ReactNode,
  { delayMs, interactive = false, placement, ref, surfaceClassName }: TooltipOptions & { ref?: Ref<T> } = {},
): Omit<TooltipAttributes, "ref"> & { ref?: Ref<T> | RefCallback<T> } {
  if (content === null || content === undefined || content === false || content === "") return ref ? { ref } : {};
  const plain = typeof content === "string" || typeof content === "number";
  if (plain && !interactive && delayMs === undefined && surfaceClassName === undefined) {
    return { "data-tooltip": String(content), "data-tooltip-placement": placement, ...(ref ? { ref } : {}) };
  }
  const entry: DelegatedTooltip = { content, delayMs, interactive, placement: placement ?? DEFAULT_PLACEMENT, surfaceClassName };
  return {
    ...(interactive ? { "aria-haspopup": "dialog" as const } : {}),
    ref: (element: T | null) => {
      if (!element) return;
      rich.set(element, entry);
      changed(element);
      const unbindOwnRef = bindOwnRef(ref, element);
      return () => {
        // A re-render binds its new entry before or after this cleanup runs; only the entry still registered leaves.
        if (rich.get(element) === entry) {
          rich.delete(element);
          changed(element);
        }
        unbindOwnRef();
      };
    },
  };
}

export function readDelegatedTooltip(anchor: Element): DelegatedTooltip | null {
  const registered = rich.get(anchor);
  if (registered) return registered;
  const text = anchor.getAttribute("data-tooltip");
  if (!text) return null;
  const placement = anchor.getAttribute("data-tooltip-placement");
  return {
    content: text,
    placement: placement && PLACEMENTS.has(placement) ? placement as TooltipPlacement : DEFAULT_PLACEMENT,
    interactive: false,
  };
}

export function tooltipAnchorChain(target: Element): Element[] {
  const chain: Element[] = [];
  for (let element: Element | null = target; element; element = element.parentElement) {
    if (readDelegatedTooltip(element)) chain.unshift(element);
    if (element.getAttribute(TOOLTIP_SURFACE_ATTRIBUTE) !== null) break;
  }
  return chain;
}

export function tooltipAnchorLayer(anchor: Element) {
  const host = anchor.closest("[data-tooltip-layer]");
  return host ? Number(host.getAttribute("data-tooltip-layer")) + 1 : 0;
}

export function subscribeDelegatedTooltips(listener: (anchor: Element) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
