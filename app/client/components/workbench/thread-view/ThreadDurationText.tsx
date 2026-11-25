/*
 * Exports:
 * - default ThreadDurationText: render a formatted thread duration with optional emphasis. Keywords: thread, duration, metadata, text.
 */
"use client";

import { formatDuration } from "workbench-shared/workbench/format-duration";
import TickText from "../../ui/TickText";

function joinClasses(...values: Array<string | undefined>) {
  return values.filter(Boolean).join(" ");
}

const EMPHASIS_CLASS = "font-medium text-text";

export default function ThreadDurationText({
  className,
  durationMs,
}: {
  className?: string;
  durationMs: number | null;
}) {
  const value = formatDuration(durationMs);
  if (!value) {
    return null;
  }

  return (
    <span className={joinClasses(className)}>
      {value.split(" ").map((part, index, parts) => (
        <span key={index}>
          <TickText className={EMPHASIS_CLASS} text={part} />
          {index < parts.length - 1 ? " " : null}
        </span>
      ))}
    </span>
  );
}
