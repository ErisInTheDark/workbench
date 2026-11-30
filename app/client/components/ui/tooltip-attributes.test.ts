/*
 * Exports:
 * - No production exports; regression wards for how `tooltip()` binds hover content to elements and how delegated
 *   tooltips find their anchor, content and layer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type Ref, type RefCallback } from "react";

import {
  readDelegatedTooltip,
  subscribeDelegatedTooltips,
  tooltip,
  tooltipAnchorChain,
  tooltipAnchorLayer,
} from "./tooltip-attributes";

/** The slice of Element the delegated lookup reads. */
function fakeElement(attributes: Record<string, string> = {}, parentElement: Element | null = null) {
  const element = {
    parentElement,
    getAttribute: (name: string) => attributes[name] ?? null,
    closest: (selector: string) => {
      const attribute = /^\[([\w-]+)\]$/u.exec(selector)?.[1];
      for (let current: Element | null = element as unknown as Element; current; current = current.parentElement) {
        if (attribute && current.getAttribute(attribute) !== null) return current;
      }
      return null;
    },
  };
  return element as unknown as Element;
}

/** Plays React's part: binds the returned ref to an element and hands back its cleanup. */
function bind({ ref }: { ref?: Ref<Element> }, element: Element) {
  assert.equal(typeof ref, "function");
  const cleanup = (ref as RefCallback<Element>)(element);
  assert.equal(typeof cleanup, "function");
  return cleanup as () => void;
}

test("plain text travels as a data attribute that delegated lookup reads from any descendant", () => {
  assert.deepEqual(tooltip("Copy message", { placement: "bottom" }), { "data-tooltip": "Copy message", "data-tooltip-placement": "bottom" });
  assert.deepEqual(tooltip(""), {});
  assert.deepEqual(tooltip(undefined), {});

  const anchor = fakeElement({ "data-tooltip": "Copy message", "data-tooltip-placement": "bottom" });
  assert.deepEqual(tooltipAnchorChain(fakeElement({}, anchor)), [anchor]);
  assert.deepEqual(readDelegatedTooltip(anchor), { content: "Copy message", placement: "bottom", interactive: false });
  assert.deepEqual(tooltipAnchorChain(fakeElement({ "data-tooltip": "" })), []);
});

test("text with tooltip options beyond placement registers like rich content", () => {
  const anchor = fakeElement();
  const release = bind(tooltip("Folder index", { delayMs: 350, placement: "bottom" }), anchor);
  assert.deepEqual(readDelegatedTooltip(anchor), { content: "Folder index", delayMs: 350, interactive: false, placement: "bottom", surfaceClassName: undefined });
  release();
});

test("rich content registers on its element until the ref releases it", () => {
  const content = createElement("b", null, "Lifetime tokens");
  const anchor = fakeElement();
  const changed: Element[] = [];
  const unsubscribe = subscribeDelegatedTooltips(element => changed.push(element));
  const release = bind(tooltip(content, { interactive: true }), anchor);

  assert.deepEqual(tooltipAnchorChain(fakeElement({}, anchor)), [anchor]);
  assert.deepEqual(readDelegatedTooltip(anchor), { content, delayMs: undefined, placement: "top", interactive: true, surfaceClassName: undefined });
  release();
  assert.equal(readDelegatedTooltip(anchor), null);
  assert.deepEqual(changed, [anchor, anchor]);
  unsubscribe();
});

test("rich content can be hovered by default while plain text cannot", () => {
  const anchor = fakeElement();
  const release = bind(tooltip(createElement("b", null, "card")), anchor);
  assert.equal(readDelegatedTooltip(anchor)?.interactive, true);
  release();
  const fixed = fakeElement();
  const releaseFixed = bind(tooltip(createElement("b", null, "card"), { interactive: false }), fixed);
  assert.equal(readDelegatedTooltip(fixed)?.interactive, false);
  releaseFixed();
  assert.equal(readDelegatedTooltip(fakeElement(tooltip("Copy") as Record<string, string>))?.interactive, false);
});

test("a re-render's binding survives the previous render's late cleanup", () => {
  const anchor = fakeElement();
  const second = createElement("b", null, "second");
  const releaseFirst = bind(tooltip(createElement("b", null, "first")), anchor);
  const releaseSecond = bind(tooltip(second), anchor);
  releaseFirst();
  assert.equal(readDelegatedTooltip(anchor)?.content, second);
  releaseSecond();
  assert.equal(readDelegatedTooltip(anchor), null);
});

test("nested anchors chain outermost first and stop at the tooltip surface holding them", () => {
  const row = fakeElement();
  const releaseRow = bind(tooltip(createElement("b", null, "row")), row);
  const time = fakeElement({ "data-tooltip": "Thu 26 Nov" }, row);
  assert.deepEqual(tooltipAnchorChain(fakeElement({}, time)), [row, time]);
  assert.deepEqual(tooltipAnchorChain(fakeElement({}, row)), [row]);

  const surface = fakeElement({ "data-tooltip-surface": "" }, time);
  const inside = fakeElement({ "data-tooltip": "Reveal" }, surface);
  assert.deepEqual(tooltipAnchorChain(inside), [inside]);
  releaseRow();
});

test("the element's own ref stays bound beside rich content and passes through untouched with text", () => {
  const own: { current: Element | null } = { current: null };
  const anchor = fakeElement();
  const release = bind(tooltip(createElement("b", null, "rich"), { ref: own }), anchor);
  assert.equal(own.current, anchor);
  release();
  assert.equal(own.current, null);
  assert.equal(tooltip("Plain", { ref: own }).ref, own);
});

test("clipped-only tooltips read while their text overflows and vanish once it fits", () => {
  const box = { scrollWidth: 240, clientWidth: 120, scrollHeight: 20, clientHeight: 20 };
  const measured = (element: Element) => Object.defineProperties(element, {
    scrollWidth: { get: () => box.scrollWidth }, clientWidth: { get: () => box.clientWidth },
    scrollHeight: { get: () => box.scrollHeight }, clientHeight: { get: () => box.clientHeight },
  });
  const attributes = tooltip("app/client/components/ui/Tooltip.tsx", { whenClipped: true });
  const plain = measured(fakeElement(attributes as Record<string, string>));
  const rich = measured(fakeElement());
  const release = bind(tooltip(createElement("b", null, "full"), { whenClipped: true }), rich);

  assert.equal(readDelegatedTooltip(plain)?.content, "app/client/components/ui/Tooltip.tsx");
  assert.deepEqual(tooltipAnchorChain(plain), [plain]);
  assert.notEqual(readDelegatedTooltip(rich), null);

  box.scrollWidth = 120;
  assert.equal(readDelegatedTooltip(plain), null);
  assert.deepEqual(tooltipAnchorChain(plain), []);
  assert.equal(readDelegatedTooltip(rich), null);

  box.scrollHeight = 40;
  assert.notEqual(readDelegatedTooltip(plain), null);
  release();
});

test("anchors inside a tooltip surface open one layer above it", () => {
  const surface = fakeElement({ "data-tooltip-layer": "1" });
  assert.equal(tooltipAnchorLayer(fakeElement({}, surface)), 2);
  assert.equal(tooltipAnchorLayer(fakeElement()), 0);
});
