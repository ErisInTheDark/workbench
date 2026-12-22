/*
 * Exports:
 * - describeWorkbenchMcpRoute: how a managed agent reaches one command over the wb MCP server.
 * - describeWorkbenchMcpOnlyNotice: why an MCP-only agent's wb CLI refuses commands MCP offers.
 * - renderWorkbenchMcpHelp: the MCP section CLI help appends for managed agents; detailed lists each tool's route and input type.
 */
import { isWorkbenchAgentCliOpenTo } from "workbench-shared/workbench/commands/workbench-tool-audience";
import { DEFAULT_WORKBENCH_MCP_INPUT_SHAPE, workbenchCommandToolSpec } from "../../../agent/workbench-tool-spec";
import { formatMcpInputSchema } from "../../../mcp-servers/mcp-input-schema-text";
import {
  getWorkbenchAgentCommandToolName,
  isWorkbenchAgentCommandOnMcp,
  type WorkbenchAgentCommandDefinition,
} from "../commands/workbench-agent-command-definition";

export function describeWorkbenchMcpRoute(definition: WorkbenchAgentCommandDefinition) {
  const tool = getWorkbenchAgentCommandToolName(definition);
  return definition.mcpDeferred ? `mcp_call with server wb and tool ${tool}` : `the ${tool} tool`;
}

export function describeWorkbenchMcpOnlyNotice(harness: string) {
  return `Managed ${harness} agents use the wb MCP server, not the wb CLI`;
}

function cliOpen(definition: WorkbenchAgentCommandDefinition, harness: string) {
  return isWorkbenchAgentCliOpenTo(harness, { cliOpen: definition.cliOpen === true, onMcp: true });
}

function detailedEntry(definition: WorkbenchAgentCommandDefinition, harness: string, mcpOnly: boolean) {
  const tool = getWorkbenchAgentCommandToolName(definition);
  const spec = workbenchCommandToolSpec(tool, definition, DEFAULT_WORKBENCH_MCP_INPUT_SHAPE);
  const alsoCli = mcpOnly && cliOpen(definition, harness) ? ", or the wb CLI above" : "";
  return `${tool}: ${describeWorkbenchMcpRoute(definition)}${alsoCli}\n${formatMcpInputSchema(spec.inputSchema)}`;
}

function summaryLines(commands: readonly WorkbenchAgentCommandDefinition[], harness: string, mcpOnly: boolean) {
  const names = (selected: readonly WorkbenchAgentCommandDefinition[]) => selected.map(getWorkbenchAgentCommandToolName).join(", ");
  const direct = commands.filter(definition => !definition.mcpDeferred);
  const deferred = commands.filter(definition => definition.mcpDeferred);
  const open = mcpOnly ? commands.filter(definition => cliOpen(definition, harness)) : [];
  return [
    ...direct.length ? [`Direct tools: ${names(direct)}`] : [],
    ...deferred.length ? [`Through mcp_call with server wb: ${names(deferred)}`] : [],
    ...open.length ? [`The wb CLI also works for: ${names(open)}`] : [],
    "Each tool's input: the Help commands above, or mcp_tools with server wb and a query.",
  ];
}

/** Empty when none of the commands is on MCP. */
export function renderWorkbenchMcpHelp(
  commands: readonly WorkbenchAgentCommandDefinition[], { detailed, harness }: { detailed: boolean; harness: string },
) {
  const onMcp = commands.filter(isWorkbenchAgentCommandOnMcp);
  if (!onMcp.length) return "";
  const mcpOnly = !isWorkbenchAgentCliOpenTo(harness, { onMcp: true });
  const notice = mcpOnly
    ? [`${describeWorkbenchMcpOnlyNotice(harness)}: call these tools instead. Project scripts that run wb set THIS_IS_A_MANAGED_SCRIPT=1.`, ""]
    : [];
  const body = detailed
    ? onMcp.map(definition => detailedEntry(definition, harness, mcpOnly)).join("\n\n")
    : summaryLines(onMcp, harness, mcpOnly).join("\n");
  return ["MCP tools:", ...notice, body, ""].join("\n");
}
