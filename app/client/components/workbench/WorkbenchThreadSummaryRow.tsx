/*
 * Exports:
 * - default WorkbenchThreadSummaryRow: one compact thread link for hover cards: status glyph, title and ticking relative
 *   time; it opens the thread and shows the thread's own card (status included) on hover.
 */
"use client";

import { createThreadRoute } from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectId } from "workbench-shared/workbench/identity";
import type { WorkbenchProjectThreadSummaryEntry } from "workbench-shared/workbench/thread/thread-state";
import { useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import RouteLink from "../ui/RouteLink";
import { threadHoverTooltip } from "./thread-hover-tooltip";
import { getWorkbenchThreadStatusClassName } from "./workbench-thread-status-colors";
import WorkbenchRelativeTime from "./WorkbenchRelativeTime";
import WorkbenchThreadStatusCounts from "./WorkbenchThreadStatusCounts";

export default function WorkbenchThreadSummaryRow({ projectId, thread }: {
  /** The folder project the thread lives in. */
  projectId: ProjectId;
  thread: Pick<WorkbenchProjectThreadSummaryEntry, "activityAt" | "status" | "threadId" | "title">;
}) {
  const projectHref = useWorkbenchProjectNavigation();
  const status = WorkbenchThreadStatusCounts.itemsByKey.get(thread.status) ?? WorkbenchThreadStatusCounts.items.at(-1)!;
  const icon = <status.Icon className={`size-3.5 ${getWorkbenchThreadStatusClassName(status.tone)}`} />;
  return (
    <RouteLink
      className="flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-[0.76rem] text-text no-underline hover:bg-fg/6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
      href={projectHref(createThreadRoute(projectId, { kind: "provider", threadId: thread.threadId }))}
      {...threadHoverTooltip({ thread: { projectId, threadId: thread.threadId }, title: thread.title })}
    >
      <span aria-label={status.label} className="inline-flex shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
      <WorkbenchRelativeTime className="shrink-0 text-fg/muted" timestampMs={thread.activityAt} />
    </RouteLink>
  );
}
