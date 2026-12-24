/*
 * Exports:
 * - languageRequestHandlers: daemon handlers for a folder's language session features and restarts, and its shared drafts.
 */
import { z } from "workbench-shared/schema";
import { LanguageFeatureRequestSchema, TextEditSchema } from "workbench-shared/workbench/language/project-language";
import { defineDaemonRequestHandlers, InvalidParamsError, type DaemonRequestContext } from "./daemon-request-handler";

const document = { projectId: z.string().trim().min(1), path: z.string().min(1) };
const Schemas = {
  request: z.object({ ...document, request: LanguageFeatureRequestSchema }),
  restart: z.object({ projectId: document.projectId, servers: z.boolean() }),
  open: z.object({ ...document, text: z.string(), baseMtimeMs: z.number().finite().nullable() }),
  edit: z.object({ ...document, version: z.number().int().nonnegative(), changes: z.array(TextEditSchema) }),
  discard: z.object(document),
};

function parse<Schema extends z.ZodType>(schema: Schema, params: Record<string, unknown>): z.output<Schema> {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new InvalidParamsError(parsed.error.issues[0]?.message ?? "Invalid language request.");
  return parsed.data;
}

function language(context: DaemonRequestContext) {
  const port = context.language();
  if (!port) throw new Error("Language sessions are unavailable or reloading.");
  return port;
}

export const languageRequestHandlers = defineDaemonRequestHandlers({
  "project/language/request": async (params, context) => {
    const { projectId, path, request } = parse(Schemas.request, params);
    return await language(context).sessions.request(projectId, path, request, context.signal);
  },
  "project/language/restart": async (params, context) => {
    const { projectId, servers } = parse(Schemas.restart, params);
    await language(context).sessions.restart(projectId, servers);
    return { ok: true };
  },
  "project/document/open": async (params, context) => {
    const { projectId, path, text, baseMtimeMs } = parse(Schemas.open, params);
    return language(context).documents.open(projectId, path, text, baseMtimeMs);
  },
  "project/document/edit": async (params, context) => {
    const { projectId, path, version, changes } = parse(Schemas.edit, params);
    return language(context).documents.edit(projectId, path, version, changes);
  },
  "project/document/discard": async (params, context) => {
    const { projectId, path } = parse(Schemas.discard, params);
    language(context).documents.discard(projectId, path);
    return { ok: true };
  },
});
