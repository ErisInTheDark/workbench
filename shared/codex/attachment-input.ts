/*
 * Exports:
 * - frameCodexAttachmentInput: number images and attached files in the native Codex wire input; files become one text frame,
 *   since Codex has no file input.
 * - stripCodexAttachmentFrames: undo that framing before canonical admission, restoring image parts and file parts.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "../workbench/zod-schema-conformer.ts";
import { fileAttachmentFrame, isAttachmentPart, parseFileAttachmentFrame } from "../workbench/thread/attachment-references.ts";
import type { UserInput } from "./generated/app-server/v2/UserInput.ts";

type CodexText = Extract<UserInput, { type: "text" }>;
type FilePart = { type: "file"; name: string; path: string };

const partHeader = z.object({ type: z.string(), text: z.string().optional(), name: z.string().optional(), path: z.string().optional() });
const openFrame = /^<wb:attachment id="attach:[1-9]\d*">$/u;
const closeFrame = "</wb:attachment>";

function header(part: unknown) {
  return conformToZodSchema(partHeader, part, { type: "" }).data;
}

function isImage(part: unknown) {
  const { type } = header(part);
  return type === "image" || type === "localImage";
}

function text(value: string): CodexText {
  return { type: "text", text: value, text_elements: [] };
}

export function frameCodexAttachmentInput<Part>(input: readonly Part[]): Array<Part | CodexText> {
  let number = 0;
  return input.flatMap((part): Array<Part | CodexText> => {
    const parsed = header(part);
    if (!isAttachmentPart(parsed)) return [part];
    number += 1;
    if (parsed.type === "file") return [text(fileAttachmentFrame(number, { name: parsed.name ?? "", path: parsed.path ?? "" }))];
    return [text(`<wb:attachment id="attach:${number}">`), part, text(closeFrame)];
  });
}

export function stripCodexAttachmentFrames<Part>(input: readonly Part[]): Array<Part | FilePart> {
  const result: Array<Part | FilePart> = [];
  for (let index = 0; index < input.length; index++) {
    const opening = header(input[index]);
    const closing = header(input[index + 2]);
    const file = opening.type === "text" ? parseFileAttachmentFrame(opening.text ?? "") : null;
    if (file) {
      result.push({ type: "file", name: file.name, path: file.path });
    } else if (opening.type === "text" && openFrame.test(opening.text ?? "") && isImage(input[index + 1])
      && closing.type === "text" && closing.text === closeFrame) {
      result.push(input[index + 1]);
      index += 2;
    } else result.push(input[index]);
  }
  return result;
}
