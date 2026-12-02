/*
 * Exports:
 * - ProviderApiStyleSchema/ProviderApiStyle: the wire protocol a user-registered provider speaks.
 * - CustomProviderIdSchema/CustomModelIdSchema: ids a provider config accepts; model references split on the first `/` and on `#`.
 * - CustomModelContextWindowSchema: a positive, safe integer token limit.
 * - CustomModelRowSchema/CustomModelRow: one configured model, where it comes from and whether Workbench erased it.
 * - CustomModelProviderSchema/CustomModelProvider: one configured provider with its endpoint, sources and models.
 * - ProviderCustomModelsSnapshotSchema/ProviderCustomModelsSnapshot: the merged view of the user's provider config and Workbench's layer.
 * - ProviderCustomModelEditSchema/ProviderCustomModelEdit: one change to Workbench's layer.
 * - ProviderCustomModelsUpdateSchema/ProviderCustomModelsUpdate: request params applying edits to one provider harness.
 */
import { z } from "workbench-shared/schema";

export const ProviderApiStyleSchema = z.enum(["openai-chat", "openai-responses", "anthropic"]);
export type ProviderApiStyle = z.infer<typeof ProviderApiStyleSchema>;

export const CustomProviderIdSchema = z.string().trim().min(1, "Enter a provider id.").max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, "Use letters, digits, dots, dashes and underscores.");

export const CustomModelIdSchema = z.string().trim().min(1, "Enter a model id.").max(200)
  .regex(/^[^\s#]+$/u, "Model ids can't contain spaces or #.");

export const CustomModelContextWindowSchema = z.number().int().positive();

const SourcesSchema = z.array(z.string()).describe("Config files outside Workbench that define this entry.");

export const CustomModelRowSchema = z.object({
  id: z.string(),
  /** The name OpenCode shows; null falls back to the id. */
  name: z.string().nullable(),
  /** Workbench's override; null uses OpenCode's own limit, absent if the daemon cannot edit it. */
  contextWindowOverrideTokens: CustomModelContextWindowSchema.nullable().optional(),
  sources: SourcesSchema,
  /** Workbench's layer adds or overrides this model. */
  workbench: z.boolean(),
  erased: z.boolean(),
}).strict();
export type CustomModelRow = z.infer<typeof CustomModelRowSchema>;

export const CustomModelProviderSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  /** How a user-registered provider is reached; null for providers OpenCode already knows. */
  endpoint: z.object({ apiStyle: ProviderApiStyleSchema.nullable(), package: z.string(), baseUrl: z.string().nullable() }).strict().nullable(),
  sources: SourcesSchema,
  /** Workbench registered this provider itself, rather than extending one defined elsewhere. */
  custom: z.boolean(),
  /** Workbench's layer holds overrides or models for this provider. */
  workbench: z.boolean(),
  erased: z.boolean(),
  models: z.array(CustomModelRowSchema),
}).strict();
export type CustomModelProvider = z.infer<typeof CustomModelProviderSchema>;

export const ProviderCustomModelsSnapshotSchema = z.object({
  provider: z.string(),
  /** Why edits can't reach the provider; null when they apply live. */
  blocked: z.string().nullable(),
  /** A save reached Workbench's layer but not the provider; cleared by the next successful write. */
  pending: z.string().nullable(),
  providers: z.array(CustomModelProviderSchema),
}).strict();
export type ProviderCustomModelsSnapshot = z.infer<typeof ProviderCustomModelsSnapshotSchema>;

const providerId = { providerId: CustomProviderIdSchema };
const modelId = { ...providerId, modelId: CustomModelIdSchema };

export const ProviderCustomModelEditSchema = z.discriminatedUnion("kind", [
  /** Add or rename a model; a null name keeps any name defined elsewhere. */
  z.object({ kind: z.literal("setModel"), ...modelId, name: z.string().trim().max(200).nullable() }).strict(),
  /** Change only the context limit; null drops this override without changing the model's name or id. */
  z.object({ kind: z.literal("setModelContextWindow"), ...modelId, tokens: CustomModelContextWindowSchema.nullable() }).strict(),
  z.object({ kind: z.literal("eraseModel"), ...modelId }).strict(),
  /** Drop Workbench's addition, override or erasure of a model. */
  z.object({ kind: z.literal("resetModel"), ...modelId }).strict(),
  /**
   * Register a provider (`custom`) or override one defined elsewhere. A null endpoint keeps the provider's own; a custom provider
   * needs one.
   */
  z.object({
    kind: z.literal("setProvider"), ...providerId, custom: z.boolean(),
    name: z.string().trim().max(200).nullable(),
    endpoint: z.object({ apiStyle: ProviderApiStyleSchema, baseUrl: z.url({ protocol: /^https?$/u }) }).strict().nullable(),
  }).strict(),
  z.object({ kind: z.literal("eraseProvider"), ...providerId }).strict(),
  /** Drop everything Workbench's layer holds for a provider. */
  z.object({ kind: z.literal("resetProvider"), ...providerId }).strict(),
]);
export type ProviderCustomModelEdit = z.infer<typeof ProviderCustomModelEditSchema>;

export const ProviderCustomModelsUpdateSchema = z.object({
  provider: z.string().min(1),
  edits: z.array(ProviderCustomModelEditSchema).min(1).max(200),
}).strict();
export type ProviderCustomModelsUpdate = z.infer<typeof ProviderCustomModelsUpdateSchema>;
