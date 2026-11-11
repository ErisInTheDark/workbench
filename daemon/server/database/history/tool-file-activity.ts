/*
 * Exports:
 * - ToolFileActivityKind: whether a provider tool reads or changes a file.
 * - ToolFileActivitySource: which calls a rule applies to, matched at runtime and rendered as SQL from one field.
 * - ToolFileActivityRule: one provider tool's file argument, read range arguments and call source.
 * - ToolFileActivityCall: stored callable identity used by file-activity rules.
 * - toolFileActivity: every provider tool whose file argument Workbench classifies, shared by history filters and timelines.
 * - toolFileActivityPaths: the paths and read range one call's arguments name.
 * - toolFileActivityRule: the rule one stored call matches, or null when no rule classifies it.
 * - toolFileActivitySourceSql: render a rule's source as a SQL condition over callable source alias `c`.
 * - sqlList: render constant strings as a SQL list.
 */
import { WORKBENCH_TOOL_SERVERS } from "../stats/WorkbenchToolStatsRepository.ts";

export type ToolFileActivityKind = "edit" | "read";

export type ToolFileActivitySource =
  | { kind: "mcp"; servers: readonly string[] }
  | { kind: "dynamic"; namespace: string };

export interface ToolFileActivityRule {
  /** JSON path of the argument holding a path, a path list or patch text. */
  argument: string;
  fallbackArgument?: string;
  kind: ToolFileActivityKind;
  /** JSON paths naming a bounded read's offset and limit. */
  range?: { limit: string; offset: string };
  source: ToolFileActivitySource;
  tools: readonly string[];
}

export const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(", ");

export const toolFileActivity: readonly ToolFileActivityRule[] = [
  { argument: "$.file_path", kind: "edit", source: { kind: "dynamic", namespace: "claude" }, tools: ["Edit", "Write"] },
  {
    argument: "$.file_path", kind: "read", source: { kind: "dynamic", namespace: "claude" },
    tools: ["Read"], range: { limit: "$.limit", offset: "$.offset" },
  },
  {
    argument: "$.path", kind: "edit", source: { kind: "dynamic", namespace: "opencode" }, tools: ["edit", "write"],
  },
  {
    argument: "$.patchText", kind: "edit", source: { kind: "dynamic", namespace: "opencode" }, tools: ["patch"],
  },
  {
    argument: "$.filePath", fallbackArgument: "$.path", kind: "read", range: { limit: "$.limit", offset: "$.offset" },
    source: { kind: "dynamic", namespace: "opencode" }, tools: ["read"],
  },
  {
    argument: "$.paths", kind: "edit", source: { kind: "mcp", servers: WORKBENCH_TOOL_SERVERS }, tools: ["rm"],
  },
];

/** A stored call's identity, as both the registry rules and SQL sources describe it. */
export interface ToolFileActivityCall {
  callableKind: string | null;
  namespace: string | null;
  serverName: string | null;
  toolName: string | null;
}

function sourceMatches(source: ToolFileActivitySource, call: ToolFileActivityCall) {
  return source.kind === "mcp"
    ? call.callableKind === "mcp" && call.serverName !== null && source.servers.includes(call.serverName)
    : call.callableKind === "dynamic" && call.namespace === source.namespace;
}

/** The rule one stored call matches; a rule beats a neighbour only when both its tool and source agree. */
export function toolFileActivityRule(call: ToolFileActivityCall): ToolFileActivityRule | null {
  return toolFileActivity.find(rule => call.toolName !== null
    && rule.tools.includes(call.toolName) && sourceMatches(rule.source, call)) ?? null;
}

/** Render a rule's source as a SQL condition over callable source alias `c`. */
export function toolFileActivitySourceSql(source: ToolFileActivitySource) {
  return source.kind === "mcp"
    ? `c.callable_kind = 'mcp' AND c.server_name IN (${sqlList(source.servers)})`
    : `c.callable_kind = 'dynamic' AND c.namespace = '${source.namespace}'`;
}

/** Patch targets of one `apply_patch` body, in the order its headers first name them. */
function patchPaths(text: string) {
  const paths = new Set<string>();
  for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)) paths.add(match[1]!.trim());
  for (const match of text.matchAll(/^\*\*\* Move to: (.+)$/gmu)) paths.add(match[1]!.trim());
  return [...paths];
}

function argument(args: unknown, path: string): unknown {
  let current = args;
  for (const key of path.replace(/^\$\./u, "").split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** The paths and read range one call's arguments name; a range is null when the read bounds nothing. */
export function toolFileActivityPaths(rule: ToolFileActivityRule, args: unknown) {
  const value = argument(args, rule.argument)
    ?? (rule.fallbackArgument ? argument(args, rule.fallbackArgument) : undefined);
  const paths = typeof value === "string"
    ? rule.argument.endsWith("patchText") ? patchPaths(value) : [value]
    : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  if (!rule.range || typeof value !== "string") return { paths, range: null };
  const offset = argument(args, rule.range.offset);
  const limit = argument(args, rule.range.limit);
  const start = typeof offset === "number" ? offset : 0;
  const range = typeof limit === "number" ? `${start}-${start + limit}` : typeof offset === "number" ? `${start}-` : null;
  return { paths, range };
}
