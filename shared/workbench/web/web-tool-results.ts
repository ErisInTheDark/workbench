/*
 * Exports:
 * - WEB_TOOL_ACTIONS/WebToolAction: the `wb web` actions, each a `web_<action>` tool.
 * - WebSearchResultSchema/WebSearchResult: one search hit as the agent and the transcript row see it.
 * - WebFetchResultSchema/WebFetchResult: one raw page download: saved file, final url, type, size and html title.
 * - WebToolResultSchemas/WebToolResult: each action's structured result, carried to the transcript row.
 * - readWebToolResult: a call's structured result for its action, or null when absent or another shape.
 */
import { z } from "workbench-shared/schema";

export const WEB_TOOL_ACTIONS = ["search", "fetch"] as const;
export type WebToolAction = typeof WEB_TOOL_ACTIONS[number];

export const WebSearchResultSchema = z.object({
  url: z.string(),
  title: z.string().optional(),
  content: z.string().optional(),
  /** Milliseconds since the Unix epoch. */
  published: z.number().optional(),
}).strict();
export type WebSearchResult = z.infer<typeof WebSearchResultSchema>;

export const WebFetchResultSchema = z.object({
  path: z.string(),
  url: z.string(),
  contentType: z.string(),
  bytes: z.number().int().nonnegative(),
  title: z.string().optional(),
}).strict();
export type WebFetchResult = z.infer<typeof WebFetchResultSchema>;

export const WebToolResultSchemas = {
  search: z.object({
    provider: z.object({ id: z.string(), name: z.string() }).strict(),
    results: z.array(WebSearchResultSchema),
  }).strict(),
  fetch: WebFetchResultSchema,
} satisfies Record<WebToolAction, z.ZodType>;

export type WebToolResult<Action extends WebToolAction> = z.infer<typeof WebToolResultSchemas[Action]>;

export function readWebToolResult<Action extends WebToolAction>(action: Action, value: unknown): WebToolResult<Action> | null {
  if (value === null || value === undefined) return null;
  const parsed = WebToolResultSchemas[action].safeParse(value);
  return parsed.success ? parsed.data as WebToolResult<Action> : null;
}
