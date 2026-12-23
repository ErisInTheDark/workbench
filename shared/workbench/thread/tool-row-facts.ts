/*
 * Exports:
 * - WORKBENCH_TOOL_ROW_FACTS_KEY: the MCP result `_meta` key carrying facts only a Workbench tool's transcript row reads.
 * - ToolRowFacts: those facts, which the caller never sees.
 * - withToolRowFacts: a result carrying row facts beside what its caller reads.
 * - mergeToolRowFacts: the result as its row stores it, with the facts folded into its structured content.
 * - RENDERED_INPUT_ROW_FACT/readRenderedInput: a templated call's rendered input fields, and reading them from its stored row.
 */
import type { JsonValue, McpToolCallResult } from "./workbench-thread-items.ts";

export const WORKBENCH_TOOL_ROW_FACTS_KEY = "workbench/row";

/** The row fact holding a templated call's rendered input fields, such as the `message` a `messageFile` became. */
export const RENDERED_INPUT_ROW_FACT = "renderedInput";

/** The text fields a templated call's stored structured content says it sent; null when it was not templated. */
export function readRenderedInput(structuredContent: JsonValue | undefined): { [field: string]: string } | null {
  const rendered = isJsonRecord(structuredContent) ? structuredContent[RENDERED_INPUT_ROW_FACT] : undefined;
  if (!isJsonRecord(rendered)) return null;
  const fields = Object.entries(rendered).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return fields.length ? Object.fromEntries(fields) : null;
}

export type ToolRowFacts = { [key: string]: unknown };

/** Facts join any the result already carries. */
export function withToolRowFacts<Result extends { content: unknown[]; _meta?: { [key: string]: unknown } }>(
  result: Result, facts: ToolRowFacts | undefined,
): Result & { _meta?: { [key: string]: unknown } } {
  if (!facts || !Object.keys(facts).length) return result;
  const carried = result._meta?.[WORKBENCH_TOOL_ROW_FACTS_KEY];
  const earlier = carried !== null && typeof carried === "object" && !Array.isArray(carried) ? carried : {};
  return { ...result, _meta: { ...result._meta, [WORKBENCH_TOOL_ROW_FACTS_KEY]: { ...earlier, ...facts } } };
}

function isJsonRecord(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Stored rows keep transcript facts in structured content, where every reader looks; a result it cannot hold them in stays as sent. */
export function mergeToolRowFacts(result: McpToolCallResult): McpToolCallResult {
  if (!isJsonRecord(result._meta)) return result;
  const { [WORKBENCH_TOOL_ROW_FACTS_KEY]: facts, ...meta } = result._meta;
  if (!isJsonRecord(facts) || (result.structuredContent !== null && !isJsonRecord(result.structuredContent))) return result;
  return {
    ...result,
    structuredContent: { ...result.structuredContent, ...facts },
    _meta: Object.keys(meta).length ? meta : null,
  };
}
