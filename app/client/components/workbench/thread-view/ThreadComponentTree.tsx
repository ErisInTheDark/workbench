/*
 * Exports:
 * - ThreadComponentFrame: the box a skill component draws in, a block (its images zoom) or inline in a line at its own width.
 * - default ThreadComponentTree: draw one rendered skill-component tree, as a block or inline in a line, falling back to
 *   given content if drawing throws.
 */
"use client";

import { Component, type ReactNode } from "react";
import type { ThreadComponentNode } from "workbench-shared/workbench/thread/thread-component-tree";
import { renderThreadComponentNode } from "./thread-component-render";
import { ThreadComponentImageZoom } from "./ThreadComponentImage";
import type { ThreadRenderOptions } from "./thread-markdown-render";

class RenderBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function ComponentTree({ tree, options }: { tree: ThreadComponentNode; options?: ThreadRenderOptions }) {
  return renderThreadComponentNode(tree, options);
}

export function ThreadComponentFrame({ children, inline }: {
  children: ReactNode;
  /** Flows within a line of text at its own width, as a component drawn inside a call's summary. */
  inline: boolean;
}) {
  // A click inside a call's summary line expands the row, so only block components zoom their images.
  return inline
    ? <span className="inline-flex shrink-0 items-center align-middle" data-wb-component="true">{children}</span>
    : <ThreadComponentImageZoom.Provider value><div data-wb-component="true">{children}</div></ThreadComponentImageZoom.Provider>;
}

export default function ThreadComponentTree({ fallback, inline = false, options, tree }: {
  fallback: ReactNode;
  inline?: boolean;
  options?: ThreadRenderOptions;
  tree: ThreadComponentNode;
}) {
  return (
    <RenderBoundary fallback={fallback}>
      <ThreadComponentFrame inline={inline}>
        <ComponentTree tree={tree} options={options} />
      </ThreadComponentFrame>
    </RenderBoundary>
  );
}
