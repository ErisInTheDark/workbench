/*
 * Exports:
 * - default ThreadIncomingAgentMessageItem: shared attributed bubble for one sender's consecutive messages (simple versions first) and delivery decoration.
 */
"use client";

import type { ComponentProps, ReactNode } from "react";
import type { WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import type { ThreadAgentIdentitySubject } from "../../../workbench/thread/thread-subagents";
import ThreadAgentIncomingMessage from "./ThreadAgentIncomingMessage";
import ThreadAgentMessageBody from "./ThreadAgentMessageBody";
import MarkdownRender from "../../ui/MarkdownRender";
import type { ThreadSteerState } from "./ThreadSteerDecoration";

export default function ThreadIncomingAgentMessageItem({
  messages,
  steerActions,
  steerState = null,
  subagent,
  timestamp,
  ...markdownProps
}: Omit<ComponentProps<typeof MarkdownRender>, "markdown"> & {
  /** One sender's messages, oldest first; the bubble is attributed to the first. */
  messages: readonly [WorkbenchAgentMessage, ...WorkbenchAgentMessage[]];
  /** Resend/dismiss controls for undelivered messages. */
  steerActions?: ReactNode;
  steerState?: ThreadSteerState;
  subagent?: ThreadAgentIdentitySubject | null;
  timestamp?: ReactNode;
}) {
  const [first] = messages;
  return (
    <ThreadAgentIncomingMessage
      action={first.senderServer ? "reported events" : "sent a message"}
      name={first.senderName}
      // An MCP server's events name no thread to open.
      senderThreadId={first.senderServer ? null : first.senderThreadId}
      steerActions={steerActions}
      steerState={steerState}
      subagent={subagent}
      timestamp={timestamp}
    >
      <ThreadAgentMessageBody
        {...markdownProps}
        parts={messages.map((message) => ({ markdown: message.message, userVisibleSimpleVersion: message.userVisibleSimpleVersion }))}
      />
    </ThreadAgentIncomingMessage>
  );
}
