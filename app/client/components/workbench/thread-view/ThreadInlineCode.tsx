/*
 * Exports:
 * - default ThreadInlineCode: render the shared inline-code surface used throughout thread content. Keywords: thread, inline code, markdown, typography.
 */
import type { ReactNode } from "react";

import { tooltip as tooltipFor } from "../../ui/tooltip-attributes";

export default function ThreadInlineCode({
  children,
  className = "",
  tooltip,
}: {
  children: ReactNode;
  className?: string;
  tooltip?: ReactNode;
}) {
  return (
    <code
      className={`rounded-[0.35rem] bg-[color-mix(in_srgb,var(--text)_7%,transparent)] px-[0.34em] py-[0.08em] font-mono not-italic text-[0.94em]${className ? ` ${className}` : ""}`}
      data-thread-inline-code="true"
      {...tooltipFor(tooltip)}
    >
      {children}
    </code>
  );
}
