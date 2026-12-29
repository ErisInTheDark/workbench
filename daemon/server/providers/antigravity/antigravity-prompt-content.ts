/*
 * Exports:
 * - ANTIGRAVITY_COMPACTION_INPUT/isAntigravityCompactionInput: the hidden Workbench input that runs agy's `/compact`, and its test.
 * - antigravityPromptContent: Workbench input as ACP prompt blocks: text joined with newlines, images as base64 image blocks,
 *   attached files framed as text, explicitly referenced attachment numbers mapped to their images, and the compaction input as `/compact`.
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import { attachmentReferences, fileAttachmentFrame } from "workbench-shared/workbench/thread/attachment-references";
import { createCompactionRequestInput } from "workbench-shared/workbench/thread/thread-compaction-handoff";
import type { AcpPromptBlock } from "./acp-protocol";

/** The image types t3code sends agy (AntigravityAcpSupport.ts `IMAGE_MIME_TYPES`). */
const MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);
const EXTENSION_MIME_TYPES: Record<string, string> = {
  ".bmp": "image/bmp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
};

function unsupported(kind: string) {
  return new Error(`Antigravity cannot read ${kind} images; supported images are PNG, JPEG, WebP and BMP.`);
}

function dataImage(url: string): AcpPromptBlock {
  const data = /^data:([^;,]+);base64,(.*)$/u.exec(url);
  if (!data) throw new Error("Antigravity image input must be a base64 data URL.");
  const mimeType = data[1].toLowerCase();
  if (!MIME_TYPES.has(mimeType)) throw unsupported(mimeType);
  return { type: "image", data: data[2], mimeType };
}

async function localImage(path: string): Promise<AcpPromptBlock> {
  const extension = extname(path).toLowerCase();
  const mimeType = EXTENSION_MIME_TYPES[extension];
  if (!mimeType) throw unsupported(extension || "extensionless");
  return { type: "image", data: (await readFile(path)).toString("base64"), mimeType };
}

/** agy's own compaction command, wrapped as Workbench's hidden compaction request so no transcript shows it as a user message. */
export const ANTIGRAVITY_COMPACTION_INPUT = createCompactionRequestInput("/compact");
const [compactionRequest] = ANTIGRAVITY_COMPACTION_INPUT;
const COMPACTION_REQUEST_TEXT = compactionRequest?.type === "text" ? compactionRequest.text : null;

export function isAntigravityCompactionInput(parts: readonly WorkbenchUserInput[]) {
  const [only] = parts;
  return parts.length === 1 && only?.type === "text" && only.text === COMPACTION_REQUEST_TEXT;
}

export async function antigravityPromptContent(parts: readonly WorkbenchUserInput[]): Promise<AcpPromptBlock[]> {
  if (isAntigravityCompactionInput(parts)) return [{ type: "text", text: "/compact" }];
  const blocks: AcpPromptBlock[] = [];
  const text = (value: string) => {
    const last = blocks.at(-1);
    if (last?.type === "text") blocks[blocks.length - 1] = { type: "text", text: `${last.text}\n${value}` };
    else blocks.push({ type: "text", text: value });
  };
  // Images and files share `#[attach:N]` numbers in message order; a file's own frame already names its number.
  const imageNumbers: number[] = [];
  let attachmentNumber = 0;
  for (const part of parts) {
    if (part.type === "text") text(part.text);
    else if (part.type === "skill") text(`/${part.name}`);
    else if (part.type === "mention") text(`@${part.path}`);
    else if (part.type === "file") text(fileAttachmentFrame(++attachmentNumber, part));
    else if (part.type === "image" || part.type === "localImage") {
      blocks.push(part.type === "image" ? dataImage(part.url) : await localImage(part.path));
      imageNumbers.push(++attachmentNumber);
    } else throw new Error(`Antigravity does not support ${part.type} input.`);
  }
  if (imageNumbers.length && parts.some(part => part.type === "text" && attachmentReferences(part.text).some(reference => reference.number !== null))) {
    text([
      "<wb:attachments>",
      ...imageNumbers.map((number, index) => `#[attach:${number}] = image ${index + 1} in this message`),
      "</wb:attachments>",
    ].join("\n"));
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}
