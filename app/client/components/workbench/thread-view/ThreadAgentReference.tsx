/*
 * Exports:
 * - default ThreadAgentReference: one agent a transcript names, drawn by what is known of it: a child (live or recorded
 *   identity) as its identity-coloured name linking to its thread, any other thread as the inline thread chip a pasted
 *   thread id draws, and a bare name as text.
 */
"use client";

import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import type { ThreadAgentIdentitySubject } from "../../../workbench/thread/thread-subagents";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import ThreadAgentName from "./ThreadAgentName";

export default function ThreadAgentReference({ fallbackName, identity, relation = "self", thread, threadId }: {
  /** What a name-only target, or a thread still loading, reads as. */
  fallbackName: string | null;
  identity?: ThreadAgentIdentitySubject | null;
  /** `parent`: `threadId` is a child whose parent this names. */
  relation?: "self" | "parent";
  thread?: RelatedThread | null;
  threadId: string | null;
}) {
  if (identity) {
    const name = <ThreadAgentName subagent={identity} thread={thread ?? { agentNickname: identity.name, agentRole: null }} />;
    return threadId ? <WorkbenchThreadButton fallback={name} label={name} relation={relation} threadId={threadId} /> : name;
  }
  if (threadId) return <WorkbenchThreadButton fallback={fallbackName ?? threadId} inline relation={relation} threadId={threadId} />;
  return <span className="font-medium">{fallbackName ?? "agent"}</span>;
}
