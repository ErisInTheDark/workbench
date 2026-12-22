/*
 * Exports:
 * - default ThreadColorText: paint agent-authored `<color>` tag content in its resolved colour; an unreadable colour leaves it plain. `block` wraps whole blocks, marked by a bar in the same colour.
 */

import type { ReactNode } from "react";

import type { ThreadTextColor } from "../../../workbench/markdown/thread-emphasis-markup";
import { getThreadTextColorStyle } from "./thread-markdown-emphasis-colors";

export default function ThreadColorText ({ block = false, children, className = "", color }: {
  block?: boolean;
  children: ReactNode;
  className?: string;
  color: ThreadTextColor | null;
}) {
  const paint = color === null ? null : getThreadTextColorStyle(color);
  const Tag = block ? "div" : "span";
  return (
    <Tag
      className={`
        ${paint?.className ?? ""}
        ${block && paint ? "border-l-2 border-current pl-3" : ""}
        ${className}
      `.trim() || undefined}
      data-thread-color={color ?? undefined}
      style={paint?.style}
    >
      {children}
    </Tag>
  );
}
