/*
 * Exports:
 * - joinUserInputs: join messages into one input, adjacent text separated by a blank line, attachment mentions kept on their attachments.
 */
import { isAttachmentPart, offsetAttachmentReferences } from "./attachment-references.ts";

const STEER_SEPARATOR = "\n\n";
const encoder = new TextEncoder();

type TextPart = { type: "text"; text: string; text_elements: Array<{ byteRange: { start: number; end: number } }> };

function isTextPart<Part extends { type: string }>(part: Part): part is Part & TextPart {
  return part.type === "text";
}

/**
 * Each message's leading text joins the previous message's trailing text, so the agent reads `<first>\n\n<second>`. Each
 * message numbers its own attachments, so its mentions move past the attachments joined before it.
 */
export function joinUserInputs<Part extends { type: string }>(messages: readonly (readonly Part[])[]): Part[] {
  const merged: Part[] = [];
  let attachments = 0;
  for (const message of messages) {
    const before = attachments;
    attachments += message.filter(isAttachmentPart).length;
    message.forEach((original, index) => {
      const part = isTextPart(original) ? offsetAttachmentReferences(original, before) : original;
      const last = merged.at(-1);
      if (index !== 0 || !isTextPart(part) || !last || !isTextPart(last)) {
        merged.push(part);
        return;
      }
      const offset = encoder.encode(`${last.text}${STEER_SEPARATOR}`).length;
      merged[merged.length - 1] = {
        ...last,
        text: `${last.text}${STEER_SEPARATOR}${part.text}`,
        text_elements: [...last.text_elements, ...part.text_elements.map(element => ({
          ...element, byteRange: { start: element.byteRange.start + offset, end: element.byteRange.end + offset },
        }))],
      };
    });
  }
  return merged;
}
