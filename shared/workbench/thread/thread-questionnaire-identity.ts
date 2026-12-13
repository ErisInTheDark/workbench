/*
 * SYNTHETIC_QUESTIONNAIRE_HISTORY_ITEM_ID_PREFIX: old display prefix retained only for compatibility aliases. Keywords: legacy, questionnaire, alias.
 * WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX/isWorkbenchMcpQuestionnaireRequestKey: identify Workbench-owned native questionnaire waits. Keywords: questionnaire, MCP, native, identity.
 * resolveQuestionnaireHistoryItemId: resolve the permanent item identity for one settled questionnaire. Keywords: questionnaire, identity, item.
 */
import type { WorkbenchQuestionnaireHistoryEntry } from "../../types.ts";

export const SYNTHETIC_QUESTIONNAIRE_HISTORY_ITEM_ID_PREFIX = "workbench:questionnaire-history:";
export const WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX = "workbench-mcp:";

export function isWorkbenchMcpQuestionnaireRequestKey(requestKey: string) {
  return requestKey.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX);
}

type QuestionnaireHistoryIdentity = Pick<
  WorkbenchQuestionnaireHistoryEntry,
  "requestKey" | "threadId" | "turnId"
> & {
  readonly itemId?: string | null;
};

export function resolveQuestionnaireHistoryItemId(
  entry: QuestionnaireHistoryIdentity,
) {
  return entry.itemId
    ?? `workbench-questionnaire:${entry.threadId}:${entry.turnId}:${entry.requestKey}`;
}

