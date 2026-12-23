/*
 * Exports:
 * - WORKBENCH_PARENT_ONLY_TOOLS: tools whose work belongs to the coordinating parent.
 * - isWorkbenchAgentCliOpenTo: whether a managed agent may use the wb CLI for a command its MCP server also offers.
 * - isWorkbenchToolVisibleTo: select tools for parent or managed-subagent presentation and admission.
 * - WORKBENCH_CODE_MODE_TOOL_META/isWorkbenchCodeModeTool: MCP tool `_meta` marking tools served nested in provider code mode rather than directly.
 */
import type { WorkbenchProviderKey } from "../provider/provider-registrations";

export const WORKBENCH_CODE_MODE_TOOL_META = Object.freeze({ "workbench/codeMode": true });

export function isWorkbenchCodeModeTool(meta: Record<string, unknown> | undefined) {
  return meta?.["workbench/codeMode"] === true;
}

// Parents own child lifecycle and proposal operations; a forwarded subagent works with the user, so it counts as a parent.
export const WORKBENCH_PARENT_ONLY_TOOLS: readonly string[] = [
  "git_arc_propose",
  "subagent_create",
  "subagent_list",
  "subagent_profiles",
  "subagent_settle",
  "subagent_stop",
  "subagent_wait",
  "subagent_forward",
  "subagent_approval",
  "subagent_shell_policy",
  // A slice is handed to the user, whom a managed subagent never reaches directly.
  "task_slice",
  // Background questionnaires belong to threads the user follows; a managed subagent's parent manages it.
  "request_user_input_wait",
  "request_user_input_cancel",
];
const parentOnly = new Set(WORKBENCH_PARENT_ONLY_TOOLS);

export function isWorkbenchToolVisibleTo(tool: string, subagent: boolean) {
  return !subagent || !parentOnly.has(tool);
}

// Why these agents are MCP-only: docs/invariants/model-providers.md.
const MCP_ONLY_HARNESSES: ReadonlySet<string> = new Set<WorkbenchProviderKey>(["claude"]);

/**
 * Whether a managed agent of `harness` may run a command through the wb CLI rather than its MCP tool. `cliOpen` commands are
 * read-only and idempotent, so running them outside MCP batch ordering cannot change what the batch does.
 */
export function isWorkbenchAgentCliOpenTo(harness: string, { cliOpen = false, onMcp }: { cliOpen?: boolean; onMcp: boolean }) {
  return !onMcp || cliOpen || !MCP_ONLY_HARNESSES.has(harness);
}
