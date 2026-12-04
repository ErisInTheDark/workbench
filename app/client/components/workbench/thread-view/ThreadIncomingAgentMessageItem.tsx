/*
 * Exports:
 * - default ThreadIncomingAgentMessageItem: shared attributed bubble for one sender's consecutive messages (simple versions first) and
 *   delivery decoration; an MCP server's event messages draw as event bubbles, or as their text when it is not a delivery this app reads.
 */
"use client";

import { useMemo, type ComponentProps, type ReactNode } from "react";
import type { WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import { WorkbenchEventDelivery } from "workbench-shared/workbench/thread/thread-event-delivery";
import type { ThreadAgentIdentitySubject } from "../../../workbench/thread/thread-subagents";
import ThreadAgentIncomingMessage from "./ThreadAgentIncomingMessage";
import ThreadAgentMessageBody from "./ThreadAgentMessageBody";
import ThreadEventDelivery from "./ThreadEventDelivery";
import MarkdownRender from "../../ui/MarkdownRender";
import ThreadSteerDecoration, { type ThreadSteerState } from "./ThreadSteerDecoration";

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
  // Read once per message text: each delivery's batches then identify themselves to matcher caches.
  const texts = messages.map(message => message.senderServer ? message.message : null);
  const deliveries = useMemo(() => texts.map(text => text === null ? null : WorkbenchEventDelivery.read(text)), [texts.join("\0")]); // eslint-disable-line react-hooks/exhaustive-deps
  const drawn = deliveries.some(Boolean);
  const part = (message: WorkbenchAgentMessage) => ({ markdown: message.message, userVisibleSimpleVersion: message.userVisibleSimpleVersion });
  return (
    <ThreadAgentIncomingMessage
      action={first.senderServer ? "reported events" : "sent a message"}
      bare={drawn}
      name={first.senderName}
      // An MCP server's events name no thread to open.
      senderThreadId={first.senderServer ? null : first.senderThreadId}
      steerActions={steerActions}
      steerState={steerState}
      subagent={subagent}
      timestamp={timestamp}
    >
      {drawn ? (
        <div className="flex min-w-0 flex-col items-end gap-2">
          {messages.map((message, index) => {
            const delivery = deliveries[index];
            return delivery
              ? <ThreadEventDelivery delivery={delivery} key={index} steerState={steerState} />
              : <ThreadSteerDecoration className="text-left" key={index} state={steerState}>
                <ThreadAgentMessageBody {...markdownProps} parts={[part(message)]} />
              </ThreadSteerDecoration>;
          })}
        </div>
      ) : <ThreadAgentMessageBody {...markdownProps} parts={messages.map(part)} />}
    </ThreadAgentIncomingMessage>
  );
}
