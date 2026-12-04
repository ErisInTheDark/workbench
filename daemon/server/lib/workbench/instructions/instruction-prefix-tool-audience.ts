/*
 * Exports:
 * - instructionPrefixToolAudience: the wb MCP audience a pinned instruction prefix's sessions are served: provider, subagent, and
 *   whether they run at the Workbench repository root.
 */
import { isSamePath } from "workbench-shared/same-path";
import type { WorkbenchHarness } from "workbench-shared/types";

export function instructionPrefixToolAudience(
  context: { harness: WorkbenchHarness; subagentName?: string | null; cwd?: string | null }, workbenchRoot: string,
) {
  return {
    provider: context.harness,
    subagent: Boolean(context.subagentName?.trim()),
    projectLocal: Boolean(context.cwd?.trim()) && isSamePath(context.cwd ?? "", workbenchRoot),
  };
}
