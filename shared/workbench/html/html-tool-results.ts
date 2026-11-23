/*
 * Exports:
 * - HTML_TOOL_ACTIONS/HtmlToolAction: the `wb html` actions, each an `html_<action>` tool.
 * - HtmlToolResultSchemas/HtmlToolResult: each action's structured result: the document it read, the fetch a url target caused,
 *   and its sections, matches or markdown.
 * - readHtmlToolResult: a call's structured result for its action, or null when absent or another shape.
 */
import { z } from "workbench-shared/schema";
import { WebFetchResultSchema } from "../web/web-tool-results";

export const HTML_TOOL_ACTIONS = ["outline", "find", "read"] as const;
export type HtmlToolAction = typeof HTML_TOOL_ACTIONS[number];

const document = {
  /** The file read; for a url target, the thread's saved copy. */
  path: z.string(),
  /** Where the page came from, when it was fetched. */
  url: z.string().optional(),
  title: z.string().optional(),
  /** Present when this call fetched its url target rather than reusing the thread's copy. */
  fetched: WebFetchResultSchema.optional(),
};

export const HtmlToolResultSchemas = {
  outline: z.object({
    ...document,
    sections: z.array(z.object({
      ref: z.string(),
      depth: z.number().int().min(1).max(6),
      heading: z.string(),
      chars: z.number().int().nonnegative(),
    }).strict()),
  }).strict(),
  find: z.object({
    ...document,
    total: z.number().int().nonnegative(),
    matches: z.array(z.object({
      ref: z.string().nullable(),
      heading: z.string().nullable(),
      excerpt: z.string(),
    }).strict()),
  }).strict(),
  read: z.object({
    ...document,
    sections: z.array(z.object({ ref: z.string(), heading: z.string() }).strict()),
    markdown: z.string(),
    offset: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }).strict(),
} satisfies Record<HtmlToolAction, z.ZodType>;

export type HtmlToolResult<Action extends HtmlToolAction> = z.infer<typeof HtmlToolResultSchemas[Action]>;

export function readHtmlToolResult<Action extends HtmlToolAction>(action: Action, value: unknown): HtmlToolResult<Action> | null {
  if (value === null || value === undefined) return null;
  const parsed = HtmlToolResultSchemas[action].safeParse(value);
  return parsed.success ? parsed.data as HtmlToolResult<Action> : null;
}
