/*
 * Keywords: thread, timestamp, relative time, message footer.
 * Exports:
 * - default ThreadMessageTimestamp: a live relative event time beneath transcript content, with its full time on hover, and
 *   optional actions for the content above it in the same row, the time outermost.
 */
import type { ReactNode } from "react";

import WorkbenchRelativeTime from "../WorkbenchRelativeTime";

export default function ThreadMessageTimestamp({
  actions,
  align = "left",
  className = "",
  timestampSeconds,
}: {
  /** Buttons for the content above, such as copy, drawn beside the time; nothing draws without a time. */
  actions?: ReactNode;
  align?: "left" | "right";
  className?: string;
  timestampSeconds: number | null;
}) {
  if (timestampSeconds === null || !Number.isFinite(timestampSeconds)) return null;
  const time = <WorkbenchRelativeTime timestampMs={timestampSeconds * 1_000} />;
  if (!actions) {
    return (
      <p className={`
        m-0 text-[0.67em] leading-[1.5] text-fg/muted
        ${align === "right" ? "text-right" : ""}
        ${className}
      `}>
        {time}
      </p>
    );
  }
  // The time hugs the edge its content hugs; the actions sit inboard of it.
  return (
    <div
      className={`
        m-0 flex items-center gap-1 text-[0.67em] leading-[1.5] text-fg/muted
        ${align === "right" ? "flex-row-reverse" : ""}
        ${className}
      `}
      data-thread-stamp-actions=""
    >
      <span>{time}</span>
      <span className="flex items-center">{actions}</span>
    </div>
  );
}
