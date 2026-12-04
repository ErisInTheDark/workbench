/*
 * Exports:
 * - default ThreadAgentIncomingMessage: render a cross-agent message or MCP server events attributed by a sender thread button (or plain
 *   name when no thread sent it), with shared steer delivery decoration, undelivered controls and right alignment; a
 *   delivered one among an activity card's steps is a step box naming its sender as ThreadAgentReference does.
 */
"use client";

import type { ReactNode } from "react";

import type { ThreadAgentIdentitySubject } from "../../../workbench/thread/thread-subagents";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import { BotIcon } from "../workbench-icons";
import { ThreadMessageStepHeader, useThreadMessageStep } from "./ThreadSubagentUserMessage";
import ThreadAgentName from "./ThreadAgentName";
import ThreadAgentReference from "./ThreadAgentReference";
import ThreadBubbleCopyButton from "./ThreadBubbleCopyButton";
import ThreadSteerDecoration, { type ThreadSteerState } from "./ThreadSteerDecoration";

export default function ThreadAgentIncomingMessage ({
  action = "sent a message",
  bare = false,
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
  /** The content draws bubbles of its own that name their sender, so no sender line or bubble is drawn around it. */
  bare?: boolean;
  children: ReactNode;
  name: string;
  senderThreadId?: string | null;
  /** Resend/dismiss controls shown on hover while the message is undelivered. */
  steerActions?: ReactNode;
  /** The sending child's identity, live or recorded, for its name and colour. */
  subagent?: ThreadAgentIdentitySubject | null;
  steerState: ThreadSteerState;
  timestamp?: ReactNode;
}) {
  const step = useThreadMessageStep();
  // A delivered message among a card's steps takes step geometry; the header reads like the outgoing ones.
  if (step && !steerState) {
    return (
      <div className={bare ? "ml-auto w-fit max-w-[85%] space-y-1 text-left" : step.incomingClassName}>
        {bare ? null : <ThreadMessageStepHeader
          Icon={BotIcon}
          incoming
          name={<ThreadAgentReference fallbackName={name} identity={subagent} threadId={senderThreadId ?? null} />}
          verb={action}
        />}
        {children}
      </div>
    );
  }
  const sender = senderThreadId ? (
    <WorkbenchThreadButton
      fallback={<ThreadAgentName subagent={subagent} thread={{ agentNickname: name, agentRole: null }} />}
      label={subagent ? <ThreadAgentName subagent={subagent} thread={{ agentNickname: name, agentRole: null }} /> : undefined}
      threadId={senderThreadId}
    />
  ) : <ThreadAgentName subagent={subagent} thread={{ agentNickname: name, agentRole: null }} />;
  return (
    <section
      className="flex flex-col items-end py-3"
      data-thread-user-message-state={steerState ? `${steerState}-agent-message` : "agent-message"}
    >
      <div className="group/thread-bubble relative w-fit min-w-0 max-w-[min(100%,42rem)] [overflow-wrap:anywhere]">
        {bare ? children : <ThreadSteerDecoration className="space-y-2 text-left" state={steerState}>
          <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-[0.78em] font-medium leading-[1.5] text-fg/muted">
            {/* Subagents keep their identity-coloured name as the link; other threads get the compact thread row. */}
            {sender}
            <span>{action}</span>
          </p>
          {children}
        </ThreadSteerDecoration>}
        {steerActions ? <ThreadBubbleCopyButton actions={steerActions} markdown="" side="right" /> : null}
      </div>
      {timestamp}
    </section>
  );
}
