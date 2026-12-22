/*
 * Exports:
 * - getCliCallShellItemIds: shell rows that only ran one wb CLI call Workbench recorded as its own `wb` tool row, so the turn draws
 *   that call once, as the typed row.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { tokenizeCommand } from "../../../workbench/thread/command-matchers/helpers";
import { consumeNextCommandStage, getCommandShellGroup, unwrapShellCommand } from "../../../workbench/thread/command-matchers/shells";
import type { CommandShell } from "../../../workbench/thread/command-matchers/types";
import { getWorkbenchMcpShellCommandItem, isWorkbenchMcpServer } from "../../../workbench/thread/command-matchers/workbench-mcp";

const WB_LAUNCHER = /(?:^|[\\/])wb(?:\.cmd|\.exe)?$/iu;

/** The leading command words of a shell row whose whole command is one wb call; null for scripts, pipelines and help. */
function readSoleWbCommandWords(item: ThreadItem) {
  const shell: { command: string; shell: CommandShell } | null = item.type === "commandExecution"
    ? { command: item.command, shell: null }
    : item.type === "mcpToolCall" ? getWorkbenchMcpShellCommandItem(item) : null;
  if (!shell) return null;
  const unwrapped = unwrapShellCommand(shell.command);
  const stage = consumeNextCommandStage(unwrapped.command, getCommandShellGroup(unwrapped.shell ?? shell.shell));
  if (!stage || stage.remainingCommand) return null;
  const tokens = tokenizeCommand(stage.text);
  if (!tokens || !WB_LAUNCHER.test(tokens[0] ?? "") || tokens.includes("--help") || tokens[1] === "help") return null;
  const flag = tokens.findIndex((token, index) => index > 0 && token.startsWith("-"));
  const words = tokens.slice(1, flag < 0 ? undefined : flag);
  return words.length ? words : null;
}

function readCliArgv(item: ThreadItem) {
  return item.type === "mcpToolCall" && isWorkbenchMcpServer(item.server) ? item.cliArgv ?? null : null;
}

/**
 * Each recorded call pairs with the nearest unpaired shell row before it whose words start its arguments, else the first after
 * it: the shell row usually starts first, but a provider that records rows as they finish puts it after.
 */
export function getCliCallShellItemIds(items: readonly ThreadItem[]): ReadonlySet<string> {
  const shells = items.map(readSoleWbCommandWords);
  const paired = new Set<number>();
  for (const [callIndex, item] of items.entries()) {
    const argv = readCliArgv(item);
    if (!argv) continue;
    const matches = (index: number) => {
      const words = shells[index];
      return !paired.has(index) && words !== null && words !== undefined && words.every((word, wordIndex) => argv[wordIndex] === word);
    };
    let shellIndex = -1;
    for (let index = callIndex - 1; index >= 0 && shellIndex < 0; index -= 1) if (matches(index)) shellIndex = index;
    for (let index = callIndex + 1; index < items.length && shellIndex < 0; index += 1) if (matches(index)) shellIndex = index;
    if (shellIndex >= 0) paired.add(shellIndex);
  }
  return new Set([...paired].map(index => items[index]!.id));
}
