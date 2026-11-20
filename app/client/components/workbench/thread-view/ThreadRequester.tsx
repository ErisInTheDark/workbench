/*
 * Exports:
 * - ThreadPermissionAgents: the thread showing a request and its subagents, naming the threads a request is for or watches.
 * - default ThreadRequester: one thread named from the showing thread: "this thread", its own subagent's identity-coloured name linking
 *   to it, or any other thread as the markdown thread chip.
 */
"use client";

import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import { getSubagentSummary } from "../../../workbench/thread/thread-subagents";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import ThreadAgentName from "./ThreadAgentName";

export interface ThreadPermissionAgents {
  threadId: string;
  subagents: readonly WorkbenchSubagentSummary[];
}

export default function ThreadRequester({ threadId, agents }: { threadId: string; agents: ThreadPermissionAgents | null }) {
  if (agents?.threadId === threadId) return <span className="font-medium text-text">this thread</span>;
  const subagent = agents ? getSubagentSummary(agents.subagents, threadId) : null;
  const fallback = subagent ? <ThreadAgentName subagent={subagent} thread={null} />
    : <code className="text-[0.92em] text-fg/muted">{threadId}</code>;
  return <WorkbenchThreadButton fallback={fallback} inline label={subagent ? fallback : undefined} threadId={threadId} />;
}
