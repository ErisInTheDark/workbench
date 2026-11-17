/*
 * Exports:
 * - WorkbenchThreadIdentityResolveRequestSchema/WorkbenchThreadIdentityResolveRequest: scoped WB-first lookup input with optional provider admission.
 * - WorkbenchThreadIdentityResolutionSchema/WorkbenchThreadIdentityResolution: public identity and running provider, without native bindings.
 * - WorkbenchThreadResponse: retain canonical identity on mapped provider responses.
 */
import { z } from "workbench-shared/schema";
import { ProjectIdSchema, ThreadReferenceSchema, type ThreadReference, type WorkbenchThreadId } from "../identity.ts";

import { WorkbenchHarnessSchema } from "./thread-state.ts";

export const WorkbenchThreadIdentityResolveRequestSchema = z.object({
  allowProviderAdmission: z.boolean().default(true),
  threadId: ThreadReferenceSchema,
  projectId: ProjectIdSchema.optional(),
});

export type WorkbenchThreadIdentityResolveRequest = Omit<z.input<typeof WorkbenchThreadIdentityResolveRequestSchema>, "threadId"> & {
  threadId: ThreadReference | WorkbenchThreadId;
};

/** Older servers name the running provider `harness`. */
function fromLegacyProviderName(value: unknown) {
  if (typeof value !== "object" || value === null || !("harness" in value) || "provider" in value) return value;
  const { harness, ...rest } = value;
  return { ...rest, provider: harness };
}

export const WorkbenchThreadIdentityResolutionSchema = z.preprocess(fromLegacyProviderName, z.object({
  threadId: z.uuid().brand<"WorkbenchThreadId">(),
  projectId: ProjectIdSchema,
  /** The provider the thread runs on now. */
  provider: WorkbenchHarnessSchema,
}));

export type WorkbenchThreadIdentityResolution = z.infer<typeof WorkbenchThreadIdentityResolutionSchema>;

export type WorkbenchThreadResponse<Response extends { thread: { id: string } }> =
  Omit<Response, "thread"> & { thread: Omit<Response["thread"], "id"> & { id: WorkbenchThreadId } };
