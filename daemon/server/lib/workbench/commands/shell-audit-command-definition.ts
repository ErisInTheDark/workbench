/*
 * Exports:
 * - SHELL_AUDIT_COMMAND: deferred `wb shell audit`: finished shell commands by run time, or one command's run times over time.
 */
import { ShellAuditInputSchema } from "../../../transcript/shell-audit";
import { parseCommandTimestamp } from "./transcript-command-definitions";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

export const SHELL_AUDIT_COMMAND = defineWorkbenchAgentCommand({
  description: "Page finished shell commands slowest first, or one pattern's run times per hour or day to spot slowdowns; for your own thread, your subagents (on any daemon) or your project.",
  effects: { readOnly: true, idempotent: true, openWorld: false },
  helpGroups: ["transcript"],
  mcpDeferred: true,
  words: ["shell", "audit"],
  usage: "wb shell audit [--scope thread|subagents|project] [--name <child>...] [--view longest|trend] [--pattern <regex>] [--bucket hour|day] [--since <time>] [--until <time>] [--limit <1-50>] [--cursor <cursor>]",
  inputSchema: ShellAuditInputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--scope", "--view", "--pattern", "--bucket", "--since", "--until", "--limit", "--cursor"],
      repeatable: ["--name"],
    });
    const names = flags.repeated("--name");
    return ShellAuditInputSchema.parse({
      scope: flags.optional("--scope") ?? undefined,
      names: names.length ? names : undefined,
      view: flags.optional("--view") ?? undefined,
      pattern: flags.optional("--pattern") ?? undefined,
      bucket: flags.optional("--bucket") ?? undefined,
      since: parseCommandTimestamp(flags.optional("--since")),
      until: parseCommandTimestamp(flags.optional("--until")),
      limit: flags.optionalNonNegativeInteger("--limit") ?? undefined,
      cursor: flags.optional("--cursor") ?? undefined,
    });
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/internal/shell-audit", { ...input, callerThreadId, cwd });
  },
});
