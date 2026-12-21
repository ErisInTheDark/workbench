/*
 * Exports:
 * - ThreadPermissionAgents: the thread showing a request, its agent name and its subagents, naming the threads a request is for or watches.
 * - useTranscriptPermissionAgents: the nearest rendered transcript's thread as ThreadPermissionAgents; null outside one.
 * - requesterAgentName: the plain-text agent name of the thread a request is for: the showing thread's own, or its subagent's.
 * - ThreadRequesterAgent: that agent's name as prompts say it: the showing agent's name, its subagent's identity-coloured name
 *   linking to it, or "this agent" when it has none.
 * - default ThreadRequester: one thread named from the showing thread: "this thread", its own subagent's identity-coloured name linking
 *   to it, or any other thread as the markdown thread chip.
 */
"use client";

import { useContext, useMemo } from "react";
import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import { getSubagentSummary } from "../../../workbench/thread/thread-subagents";
import { TranscriptScopeContext } from "../use-transcript";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import ThreadAgentName from "./ThreadAgentName";

export interface ThreadPermissionAgents {
  threadId: string;
  /** The showing thread's agent name; null while it has none. */
  name?: string | null;
  subagents: readonly WorkbenchSubagentSummary[];
}

const UNNAMED_AGENT = "this agent";

export function useTranscriptPermissionAgents(): ThreadPermissionAgents | null {
  const scope = useContext(TranscriptScopeContext);
  return useMemo(() => scope ? { name: scope.agentName, subagents: scope.subagents, threadId: scope.threadId } : null, [scope]);
}

export function requesterAgentName(agents: ThreadPermissionAgents | null, requester: string | undefined) {
  if (!requester || requester === agents?.threadId) return agents?.name?.trim() || UNNAMED_AGENT;
  return (agents ? getSubagentSummary(agents.subagents, requester)?.name.trim() : null) || UNNAMED_AGENT;
}

export function ThreadRequesterAgent({ agents, requester }: { agents: ThreadPermissionAgents | null; requester: string | undefined }) {
  if (!requester || requester === agents?.threadId) {
    const name = agents?.name?.trim();
    return name ? <span className="font-semibold">{name}</span> : <>{UNNAMED_AGENT}</>;
  }
  return <ThreadRequester agents={agents} threadId={requester} />;
}

export default function ThreadRequester({ threadId, agents }: { threadId: string; agents: ThreadPermissionAgents | null }) {
  if (agents?.threadId === threadId) return <span className="font-medium text-text">this thread</span>;
  const subagent = agents ? getSubagentSummary(agents.subagents, threadId) : null;
  const fallback = subagent ? <ThreadAgentName subagent={subagent} thread={null} />
    : <code className="text-[0.92em] text-fg/muted">{threadId}</code>;
  return <WorkbenchThreadButton fallback={fallback} inline label={subagent ? fallback : undefined} threadId={threadId} />;
}
