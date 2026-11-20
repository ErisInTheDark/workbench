/*
 * Exports:
 * - WORKBENCH_LONG_WAIT_TOOLS: tool names of every Workbench Long Wait: commands that outlive reloads, plus shell collection and child approvals.
 */
import { WORKBENCH_GIT_ARC_COMMANDS } from "./git-arc-command-definitions.ts";
import { WORKBENCH_MCP_COMMANDS } from "./mcp-command-definitions.ts";
import { WORKBENCH_MESSAGE_COMMANDS } from "./message-command-definitions.ts";
import { WORKBENCH_NETWORK_COMMANDS } from "./network-command-definitions.ts";
import { WORKBENCH_QUESTIONNAIRE_COMMANDS } from "./questionnaire-command-definition.ts";
import { WORKBENCH_SUBAGENT_COMMANDS } from "./subagent-command-definitions.ts";
import { getWorkbenchAgentCommandToolName } from "./workbench-agent-command-definition.ts";

export const WORKBENCH_LONG_WAIT_TOOLS: ReadonlySet<string> = new Set([
  ...[
    ...WORKBENCH_GIT_ARC_COMMANDS, ...WORKBENCH_MESSAGE_COMMANDS, ...WORKBENCH_SUBAGENT_COMMANDS,
    ...WORKBENCH_QUESTIONNAIRE_COMMANDS, ...WORKBENCH_NETWORK_COMMANDS, ...WORKBENCH_MCP_COMMANDS,
  ].filter(definition => definition.mcpRuntimeDrainPolicy === "preserve-across-reload").map(getWorkbenchAgentCommandToolName),
  "shell_wait", "shell_stop", "subagent_approval",
]);
