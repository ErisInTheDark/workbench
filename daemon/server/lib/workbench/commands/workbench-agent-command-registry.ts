/*
 * Exports:
 * - listWorkbenchAgentCommands: assemble canonical typed wb commands with reload definitions from the active topology catalog.
 * - formatWorkbenchCliTool: one tool as a `wb` command line names it.
 * - listWorkbenchAgentCodeModeToolNames: list the explicit default-deny subset safe for nested Code Mode calls.
 */
import { WORKBENCH_BROWSE_COMMANDS } from "./browse-command-definitions";
import { WORKBENCH_FILE_REMOVAL_COMMANDS } from "./file-removal-command-definition";
import { WORKBENCH_GIT_ARC_COMMANDS } from "./git-arc-command-definitions";
import { WORKBENCH_GIT_COMMANDS } from "./git-command-definitions";
import { WORKBENCH_GIT_REPO_COMMANDS } from "./git-repo-command-definition";
import { WORKBENCH_LIVE_SCENARIO_COMMANDS } from "./live-scenario-command-definition";
import { WORKBENCH_MCP_COMMANDS } from "./mcp-command-definitions";
import { WORKBENCH_MESSAGE_COMMANDS } from "./message-command-definitions";
import { WORKBENCH_THREAD_STATE_COMMANDS } from "./thread-state-command-definition";
import { WORKBENCH_COMPACTION_COMMANDS } from "./compaction-command-definitions";
import { WORKBENCH_NETWORK_COMMANDS } from "./network-command-definitions";
import type { DaemonReloadScopeDescriptor } from "workbench-shared/workbench/daemon-reload";
import { WORKBENCH_QUESTIONNAIRE_COMMANDS } from "./questionnaire-command-definition";
import { createWorkbenchReloadCommands } from "./reload-command-definitions";
import { WORKBENCH_RIPGREP_COMMANDS } from "./ripgrep-command-definition";
import { WORKBENCH_SKILL_COMMANDS } from "./skill-command-definition";
import { WORKBENCH_DEBUG_COMMANDS } from "./debug-command-definitions";
import { WORKBENCH_SUBAGENT_COMMANDS } from "./subagent-command-definitions";
import { WORKBENCH_THREAD_COMMANDS } from "./thread-command-definitions";
import { WORKBENCH_ACT_COMMANDS } from "./act-command-definitions";
import { WORKBENCH_TOKEN_COMMANDS } from "./token-command-definition";
import { WORKBENCH_TRANSCRIPT_COMMANDS } from "./transcript-command-definitions";
import { SHELL_AUDIT_COMMAND } from "./shell-audit-command-definition";
import { WORKBENCH_TOC_COMMANDS } from "./toc-command-definition";
import { WORKBENCH_STATS_COMMANDS } from "./stats-command-definitions";
import { WORKBENCH_FEEDBACK_COMMANDS } from "./feedback-command-definition";
import { WORKBENCH_STORE_COMMANDS } from "./store-command-definitions";
import { WORKBENCH_TODO_COMMANDS } from "./todo-command-definitions";
import { WORKBENCH_TASK_SLICE_COMMANDS } from "./task-slice-command-definition";
import { WORKBENCH_VIS_COMMANDS } from "./vis-command-definitions";
import { WORKBENCH_WEB_COMMANDS } from "./web-command-definitions";
import { WORKBENCH_HTML_COMMANDS } from "./html-command-definitions";
import { WORKBENCH_CLASSIFY_COMMANDS } from "./classify-command-definition";
import {
  getWorkbenchAgentCommandToolName,
  type WorkbenchAgentCommandDefinition,
} from "./workbench-agent-command-definition";

const WORKBENCH_AGENT_COMMANDS: readonly WorkbenchAgentCommandDefinition[] = Object.freeze([
  ...WORKBENCH_TOC_COMMANDS,
  ...WORKBENCH_STATS_COMMANDS,
  ...WORKBENCH_FEEDBACK_COMMANDS,
  ...WORKBENCH_TODO_COMMANDS,
  ...WORKBENCH_TASK_SLICE_COMMANDS,
  ...WORKBENCH_MCP_COMMANDS,
  ...WORKBENCH_VIS_COMMANDS,
  ...WORKBENCH_RIPGREP_COMMANDS,
  ...WORKBENCH_FILE_REMOVAL_COMMANDS,
  ...WORKBENCH_SKILL_COMMANDS,
  ...WORKBENCH_QUESTIONNAIRE_COMMANDS,
  ...WORKBENCH_THREAD_STATE_COMMANDS,
  ...WORKBENCH_COMPACTION_COMMANDS,
  ...WORKBENCH_MESSAGE_COMMANDS,
  ...WORKBENCH_NETWORK_COMMANDS,
  ...WORKBENCH_SUBAGENT_COMMANDS,
  ...WORKBENCH_THREAD_COMMANDS,
  ...WORKBENCH_ACT_COMMANDS,
  ...WORKBENCH_TOKEN_COMMANDS,
  ...WORKBENCH_TRANSCRIPT_COMMANDS,
  SHELL_AUDIT_COMMAND,
  ...WORKBENCH_GIT_COMMANDS,
  ...WORKBENCH_GIT_ARC_COMMANDS,
  ...WORKBENCH_GIT_REPO_COMMANDS,
  ...WORKBENCH_WEB_COMMANDS,
  ...WORKBENCH_HTML_COMMANDS,
  ...WORKBENCH_CLASSIFY_COMMANDS,
  ...WORKBENCH_BROWSE_COMMANDS,
  ...WORKBENCH_LIVE_SCENARIO_COMMANDS,
  ...WORKBENCH_STORE_COMMANDS,
  ...WORKBENCH_DEBUG_COMMANDS,
]);

export function listWorkbenchAgentCommands(
  catalog: readonly DaemonReloadScopeDescriptor[] = [],
  access: DaemonReloadScopeDescriptor["access"] = "agent",
) {
  return [
    ...WORKBENCH_AGENT_COMMANDS,
    ...createWorkbenchReloadCommands(catalog, access),
  ];
}

export function formatWorkbenchCliTool(id: string) {
  const definition = WORKBENCH_AGENT_COMMANDS.find(candidate => getWorkbenchAgentCommandToolName(candidate) === id);
  return definition ? `\`wb ${definition.words.join(" ")}\`` : `\`${id}\``;
}

export function listWorkbenchAgentCodeModeToolNames() {
  return WORKBENCH_AGENT_COMMANDS
    .filter(({ mcpDeferred, mcpCodeModeEligible }) => mcpCodeModeEligible && !mcpDeferred)
    .map(getWorkbenchAgentCommandToolName)
    .sort();
}
