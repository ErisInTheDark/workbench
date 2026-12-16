/*
 * Exports:
 * - THREAD_LIFECYCLE_GROUP_LABELS: the thread menu's Status and Conclude group labels.
 * - THREAD_STATUS_CONTROLS/THREAD_CONCLUDE_CONTROLS: the thread menu's Status and Conclude controls (label and icon each), shared
 *   by the sidebar menu that offers them and the transcript records of a personal agent's lifecycle changes.
 * - ThreadStatusControlId/ThreadConcludeControlId: their ids.
 * - lifecycleControl: one control's menu id, label and icon.
 */
import type { ComponentType } from "react";
import {
  ArchiveIcon, CompletedThreadIcon, NeedsAttentionThreadIcon, RestoreThreadIcon, SettleThreadIcon, StoppedThreadIcon, type IconProps,
} from "./workbench-icons";

interface ThreadLifecycleControl { Icon: ComponentType<IconProps>; label: string }

export const THREAD_LIFECYCLE_GROUP_LABELS = { status: "Status", conclude: "Conclude" } as const;

export const THREAD_STATUS_CONTROLS = {
  "needs-attention": { Icon: NeedsAttentionThreadIcon, label: "Needs attention" },
  completed: { Icon: CompletedThreadIcon, label: "Completed" },
  stopped: { Icon: StoppedThreadIcon, label: "Stopped" },
} as const satisfies Record<string, ThreadLifecycleControl>;
export type ThreadStatusControlId = keyof typeof THREAD_STATUS_CONTROLS;

export const THREAD_CONCLUDE_CONTROLS = {
  restore: { Icon: RestoreThreadIcon, label: "Restore" },
  settle: { Icon: SettleThreadIcon, label: "Settle" },
  archive: { Icon: ArchiveIcon, label: "Archive" },
} as const satisfies Record<string, ThreadLifecycleControl>;
export type ThreadConcludeControlId = keyof typeof THREAD_CONCLUDE_CONTROLS;

/** One control's menu id, label and icon, ready to spread into a context-menu control. */
export function lifecycleControl<Id extends string>(controls: Record<Id, ThreadLifecycleControl>, id: Id) {
  const { Icon, label } = controls[id];
  return { icon: <Icon size={16} />, id, label };
}
