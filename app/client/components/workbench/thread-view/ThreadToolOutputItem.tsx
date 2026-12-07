/*
 * Exports:
 * - default ThreadToolOutputItem: render supported output bodies with their existing semantic surfaces. Transcript-hidden
 *   screenshots never reach it; the block pipeline drops them.
 */
"use client";

import type { ComponentProps, ReactNode } from "react";
import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import { readWorkbenchAgentMessageItem } from "workbench-shared/workbench/thread/thread-agent-message";
import type { WorkbenchToolOutput } from "workbench-shared/workbench/thread/thread-tool-output";
import { getSubagentSummary } from "../../../workbench/thread/thread-subagents";
import ThreadAgentScreenshotItem from "./ThreadAgentScreenshotItem";
import { FileTextIcon } from "../workbench-icons";
import ThreadStepRow from "./ThreadStepRow";
import ThreadIncomingAgentMessageItem from "./ThreadIncomingAgentMessageItem";
import MarkdownRender from "../../ui/MarkdownRender";
import ThreadTranscriptImage from "./ThreadTranscriptImage";

export default function ThreadToolOutputItem({
  item,
  subagents,
  timestamp,
  ...markdownProps
}: Omit<ComponentProps<typeof MarkdownRender>, "markdown"> & {
  item: WorkbenchToolOutput;
  subagents: readonly WorkbenchSubagentSummary[];
  timestamp?: ReactNode;
}) {
  if (item.namespace === "workbench" && item.name === "patch_recovery") return null;
  const message = readWorkbenchAgentMessageItem(item);
  if (message) {
    return <ThreadIncomingAgentMessageItem {...markdownProps} messages={[message]} subagent={getSubagentSummary(subagents, message.senderThreadId)} timestamp={timestamp} />;
  }
  if (item.namespace === "workbench" && item.name === "screenshot" && Array.isArray(item.output)) {
    const images = item.output.flatMap((part) => part.type === "input_image" ? [part.image_url] : []);
    if (images.length) return <ThreadAgentScreenshotItem images={images} timestamp={timestamp} />;
  }
  const parts = typeof item.output === "string" ? [{ type: "input_text" as const, text: item.output }] : item.output;
  return (
    <ThreadStepRow
      icon={<FileTextIcon size={16} />}
      label="Context:"
      renderContent={() => parts.map((part, index) => part.type === "input_text"
        ? <MarkdownRender {...markdownProps} key={index} markdown={part.text} />
        : <ThreadTranscriptImage key={index} alt="Tool output image" src={part.image_url} />)}
      subject={[item.namespace, item.name].filter(Boolean).join(".")}
    />
  );
}
