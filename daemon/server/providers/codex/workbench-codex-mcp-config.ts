/*
 * Exports:
 * - withWorkbenchCodexMcpConfig: add Code-Mode-only wb and direct-only wbex loopback MCP servers to a managed Codex thread config.
 */
import { randomUUID } from "node:crypto";

import { listWorkbenchAgentCodeModeToolNames } from "../../lib/workbench/commands/workbench-agent-command-registry";
import { WORKBENCH_SHELL_MCP_TOOL_NAME } from "workbench-shared/workbench/commands/workbench-shell-command";
import { WORKBENCH_PARENT_ONLY_TOOLS } from "workbench-shared/workbench/commands/workbench-tool-audience";
import { createWorkbenchMcpEndpointUrl } from "workbench-shared/workbench/mcp/workbench-mcp-endpoint";
import { WORKBENCH_CODEX_MCP_SERVERS } from "./workbench-codex-mcp-servers";

const WORKBENCH_CODE_MODE_MCP_TOOL_TIMEOUT_SECONDS = 6 * 60 * 60;
const WORKBENCH_DIRECT_MCP_TOOL_TIMEOUT_SECONDS = 30 * 60;

function asRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function getWorkbenchMcpUrl(bridgeUrl: string, projectLocal: boolean, subagent: boolean) {
  const url = new URL(bridgeUrl);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Workbench Codex bridge URL must use ws:// or wss://, received ${bridgeUrl}`);
  }
  const protocol = url.protocol === "wss:" ? "https:" : "http:";
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  return createWorkbenchMcpEndpointUrl(`${protocol}//127.0.0.1:${port}`, {
    provider: "codex", client: randomUUID(), projectLocal, subagent,
  }).toString();
}

export function withWorkbenchCodexMcpConfig(
  params: Record<string, unknown>,
  bridgeUrl: string,
  { projectLocal = false, subagent = false }: { projectLocal?: boolean; subagent?: boolean } = {},
) {
  const config = asRecord(params.config);
  const mcpServers = asRecord(config.mcp_servers);
  const codeModeToolNames = [
    WORKBENCH_SHELL_MCP_TOOL_NAME,
    ...listWorkbenchAgentCodeModeToolNames(),
  ].sort();
  return {
    ...params,
    config: {
      ...config,
      mcp_servers: {
        ...mcpServers,
        [WORKBENCH_CODEX_MCP_SERVERS.codeMode]: {
          default_tools_approval_mode: "approve",
          enabled_tools: codeModeToolNames,
          omit_tools_from: ["direct", "deferred"],
          required: true,
          supports_parallel_tool_calls: true,
          tool_timeout_sec: WORKBENCH_CODE_MODE_MCP_TOOL_TIMEOUT_SECONDS,
          url: getWorkbenchMcpUrl(bridgeUrl, projectLocal, subagent),
        },
        [WORKBENCH_CODEX_MCP_SERVERS.direct]: {
          default_tools_approval_mode: "approve",
          disabled_tools: subagent ? [...codeModeToolNames, ...WORKBENCH_PARENT_ONLY_TOOLS] : codeModeToolNames,
          omit_tools_from: ["code_mode", "deferred"],
          required: true,
          tool_timeout_sec: WORKBENCH_DIRECT_MCP_TOOL_TIMEOUT_SECONDS,
          url: getWorkbenchMcpUrl(bridgeUrl, projectLocal, subagent),
        },
      },
    },
  };
}
