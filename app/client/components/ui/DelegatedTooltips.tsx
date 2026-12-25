/*
 * Exports:
 * - default DelegatedTooltips: mount once per React root and once per frame owning a document; shows the Workbench Tooltip for whatever `tooltip()` or
 *   `data-tooltip` anchors the pointer is over, including markup React does not own. Anchors nested inside each other
 *   stack their contents in one panel; anchors inside a tooltip open one layer up. Rich content renders with the
 *   contexts of the tree its anchor sits in, and follows content changes while shown.
 */
"use client";

import { useEffect, useReducer, useState, type ReactNode } from "react";

import FiberContextBridge, { readFiberContexts } from "./fiber-contexts";
import { useOwnerDocument } from "./owner-document";
import Tooltip from "./Tooltip";
import {
  readDelegatedTooltip,
  subscribeDelegatedTooltips,
  tooltipAnchorChain,
  tooltipAnchorLayer,
  type DelegatedTooltip,
} from "./tooltip-attributes";
import { isTooltipPointerSupported } from "./tooltip-geometry";

const anchorKeys = new WeakMap<Element, number>();
let nextAnchorKey = 0;

function anchorKey(anchor: Element) {
  let key = anchorKeys.get(anchor);
  if (key === undefined) {
    key = ++nextAnchorKey;
    anchorKeys.set(anchor, key);
  }
  return key;
}

function sameChain(left: readonly Element[] | undefined, right: readonly Element[]) {
  return left?.length === right.length && left.every((anchor, index) => anchor === right[index]);
}

function sectionContent(anchor: Element, tooltip: DelegatedTooltip): ReactNode {
  return typeof tooltip.content === "string"
    ? <span className="whitespace-pre-line">{tooltip.content}</span>
    : <FiberContextBridge contexts={readFiberContexts(anchor)}>{tooltip.content}</FiberContextBridge>;
}

function LayerTooltip({ chain }: { chain: readonly Element[] }) {
  const sections = chain.flatMap(anchor => {
    const tooltip = readDelegatedTooltip(anchor);
    return tooltip ? [{ anchor, tooltip }] : [];
  });
  const outer = sections[0];
  if (!outer) return null;
  return (
    <Tooltip
      anchor={outer.anchor}
      content={sections.map(({ anchor, tooltip }, index) => (
        <div className={index ? "mt-2 border-t border-fg/10 pt-2" : undefined} key={anchorKey(anchor)}>
          {sectionContent(anchor, tooltip)}
        </div>
      ))}
      delayMs={outer.tooltip.delayMs}
      interactive={sections.some(({ tooltip }) => tooltip.interactive)}
      key={anchorKey(outer.anchor)}
      placement={outer.tooltip.placement}
      surfaceClassName={outer.tooltip.surfaceClassName}
    />
  );
}

export default function DelegatedTooltips() {
  /** Index is the tooltip layer: the hovered anchor chain on it, outermost first. */
  const [chains, setChains] = useState<readonly (readonly Element[] | undefined)[]>([]);
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const owner = useOwnerDocument();

  useEffect(() => {
    const bind = (event: PointerEvent) => {
      if (!isTooltipPointerSupported(event.pointerType) || !(event.target instanceof Element)) return;
      const chain = tooltipAnchorChain(event.target);
      if (!chain.length) return;
      const layer = tooltipAnchorLayer(chain[0]!);
      setChains(previous => {
        if (sameChain(previous[layer], chain)) return previous;
        // Higher layers live inside this layer's tooltip, so they outlast only changes within the same outer anchor.
        const next = previous[layer]?.[0] === chain[0] ? [...previous] : previous.slice(0, layer);
        next[layer] = chain;
        return next;
      });
    };
    const page = owner.document();
    page.addEventListener("pointerover", bind, { passive: true });
    return () => page.removeEventListener("pointerover", bind);
  }, [owner]);

  useEffect(() => {
    const bound = new Set(chains.flatMap(chain => chain ?? []));
    if (!bound.size) return;
    const unsubscribe = subscribeDelegatedTooltips(anchor => { if (bound.has(anchor)) refresh(); });
    const observer = new MutationObserver(refresh);
    for (const anchor of bound) observer.observe(anchor, { attributeFilter: ["data-tooltip", "data-tooltip-placement"] });
    return () => {
      unsubscribe();
      observer.disconnect();
    };
  }, [chains]);

  return chains.map((chain, layer) => chain ? <LayerTooltip chain={chain} key={layer} /> : null);
}
