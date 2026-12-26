/*
 * Exports:
 * - WebSearchProviderSchema/WebSearchProvider: one search provider agents' web searches can use.
 * - WebSearchSettingsSchema/WebSearchSettings: the providers available now with the ids the user turned off, or why none are.
 * - WebSearchSettingsUpdateSchema/WebSearchSettingsUpdate: the provider ids to turn off.
 */
import { z } from "workbench-shared/schema";

export const WebSearchProviderSchema = z.object({ id: z.string().min(1), name: z.string().min(1) }).strict();
export type WebSearchProvider = z.infer<typeof WebSearchProviderSchema>;

export const WebSearchSettingsSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), providers: z.array(WebSearchProviderSchema), excluded: z.array(z.string()) }).strict(),
  z.object({ state: z.literal("unavailable"), reason: z.string() }).strict(),
]);
export type WebSearchSettings = z.infer<typeof WebSearchSettingsSchema>;

export const WebSearchSettingsUpdateSchema = z.object({ excluded: z.array(z.string().trim().min(1)) }).strict();
export type WebSearchSettingsUpdate = z.infer<typeof WebSearchSettingsUpdateSchema>;
