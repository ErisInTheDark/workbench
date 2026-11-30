/*
 * Exports:
 * - default ThreadInlineCode: the shared inline-code surface of thread content; a clipped one reveals its full text on hover.
 */
import type { ReactNode } from "react";

import { tooltip } from "../../ui/tooltip-attributes";

export default function ThreadInlineCode({
  children,
  className = "",
  fullText,
}: {
  children: ReactNode;
  className?: string;
  /** Shown on hover while a clamped class cuts the code short. */
  fullText?: string;
}) {
  return (
    <code
      className={`rounded-[0.35rem] bg-[color-mix(in_srgb,var(--text)_7%,transparent)] px-[0.34em] py-[0.08em] font-mono not-italic text-[0.94em]${className ? ` ${className}` : ""}`}
      data-thread-inline-code="true"
      {...tooltip(fullText, { whenClipped: true })}
    >
      {children}
    </code>
  );
}
