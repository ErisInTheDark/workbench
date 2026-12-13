/*
 * Exports:
 * - WORKBENCH_QUESTIONNAIRE_TOOL_NAME: stable dynamic-tool name used for rendered questionnaire history entries.
 * - isSyntheticQuestionnaireHistoryItem: detect workbench-injected questionnaire history items in a turn.
 */

import type { ThreadItem } from "./workbench-thread-items.ts";

export const WORKBENCH_QUESTIONNAIRE_TOOL_NAME = "workbench_request_user_input";

type DynamicToolCallItem = Extract<ThreadItem, { type: "dynamicToolCall" }>;

export function isSyntheticQuestionnaireHistoryItem(item: ThreadItem): item is DynamicToolCallItem {
  return item.type === "dynamicToolCall" && item.tool === WORKBENCH_QUESTIONNAIRE_TOOL_NAME
    && item.namespace === null && item.status === "completed" && item.success === true;
}
