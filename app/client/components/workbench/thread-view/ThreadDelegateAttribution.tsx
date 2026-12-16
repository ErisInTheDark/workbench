/*
 * Exports:
 * - default ThreadDelegateAttribution: one quiet byline naming the personal agent that acted for the user on a transcript record
 *   ("via <agent>", linking its thread, optionally led by what it did), sharing a line with the record's timestamp.
 */
"use client";

import type { ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import { BotIcon } from "../workbench-icons";
import ThreadAgentReference from "./ThreadAgentReference";
import ThreadMessageTimestamp from "./ThreadMessageTimestamp";

export default function ThreadDelegateAttribution({ action, align = "right", delegate, timestampSeconds = null }: {
  /** What the agent did, leading the words, such as "Committed". */
  action?: string;
  align?: "left" | "right";
  delegate: ThreadDelegate;
  /** The record's own time, which the byline shares a line with. */
  timestampSeconds?: number | null;
}) {
  const agent = <ThreadAgentReference fallbackName={delegate.title || "agent"} threadId={delegate.threadId} />;
  const hasTime = timestampSeconds !== null && Number.isFinite(timestampSeconds);
  return (
    <div className={`flex items-baseline gap-1.5 ${align === "right" ? "justify-end" : "justify-start"}`}>
      <span className="inline-flex items-baseline gap-1 text-[0.67em] leading-[1.5] text-fg/muted">
        <BotIcon className="shrink-0 self-center" size={12} />{action ? <>{action} via {agent}</> : <>via {agent}</>}{hasTime ? <span aria-hidden>·</span> : null}
      </span>
      {hasTime ? <ThreadMessageTimestamp align={align} timestampSeconds={timestampSeconds} /> : null}
    </div>
  );
}
