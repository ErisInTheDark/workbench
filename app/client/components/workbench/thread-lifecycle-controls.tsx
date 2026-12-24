/*
 * Exports:
 * - THREAD_LIFECYCLE_GROUP_LABELS: the thread menu's Status and Conclude group labels.
 * - THREAD_STATUS_CONTROLS/THREAD_CONCLUDE_CONTROLS: the thread menu's Status and Conclude controls (label and icon each), shared
 *   by the sidebar menu that offers them and the transcript records of a personal agent's lifecycle changes.
 * - ThreadStatusControlId/ThreadConcludeControlId: their ids.
 * - lifecycleControl: one control's menu id, label and icon.
 * - threadStatusControlGroup: the Status control group for a thread the user works with, shared by sidebar rows, forwarded
 *   subagent rows and their tabs.
 */
import type { ComponentType } from "react";
import {
  isWorkbenchSidebarThreadCompletionAvailable, isWorkbenchThreadStatusProviderOwned,
} from "workbench-shared/workbench/thread/thread-state";
import { getNeedsAttentionThreadStatusTone } from "./workbench-thread-status-colors";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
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

type StatusEntry = Exclude<Parameters<typeof isWorkbenchSidebarThreadCompletionAvailable>[0], { entryKind: "draft" }>;
type ThreadStatus = "completed" | "needsAttention" | "stopped";

/**
 * The menu's Status group for a thread the user works with: a top-level thread or a forwarded subagent. While the agent
 * owns its status (working, or asking), only completing an answerable ask or stopping it through `onStop` applies; without
 * `onStop` Stopped stays disabled then.
 */
export function threadStatusControlGroup({ archived = false, entry, onStatus, onStop, snoozed = false }: {
  archived?: boolean;
  entry: StatusEntry;
  onStatus: (status: ThreadStatus) => void;
  onStop?: () => void;
  snoozed?: boolean;
}): WorkbenchContextMenuDefinition["items"][number] {
  const { lifecycle } = entry;
  const providerOwned = isWorkbenchThreadStatusProviderOwned(lifecycle);
  const canComplete = isWorkbenchSidebarThreadCompletionAvailable(entry);
  const select = (status: ThreadStatus) => {
    if (providerOwned && !(status === "completed" && canComplete)) {
      if (status === "stopped") onStop?.();
      return;
    }
    if (lifecycle.kind !== status) onStatus(status);
  };
  return {
    closeOnSelect: false,
    controls: [{
      checked: lifecycle.kind === "needsAttention",
      disabled: archived || lifecycle.kind === "working",
      ...lifecycleControl(THREAD_STATUS_CONTROLS, "needs-attention"),
      onSelect: () => select("needsAttention"),
      tone: getNeedsAttentionThreadStatusTone(!snoozed),
    }, {
      checked: lifecycle.kind === "completed",
      disabled: archived || (providerOwned && !canComplete),
      ...lifecycleControl(THREAD_STATUS_CONTROLS, "completed"),
      onSelect: () => select("completed"),
      tone: "completed",
    }, {
      checked: lifecycle.kind === "stopped",
      disabled: archived || (providerOwned && !onStop),
      ...lifecycleControl(THREAD_STATUS_CONTROLS, "stopped"),
      onSelect: () => select("stopped"),
      tone: "stopped",
    }],
    id: "status",
    kind: "control-group",
    label: THREAD_LIFECYCLE_GROUP_LABELS.status,
    presentation: "connected",
  };
}
