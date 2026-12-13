/* No production exports. Protect native kit component composition from serialized template nodes. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ThreadComponentNode } from "workbench-shared/workbench/thread/thread-component-tree";
import { renderThreadComponentNode } from "./thread-component-render";
import { ThreadComponentFrame } from "./ThreadComponentTree";

const IMAGE = { $workbench: "element", type: "img", props: { src: "data:image/png;base64,AAAA", alt: "capture" } } satisfies ThreadComponentNode;

function renderFramed(tree: ThreadComponentNode, inline: boolean) {
  return renderToStaticMarkup(<ThreadComponentFrame inline={inline}>{renderThreadComponentNode(tree)}</ThreadComponentFrame>);
}

test("block component images open the lightbox", () => {
  assert.match(renderFramed(IMAGE, false), /<img[^>]*role="button"/u);
});

test("images in summary lines and inside links keep their host's click", () => {
  assert.doesNotMatch(renderFramed(IMAGE, true), /role="button"/u);
  const linked = renderFramed({ $workbench: "element", type: "a", props: { href: "https://example.com", children: IMAGE } }, false);
  assert.match(linked, /<img/u);
  assert.doesNotMatch(linked, /role="button"/u);
});

test("component links open outside the Workbench tab", () => {
  const html = renderToStaticMarkup(renderThreadComponentNode({
    $workbench: "element", type: "a", props: { href: "https://trello.com/c/abc", children: "card" },
  }));
  assert.match(html, /target="_blank"/u);
  assert.match(html, /rel="noreferrer"/u);
});

test("serialized kit options render their initial selected content", () => {
  const html = renderToStaticMarkup(renderThreadComponentNode({
    $workbench: "element", type: "kit:Options",
    props: {
      label: "choices",
      children: [
        { $workbench: "element", type: "kit:Option", props: { title: "first", children: "first content" } },
        { $workbench: "element", type: "kit:Option", props: { title: "second", children: "second content" } },
      ],
    },
  }));
  assert.match(html, /first content/u);
  assert.doesNotMatch(html, /second content/u);
});
