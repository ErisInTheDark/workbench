/*
 * Exports:
 * - ReloadOwnershipQuery/ReloadOwnershipAnswer: which loaded app scopes own given paths, or what one app scope owns.
 * - RELOAD_OWNERSHIP_QUERY_METHOD/RELOAD_OWNERSHIP_RESULT_METHOD: daemon-to-app `wb dirt` exchange over the shared socket.
 * - ReloadOwnershipQueryNotificationSchema/ReloadOwnershipResultNotificationSchema: validate that exchange.
 */
import { z } from "workbench-shared/schema";

export const RELOAD_OWNERSHIP_QUERY_METHOD = "workbench/reload-ownership/query";
export const RELOAD_OWNERSHIP_RESULT_METHOD = "workbench/reload-ownership/result";

const ReloadOwnershipQuerySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("paths"), paths: z.array(z.string().min(1)) }),
  z.object({ action: z.literal("owns"), scope: z.string().min(1) }),
]);
export type ReloadOwnershipQuery = z.infer<typeof ReloadOwnershipQuerySchema>;

const ReloadOwnerScopeSchema = z.object({
  dependantScopes: z.array(z.string()).optional(),
  description: z.string(),
  destructive: z.boolean(),
  paths: z.array(z.string()),
  scope: z.string(),
});

const ReloadOwnershipAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("owners"), owners: z.array(ReloadOwnerScopeSchema), unowned: z.array(z.string()) }),
  ReloadOwnerScopeSchema.extend({ kind: z.literal("owns"), boundaryPatterns: z.array(z.string()) }),
  z.object({ kind: z.literal("unknown") }),
]);
export type ReloadOwnershipAnswer = z.infer<typeof ReloadOwnershipAnswerSchema>;

export const ReloadOwnershipQueryNotificationSchema = z.object({
  method: z.literal(RELOAD_OWNERSHIP_QUERY_METHOD),
  params: z.object({ requestId: z.string().min(1), query: ReloadOwnershipQuerySchema }),
});

export const ReloadOwnershipResultNotificationSchema = z.object({
  method: z.literal(RELOAD_OWNERSHIP_RESULT_METHOD),
  params: z.object({
    requestId: z.string().min(1),
    result: z.union([ReloadOwnershipAnswerSchema, z.object({ failure: z.string() })]),
  }),
});
