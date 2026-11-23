/*
 * Exports:
 * - WebSearchProviderSchema/WebSearchProvider: one search provider agents' web searches can use.
 * - WebSearchSettingsSchema/WebSearchSettings: the stored provider choice (null picks one at random per search), with the
 *   providers available now, or why none are.
 * - WebSearchSettingsUpdateSchema/WebSearchSettingsUpdate: choose a provider, or null for random.
 */
import { z } from "workbench-shared/schema";

export const WebSearchProviderSchema = z.object({ id: z.string().min(1), name: z.string().min(1) }).strict();
export type WebSearchProvider = z.infer<typeof WebSearchProviderSchema>;

export const WebSearchSettingsSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), providers: z.array(WebSearchProviderSchema), selection: z.string().nullable() }).strict(),
  z.object({ state: z.literal("unavailable"), reason: z.string(), selection: z.string().nullable() }).strict(),
]);
export type WebSearchSettings = z.infer<typeof WebSearchSettingsSchema>;

export const WebSearchSettingsUpdateSchema = z.object({ provider: z.string().trim().min(1).nullable() }).strict();
export type WebSearchSettingsUpdate = z.infer<typeof WebSearchSettingsUpdateSchema>;
