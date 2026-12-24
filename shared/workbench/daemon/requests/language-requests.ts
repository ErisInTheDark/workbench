/*
 * Exports:
 * - languageDaemonRequests: daemon requests for a folder's language session (features, restarts) and its shared document drafts.
 */
import { z } from "workbench-shared/schema";
import {
  LanguageDocumentEditResultSchema, LanguageDocumentOpenResultSchema, LanguageFeatureResponseSchema,
  type LanguageDocumentEditResult, type LanguageDocumentOpenResult, type LanguageFeatureRequest, type LanguageFeatureResponse,
  type TextEdit,
} from "../../language/project-language.ts";
import { defineDaemonRequest } from "../define-daemon-request.ts";

const ok = z.object({ ok: z.literal(true) }).strict();
type Document = { projectId: string; path: string };

export const languageDaemonRequests = {
  "project/language/request": defineDaemonRequest<Document & { request: LanguageFeatureRequest }, LanguageFeatureResponse>()({
    route: "folder", result: LanguageFeatureResponseSchema,
  }),
  /** `servers`: only the hosted servers the session runs, not the session itself. */
  "project/language/restart": defineDaemonRequest<{ projectId: string; servers: boolean }, { ok: true }>()({ route: "folder", result: ok }),
  "project/document/open": defineDaemonRequest<Document & { text: string; baseMtimeMs: number | null }, LanguageDocumentOpenResult>()({
    route: "folder", result: LanguageDocumentOpenResultSchema,
  }),
  "project/document/edit": defineDaemonRequest<Document & { version: number; changes: TextEdit[] }, LanguageDocumentEditResult>()({
    route: "folder", result: LanguageDocumentEditResultSchema,
  }),
  /** Drops the shared draft; the document follows the file on disk again. */
  "project/document/discard": defineDaemonRequest<Document, { ok: true }>()({ route: "folder", result: ok }),
};
