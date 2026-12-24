/*
 * Exports:
 * - default WorkbenchThreadPriorityIcon: the pin or snooze marker a sidebar thread or folder shows for its priority.
 * - WorkbenchThreadPriority: which marker it shows.
 */

import { swapMotionClassName } from "../../tailwind/enter-motion-classes";
import { PinIcon, SnoozedThreadIcon } from "./workbench-icons";

export type WorkbenchThreadPriority = "pinned" | "snoozed";

export default function WorkbenchThreadPriorityIcon({ className = "", priority, size }: {
  className?: string;
  priority: WorkbenchThreadPriority;
  size: 14 | 16;
}) {
  const Icon = priority === "snoozed" ? SnoozedThreadIcon : PinIcon;
  return (
    <span data-role="thread-priority-icon" data-thread-priority={priority} className={`
      inline-flex size-4 shrink-0 items-center justify-center ${swapMotionClassName}
      ${className}
    `}>
      <Icon size={size} />
    </span>
  );
}
