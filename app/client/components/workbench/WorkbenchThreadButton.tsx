/*
 * Exports:
 * - default WorkbenchThreadButton: inline compact thread row (status, title, time, tooltip), a status-and-title chip for running text, or a
 *   custom label link with the thread tooltip, linking to a thread in any project with a text fallback. A named agent's thread shows as
 *   the chip led by its name wherever the agent names setting lets names lead titles.
 */
"use client";

import { useContext, type ReactNode } from "react";

import { createThreadRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import RouteLink from "../ui/RouteLink";
import { describeThreadEntry } from "./thread-entry-presentation";
import { useThread } from "./use-thread";
import WorkbenchClientContext from "./workbench-client-context";
import { threadHoverTooltip } from "./thread-hover-tooltip";
import WorkbenchThreadListItem from "./WorkbenchThreadListItem";
import { ThreadAgentNamedTitle, useLeadingAgentName } from "./thread-view/ThreadAgentName";

interface WorkbenchThreadButtonProps {
  /** Shown while the thread's row is loading or unknown. */
  fallback: ReactNode;
  /** A status-and-title chip that sits inside running text, such as a paragraph, instead of the list-row layout. */
  inline?: boolean;
  /** Render this label as a link with the thread tooltip instead of the compact row, e.g. a coloured subagent name. */
  label?: ReactNode;
  /** `parent` shows the thread that owns the subagent `threadId`. */
  relation?: "self" | "parent";
  threadId: string;
}

/** Transcripts also render outside a mounted client (tests, render lab), where only the fallback can show. */
export default function WorkbenchThreadButton(props: WorkbenchThreadButtonProps) {
  return useContext(WorkbenchClientContext) ? <LoadedWorkbenchThreadButton {...props} /> : <>{props.fallback}</>;
}

/** Leases its thread's summary by id, so references work for threads in any project, listed or not. */
function LoadedWorkbenchThreadButton({ fallback, inline = false, label, relation = "self", threadId }: WorkbenchThreadButtonProps) {
  const projectHref = useWorkbenchProjectNavigation();
  const child = useThread.summary(relation === "parent" ? threadId : null);
  const targetId = relation === "parent"
    ? child?.summary.row.entryKind === "subagent" ? child.summary.row.parentThreadId : null
    : threadId;
  const thread = useThread.summary(targetId);
  const row = thread?.summary.row;
  const name = useLeadingAgentName(row?.entryKind === "thread" ? row.name : undefined);
  if (!thread) return <>{fallback}</>;
  const entry = thread.summary.row;
  const projectId = thread.location.projectId;
  const route = createThreadRoute(projectId, entry.entryKind === "subagent"
    ? { kind: "subagent", parentThreadId: entry.parentThreadId, threadId: entry.threadId }
    : { kind: "provider", threadId: entry.threadId });
  const hover = threadHoverTooltip({ thread: { projectId, threadId: entry.threadId }, title: entry.title });
  if (label) {
    return (
      <RouteLink
        className="rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
        data-thread-button="label"
        href={projectHref(route)}
        {...hover}
      >
        {label}
      </RouteLink>
    );
  }
  if (inline || name) {
    const shown = describeThreadEntry(entry, {});
    return (
      <RouteLink
        className="
          inline-flex max-w-64 items-baseline gap-1 rounded-[0.4rem] bg-fg/5 px-1.5 align-baseline text-[0.92em] text-text
          no-underline transition hover:bg-fg/9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
        "
        data-thread-button="inline"
        href={projectHref(route)}
        {...hover}
      >
        <shown.Icon className={`shrink-0 self-center ${shown.statusClassName ?? ""}`} size={14} />
        <span className="min-w-0 truncate">{name ? <ThreadAgentNamedTitle name={name} title={entry.title} /> : entry.title || "Thread"}</span>
      </RouteLink>
    );
  }
  return (
    <ul className="m-0 inline-grid max-w-full list-none p-0 align-middle" data-thread-button="true">
      {/* An empty trailing slot replaces the activity time, which is noise in inline references. */}
      <WorkbenchThreadListItem compact entry={entry} href={projectHref(route)} projectId={projectId} trailing={false} />
    </ul>
  );
}
