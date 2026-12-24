/*
 * Exports:
 * - AttachmentReference: parsed numbered or removed attachment mention.
 * - AttachmentTextEdit: bounded replacement in the original text.
 * - attachmentReferences: find explicit attachment mentions.
 * - renumberAttachmentReferences: preserve attachment identity when its ordinal changes.
 * - offsetAttachmentReferences: renumber a text part's mentions past attachments that now come before its message.
 * - applyAttachmentTextEdits: apply ordered, non-overlapping replacements.
 * - attachmentReferenceDragType: identify an attachment-reference drag payload.
 * - isAttachmentPart: whether a message part takes an `#[attach:N]` number (images and attached files, in message order).
 * - fileAttachmentFrame/parseFileAttachmentFrame: the one agent-facing text form of an attached file, and its inverse.
 */
export const attachmentReferenceDragType = "application/x-workbench-attachment-reference";

export function isAttachmentPart<Part extends { type: string }>(part: Part): part is Part & { type: "image" | "localImage" | "file" } {
  return part.type === "image" || part.type === "localImage" || part.type === "file";
}

const escapeAttribute = (value: string) => value
  .replaceAll("&", "&amp;").replaceAll("\"", "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unescapeAttribute = (value: string) => value
  .replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&quot;", "\"").replaceAll("&amp;", "&");
const FILE_FRAME = /^<wb:attachment id="attach:([1-9]\d*)" file="([^"]*)" path="([^"]*)" \/>$/u;

export function fileAttachmentFrame(number: number, file: { name: string; path: string }) {
  return `<wb:attachment id="attach:${number}" file="${escapeAttribute(file.name)}" path="${escapeAttribute(file.path)}" />`;
}

export function parseFileAttachmentFrame(text: string): { number: number; name: string; path: string } | null {
  const match = FILE_FRAME.exec(text);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? { number, name: unescapeAttribute(match[2]!), path: unescapeAttribute(match[3]!) } : null;
}

export interface AttachmentReference {
  start: number;
  end: number;
  number: number | null;
  text: string;
}

export interface AttachmentTextEdit {
  start: number;
  end: number;
  text: string;
}

export function attachmentReferences(text: string): AttachmentReference[] {
  return [...text.matchAll(/#\[attach:([1-9]\d*|removed)\]/gu)].flatMap(match => {
    const number = match[1] === "removed" ? null : Number(match[1]);
    return number !== null && !Number.isSafeInteger(number) ? [] : [{
      start: match.index, end: match.index + match[0].length, number, text: match[0],
    }];
  });
}

export function renumberAttachmentReferences(
  text: string,
  previous: readonly { id: string }[],
  next: readonly { id: string }[],
): AttachmentTextEdit[] {
  const positions = new Map(next.map((attachment, index) => [attachment.id, index + 1]));
  return attachmentReferences(text).flatMap(reference => {
    if (reference.number === null) return [];
    const attachment = previous[reference.number - 1];
    if (!attachment) return [];
    const number = positions.get(attachment.id);
    const replacement = `#[attach:${number ?? "removed"}]`;
    return replacement === reference.text ? [] : [{ start: reference.start, end: reference.end, text: replacement }];
  });
}

type AttachmentTextPart = { text: string; text_elements: Array<{ byteRange: { start: number; end: number } }> };

/** A text part whose `#[attach:N]` mentions read `#[attach:N+by]`; byte ranges after a widened mention move with it. */
export function offsetAttachmentReferences<Part extends AttachmentTextPart>(part: Part, by: number): Part {
  const edits = by ? attachmentReferences(part.text).flatMap(reference => reference.number === null ? [] : [{
    start: reference.start, end: reference.end, text: `#[attach:${reference.number + by}]`,
  }]) : [];
  if (!edits.length) return part;
  const encoder = new TextEncoder();
  const shifts = edits.map(edit => ({
    at: encoder.encode(part.text.slice(0, edit.end)).length, delta: edit.text.length - (edit.end - edit.start),
  }));
  const move = (offset: number) => shifts.reduce((moved, shift) => shift.at <= offset ? moved + shift.delta : moved, offset);
  return {
    ...part,
    text: applyAttachmentTextEdits(part.text, edits),
    text_elements: part.text_elements.map(element => ({
      ...element, byteRange: { start: move(element.byteRange.start), end: move(element.byteRange.end) },
    })),
  };
}

export function applyAttachmentTextEdits(text: string, edits: readonly AttachmentTextEdit[]) {
  let cursor = 0;
  let result = "";
  for (const edit of edits) {
    if (edit.start < cursor || edit.end < edit.start || edit.end > text.length) {
      throw new Error("Text edits must be ordered, non-overlapping and inside the source.");
    }
    result += text.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return result + text.slice(cursor);
}
