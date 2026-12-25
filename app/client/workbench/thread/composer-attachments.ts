/*
 * Exports:
 * - attachmentInput: the message part one composer attachment sends as.
 * - isUndeliveredFilePart: a file part that still names its saved app draft content instead of a daemon path.
 * - needsSaveBeforeSend: a file only this browser holds, which must save with its draft before a thread can receive it.
 * - attachmentLabel: an attachment's file name, or null for an image.
 * - ProjectFileLocate/projectFileLocator: ask a thread's or draft's daemon whether its project already holds a dropped file.
 * - createComposerAttachments: turn pasted, dropped or picked files into attachment drafts: inline images, project file
 *   pointers when the project already holds the file, or files whose content uploads with the draft.
 * - fingerprintFile: what a daemon matches against its project files to recognise a dropped file.
 * - uploadDraftAttachmentContent: send one local attachment's content in chunks, then complete it.
 */
import type { WorkbenchThreadComposerAttachmentDraft } from "workbench-shared/types";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { parseWorkbenchClientStateAttachmentUrl } from "workbench-shared/state/workbench-client-state";
import { isPresentationDraftAttachmentUrl } from "workbench-shared/state/workbench-presentation-state";
import {
  PROJECT_FILE_FINGERPRINT_SLICE_BYTES, type WorkbenchProjectFileFingerprint,
} from "workbench-shared/workbench/daemon/requests/project-requests";
import {
  DRAFT_ATTACHMENT_CHUNK_BYTES, DRAFT_FILE_MAX_BYTES, DRAFT_IMAGE_MAX_BYTES, DraftImageMediaTypeSchema,
  type DraftAttachmentCompletion,
} from "workbench-shared/workbench/thread/draft-attachment-upload";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import { readFileAsDataUrl } from "../dom/clipboard";

type StoredAttachment = Exclude<WorkbenchThreadComposerAttachmentDraft, { kind: "projectFile" }>;

export function attachmentInput(attachment: WorkbenchThreadComposerAttachmentDraft): UserInput {
  if (attachment.kind === "projectFile") return { type: "file", name: attachment.name, path: attachment.path };
  // Until delivery a saved file's path is its app content URL, exactly as an image's url is until it is read.
  if (attachment.kind === "file") return { type: "file", name: attachment.name, path: attachment.url };
  return { type: "image", url: attachment.url };
}

export function isUndeliveredFilePart(part: UserInput) {
  return part.type === "file" && parseWorkbenchClientStateAttachmentUrl(part.path) !== null;
}

/** A file still only in this browser; the thread can only receive it once its draft has saved it. */
export function needsSaveBeforeSend(attachment: WorkbenchThreadComposerAttachmentDraft) {
  return attachment.kind === "file" && parseWorkbenchClientStateAttachmentUrl(attachment.url) === null
    && !isPresentationDraftAttachmentUrl(attachment.url);
}

export function attachmentLabel(attachment: WorkbenchThreadComposerAttachmentDraft) {
  return attachment.kind === "file" || attachment.kind === "projectFile" ? attachment.name : null;
}

const hex = (digest: ArrayBuffer) => [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (blob: Blob) => hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));

export async function fingerprintFile(file: File, projectId: string): Promise<WorkbenchProjectFileFingerprint> {
  const length = Math.min(PROJECT_FILE_FINGERPRINT_SLICE_BYTES, file.size);
  return {
    projectId, name: file.name, bytes: file.size, modifiedAtMs: file.lastModified,
    headSha256: await sha256(file.slice(0, length)), tailSha256: await sha256(file.slice(file.size - length)),
  };
}

export type ProjectFileLocate = (fingerprint: (projectId: string) => Promise<WorkbenchProjectFileFingerprint>) => Promise<string | null>;

