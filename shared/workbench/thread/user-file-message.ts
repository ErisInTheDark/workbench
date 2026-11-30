/*
 * Exports:
 * - USER_FILE_MESSAGE_TOOL: the Workbench tool that shows the user a rendered Markdown file as the agent's message.
 * - createUserFileMessageResult: the call's answer: a delivery line for the model and the Markdown as transcript-only structured content.
 * - readUserFileMessage: the Markdown a completed call showed the user, called directly or through `mcp_call`; null for other items.
 */
import { z } from "workbench-shared/schema";
import { readWorkbenchDeferredCall } from "../mcp/mcp-server-settings.ts";
import type { ThreadItem } from "./workbench-thread-items.ts";

export const USER_FILE_MESSAGE_TOOL = "message_user_file";

const StructuredSchema = z.object({ markdown: z.string() }).passthrough();

export function createUserFileMessageResult(markdown: string) {
  return { text: `Delivered ${markdown.split("\n").length} lines to the user.`, structuredContent: { markdown } };
}

export function readUserFileMessage(item: ThreadItem): string | null {
  if (item.type !== "mcpToolCall" || (item.server !== "wb" && item.server !== "wbex")) return null;
  const tool = item.tool === USER_FILE_MESSAGE_TOOL ? item.tool : readWorkbenchDeferredCall(item.tool, item.arguments)?.tool;
  if (tool !== USER_FILE_MESSAGE_TOOL || item.status !== "completed" || item.error) return null;
  const parsed = StructuredSchema.safeParse(item.result?.structuredContent);
  return parsed.success ? parsed.data.markdown : null;
}
