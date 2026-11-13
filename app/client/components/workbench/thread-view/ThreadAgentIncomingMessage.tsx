/*
 * Exports:
 * - default ThreadAgentIncomingMessage: render a cross-agent message or MCP server events attributed by a sender thread button (or plain
 *   name when no thread sent it), with shared steer delivery decoration, undelivered controls and right alignment.
 */
"use client";

import type { ReactNode } from "react";

import type { WorkbenchSubagentSummary } from "workbench-shared/types";

import WorkbenchThreadButton from "../WorkbenchThreadButton";
import ThreadAgentName from "./ThreadAgentName";
import ThreadBubbleCopyButton from "./ThreadBubbleCopyButton";
import ThreadSteerDecoration, { type ThreadSteerState } from "./ThreadSteerDecoration";

export default function ThreadAgentIncomingMessage ({
  action = "sent a message",
  children,
  name,
  senderThreadId,
  steerActions,
  subagent,
  steerState,
  timestamp,
}: {
  /** What the sender did, after its name. */
  action?: string;
  children: ReactNode;
  name: string;
  senderThreadId?: string | null;
  /** Resend/dismiss controls shown on hover while the message is undelivered. */
  steerActions?: ReactNode;
  subagent?: WorkbenchSubagentSummary | null;
  steerState: ThreadSteerState;
  timestamp?: ReactNode;
}) {
  return (
    <section
      className="flex flex-col items-end py-3"
      data-thread-user-message-state={steerState ? `${steerState}-agent-message` : "agent-message"}
    >
      <div className="group/thread-bubble relative w-fit min-w-0 max-w-[min(100%,42rem)] [overflow-wrap:anywhere]">
        <ThreadSteerDecoration className="space-y-2 text-left" state={steerState}>
          <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-[0.78em] font-medium leading-[1.5] text-fg/muted">
            {/* Subagents keep their identity-coloured name as the link; other threads get the compact thread row. */}
            {senderThreadId ? (
              <WorkbenchThreadButton
                fallback={<ThreadAgentName subagent={subagent} thread={{ agentNickname: name, agentRole: null }} />}
                label={subagent ? <ThreadAgentName subagent={subagent} thread={{ agentNickname: name, agentRole: null }} /> : undefined}
                threadId={senderThreadId}
              />
            ) : <ThreadAgentName subagent={subagent} thread={{ agentNickname: name, agentRole: null }} />}
            <span>{action}</span>
          </p>
          {children}
        </ThreadSteerDecoration>
        {steerActions ? <ThreadBubbleCopyButton actions={steerActions} markdown="" side="right" /> : null}
      </div>
      {timestamp}
    </section>
  );
}