/** Asks the daemon owning a thread or draft whether its project already holds a file; absent without that daemon. */
export function projectFileLocator(context: {
  daemon: Pick<WorkbenchDaemonClient, "projects">;
  project: { id: string };
} | null): ProjectFileLocate | undefined {
  return context
    ? async fingerprint => (await context.daemon.projects.files.locate(await fingerprint(context.project.id))).path
    : undefined;
}

/**
 * `locate` answers a project file's daemon path for a fingerprint; any failure there only means the file uploads.
 * Files too large or empty are refused by name so one bad file never drops the rest.
 */
export async function createComposerAttachments(files: readonly File[], options: {
  locate?: ProjectFileLocate;
  createId?: () => string;
  createObjectUrl?: (file: File) => string;
}): Promise<{ attachments: WorkbenchThreadComposerAttachmentDraft[]; refused: string[] }> {
  const createId = options.createId ?? (() => crypto.randomUUID());
  const createObjectUrl = options.createObjectUrl ?? (file => URL.createObjectURL(file));
  const refused: string[] = [];
  const attachments = await Promise.all(files.map(async (file): Promise<WorkbenchThreadComposerAttachmentDraft | null> => {
    const name = file.name || "attachment";
    if (!file.size) { refused.push(`${name} is empty.`); return null; }
    if (file.size > DRAFT_FILE_MAX_BYTES) { refused.push(`${name} is larger than 1 GB.`); return null; }
    if (DraftImageMediaTypeSchema.safeParse(file.type).success && file.size <= DRAFT_IMAGE_MAX_BYTES) {
      return { id: createId(), url: await readFileAsDataUrl(file) };
    }
    const path = await options.locate?.(projectId => fingerprintFile(file, projectId)).catch(() => null) ?? null;
    if (path) return { id: createId(), kind: "projectFile", name, path, bytes: file.size };
    return {
      id: createId(), kind: "file", url: createObjectUrl(file), name, bytes: file.size,
      mediaType: file.type || "application/octet-stream",
    };
  }));
  return { attachments: attachments.filter(item => item !== null), refused };
}

export async function uploadDraftAttachmentContent(attachment: StoredAttachment, transport: {
  fetcher: typeof fetch;
  signal?: AbortSignal;
  putChunk(index: number, body: Blob): Promise<void>;
  complete(completion: DraftAttachmentCompletion): Promise<void>;
}) {
  // Browsers refuse fetch called on any receiver but the window, so never call it as `transport.fetcher(...)`.
  const { fetcher } = transport;
  const source = await fetcher(attachment.url, { signal: transport.signal });
  if (!source.ok) throw new Error(`${attachmentLabel(attachment) ?? "The draft image"} could not be read.`);
  const blob = await source.blob();
  const count = Math.ceil(blob.size / DRAFT_ATTACHMENT_CHUNK_BYTES);
  if (!count || blob.size > DRAFT_FILE_MAX_BYTES) throw new Error(`${attachmentLabel(attachment) ?? "The draft image"} is empty or too large.`);
  let completion: DraftAttachmentCompletion;
  if (attachment.kind === "file") {
    completion = { kind: "file", count, mediaType: attachment.mediaType, name: attachment.name };
  } else {
    const mediaType = DraftImageMediaTypeSchema.safeParse(blob.type.split(";")[0]?.trim());
    if (!mediaType.success) throw new Error("Draft image type is unsupported.");
    if (blob.size > DRAFT_IMAGE_MAX_BYTES) throw new Error("Draft image exceeds its size limit.");
    completion = { kind: "image", count, mediaType: mediaType.data, hash: await sha256(blob) };
  }
  for (let index = 0; index < count; index++) {
    transport.signal?.throwIfAborted();
    await transport.putChunk(index, blob.slice(index * DRAFT_ATTACHMENT_CHUNK_BYTES, (index + 1) * DRAFT_ATTACHMENT_CHUNK_BYTES));
  }
  transport.signal?.throwIfAborted();
  await transport.complete(completion);
}
