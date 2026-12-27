/*
 * Exports:
 * - QuestionnaireAnswerMessage: the message delivering one questionnaire answer, with the attachments it carries for it.
 * - collectAnswerMessages: each questionnaire answer's delivering message by request key.
 */
import { isAttachmentPart } from "workbench-shared/workbench/thread/attachment-references";
import {
  isWorkbenchMcpQuestionnaireRequestKey, readQuestionnaireAttachmentsClientId,
} from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import type { ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/transcript/workbench-transcript-projection";

export interface QuestionnaireAnswerMessage {
  /** Its delivery state is the answer's: a background answer's steer may wait or fail after the answer was recorded. */
  item: Extract<ThreadItem, { type: "userMessage" }>;
  /** In the order the answer's `#N` mentions number them. */
  attachments: readonly UserInput[];
}

/**
 * A live answer's attachments arrive as their own steer; a continuation's, or a background answer's, open the message whose client
 * id is the request key. Either way they come first in that message.
 */
export function collectAnswerMessages(
  items: readonly WorkbenchProjectedTranscriptItem[],
): ReadonlyMap<string, QuestionnaireAnswerMessage> {
  const found = new Map<string, QuestionnaireAnswerMessage>();
  for (const item of items) {
    if (item.type !== "userMessage" || !item.clientId) continue;
    const requestKey = readQuestionnaireAttachmentsClientId(item.clientId) ?? item.clientId;
    const attachments = item.content.filter(isAttachmentPart);
    // Only Workbench questionnaires' answers name their request key; other messages count only for the attachments they carry.
    if (attachments.length || isWorkbenchMcpQuestionnaireRequestKey(requestKey)) found.set(requestKey, { item, attachments });
  }
  return found;
}
