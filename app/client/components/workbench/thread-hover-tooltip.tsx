/*
 * Exports:
 * - threadHoverTooltip: `tooltip()` props giving any thread link the sidebar's thread card, optionally led by an agent
 *   name, leasing the thread's summary only while it shows. Null threads (ones Workbench cannot open) get none.
 */
"use client";

import type { ReactNode } from "react";
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { tooltip } from "../ui/tooltip-attributes";
import type { TooltipPlacement } from "../ui/tooltip-geometry";
import { describeThreadEntry } from "./thread-entry-presentation";
import { useThread } from "./use-thread";
import ThreadTooltipContent from "./WorkbenchThreadTooltipContent";

interface ThreadIdentity { projectId: ProjectId; threadId: WorkbenchThreadId }

/** Mounted only while the tooltip is open, so hovering is what leases the thread's summary. */
function LoadedThreadTooltip({ agentName, projectId, threadId, title }: ThreadIdentity & { agentName?: ReactNode; title: string }) {
  const thread = useThread.summary(threadId);
  if (!thread) return <p className="m-0 text-[0.8rem] text-fg/muted">{`Loading ${title}…`}</p>;
  const entry = thread.summary.row;
  const shown = describeThreadEntry(entry, { facts: thread.summary.facts });
  return (
    <ThreadTooltipContent
      activityAt={shown.activityAt}
      agentName={agentName}
      ownName={entry.entryKind === "thread" ? entry.name : undefined}
      claimCount={shown.claimCount}
      claimsTarget={entry.entryKind === "subagent"
        ? { kind: "subagent", parentThreadId: entry.parentThreadId, threadId }
        : { kind: "provider", threadId }}
      Icon={shown.Icon}
      identity={{ threadId }}
      projectId={projectId}
      snoozed={shown.group === "snoozed"}
      stashed={shown.stashed}
      status={shown.tooltipStatus}
      statusClassName={shown.statusClassName}
      title={entry.title}
    />
  );
}

export function threadHoverTooltip({ agentName, placement = "right", thread, title }: {
  /** Shown before the thread title, e.g. a coloured subagent name. */
  agentName?: ReactNode;
  placement?: TooltipPlacement;
  thread: ThreadIdentity | null;
  title: string;
}) {
  return tooltip(thread ? <LoadedThreadTooltip {...thread} agentName={agentName} title={title} /> : null, { interactive: true, placement });
}
