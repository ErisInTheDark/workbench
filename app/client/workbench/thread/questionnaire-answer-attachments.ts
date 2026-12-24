/*
 * Exports:
 * - collectAnswerAttachments: each questionnaire answer's attachments by request key, from the messages that delivered them.
 */
import { isAttachmentPart } from "workbench-shared/workbench/thread/attachment-references";
import { readQuestionnaireAttachmentsClientId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/transcript/workbench-transcript-projection";

/**
 * A live answer's attachments arrive as their own steer; a continuation's open the message whose client id is the request
 * key. Either way they come first in that message, in the order the answer's `#N` mentions number them.
 */
export function collectAnswerAttachments(
  items: readonly WorkbenchProjectedTranscriptItem[],
): ReadonlyMap<string, readonly UserInput[]> {
  const found = new Map<string, readonly UserInput[]>();
  for (const item of items) {
    if (item.type !== "userMessage" || !item.clientId) continue;
    const attachments = item.content.filter(isAttachmentPart);
    if (attachments.length) found.set(readQuestionnaireAttachmentsClientId(item.clientId) ?? item.clientId, attachments);
  }
  return found;
}
