/*
 * Exports:
 * - QuestionnaireAnswerMessage: what the message delivering one questionnaire answer carries for it: its attachments.
 * - collectAnswerMessages: each questionnaire answer's delivering message by request key, where it carries attachments.
 */
import { isAttachmentPart } from "workbench-shared/workbench/thread/attachment-references";
import { readQuestionnaireAttachmentsClientId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/transcript/workbench-transcript-projection";

export interface QuestionnaireAnswerMessage {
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
    if (attachments.length) found.set(requestKey, { attachments });
  }
  return found;
}
