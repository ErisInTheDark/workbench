/*
 * Exports:
 * - DRAFT_ATTACHMENT_CHUNK_BYTES/DRAFT_ATTACHMENT_MAX_CHUNKS: how draft attachment content is uploaded and stored.
 * - DRAFT_FILE_MAX_BYTES/DRAFT_IMAGE_MAX_BYTES: the largest attached file, and the largest one kept as an image.
 * - DraftImageMediaTypeSchema/DraftImageMediaType: image types providers can read inline.
 * - DraftAttachmentCompletionSchema/DraftAttachmentCompletion: what finishing a chunked upload declares about its content.
 */
import { z } from "workbench-shared/schema";

export const DRAFT_ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
export const DRAFT_ATTACHMENT_MAX_CHUNKS = 1024;
export const DRAFT_FILE_MAX_BYTES = DRAFT_ATTACHMENT_CHUNK_BYTES * DRAFT_ATTACHMENT_MAX_CHUNKS;
export const DRAFT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const DraftImageMediaTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type DraftImageMediaType = z.infer<typeof DraftImageMediaTypeSchema>;

const count = z.number().int().positive().max(DRAFT_ATTACHMENT_MAX_CHUNKS);
/** A client may send a SHA-256 it already knows; large files skip it and the server keeps its own. */
const hash = z.string().regex(/^[a-f0-9]{64}$/u).optional();
export const DraftAttachmentCompletionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("image"), count, mediaType: DraftImageMediaTypeSchema, hash }).strict(),
  z.object({
    kind: z.literal("file"), count, hash,
    mediaType: z.string().min(1).max(255),
    name: z.string().min(1).max(1024),
  }).strict(),
]);
export type DraftAttachmentCompletion = z.infer<typeof DraftAttachmentCompletionSchema>;
