/*
 * SYNTHETIC_QUESTIONNAIRE_HISTORY_ITEM_ID_PREFIX: old display prefix retained only for compatibility aliases. Keywords: legacy, questionnaire, alias.
 * WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX/isWorkbenchMcpQuestionnaireRequestKey: identify Workbench-owned native questionnaire waits. Keywords: questionnaire, MCP, native, identity.
 * questionnaireAttachmentsClientId/readQuestionnaireAttachmentsClientId: client message id of the steer delivering an answer's
 *   attachments, which links them to its questionnaire, and its inverse.
 * resolveQuestionnaireHistoryItemId: resolve the permanent item identity for one settled questionnaire. Keywords: questionnaire, identity, item.
 */
import type { WorkbenchQuestionnaireHistoryEntry } from "../../types.ts";

export const SYNTHETIC_QUESTIONNAIRE_HISTORY_ITEM_ID_PREFIX = "workbench:questionnaire-history:";
export const WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX = "workbench-mcp:";

export function isWorkbenchMcpQuestionnaireRequestKey(requestKey: string) {
  return requestKey.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX);
}

const ATTACHMENTS_CLIENT_ID_SUFFIX = ":attachments";

/** The answer's hold already carries the request key, so the steer delivering its attachments takes its own. */
export function questionnaireAttachmentsClientId(requestKey: string) {
  return `${requestKey}${ATTACHMENTS_CLIENT_ID_SUFFIX}`;
}

/** The request key whose answer a steer delivered the attachments of, or null for any other message. */
export function readQuestionnaireAttachmentsClientId(clientId: string) {
  return clientId.endsWith(ATTACHMENTS_CLIENT_ID_SUFFIX) ? clientId.slice(0, -ATTACHMENTS_CLIENT_ID_SUFFIX.length) : null;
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

