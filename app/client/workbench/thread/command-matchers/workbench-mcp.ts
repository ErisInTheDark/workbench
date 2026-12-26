/*
 * Exports:
 * - getWorkbenchMcpCommandRoute/shouldUseWorkbenchMcpSpecializedRenderer: route external calls an active skill presents, then wb
 *   calls, including deferred tools run through `mcp_call` and recorded CLI calls no tool route names, reading a templated call's
 *   text from its row, and retain dedicated Git, title, and status failure presentation.
 * - formatWorkbenchCliCommand: a recorded wb CLI call's arguments as the command line that ran them.
 * - getWorkbenchMcpCommandDisplay: match simple wb calls to shared summary presentation.
 * - WorkbenchMcpShellCommandItem/getWorkbenchMcpShellCommandItem: derive ordinary command presentation from wb shell evidence,
 *   including failures whose reason is only result text and calls whose result expired, the expensive mark, its recorded
 *   queue wait, its yield window and whether it yielded.
 * - WorkbenchShellWaitLink/WorkbenchMcpShellWaitCommandItem/getWorkbenchMcpShellWaitCommandItem/readWorkbenchShellWaitShellId:
 *   draw a `shell_wait` as the yielded command it collects, with the wait's own timing and outcome.
 * - getWorkbenchShellWaitSummaryDisplay: an unnamed wait's summary, naming the shell it collects.
 * - WorkbenchShellWaitTarget/readWorkbenchShellWaitTarget: the shell a wait collects, from its loaded row or the command
 *   the wait names when that row is out of view; unnamed when nothing names it.
 * - readMcpTextContent: one MCP result content part's text.
 * - isWorkbenchFileRemoval/getWorkbenchFileRemovalChanges: present wb rm calls as file-change deletes.
 * - isUserStoppableWorkbenchMcpCall: a running wb call the user can stop from its own row.
 * - isWorkbenchMcpServer: whether an MCP server name is Workbench's own.
 */
import type { JsonValue, ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readWorkbenchDeferredCall } from "workbench-shared/workbench/mcp/mcp-server-settings";
import { readRenderedInput } from "workbench-shared/workbench/thread/tool-row-facts";
import type { NativeFileChange } from "./native-file-changes";
import {
  getWorkbenchShellAggregatedOutput,
  getWorkbenchShellInputSchema,
  WORKBENCH_SHELL_MCP_TOOL_NAME,
  WORKBENCH_SHELL_STOP_MCP_TOOL_NAME,
  WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME,
  WorkbenchShellResultSchema,
} from "workbench-shared/workbench/commands/workbench-shell-command";

import { CommandMatcher, runThreadCommandMatchers } from "./core";
import { collapseWhitespace } from "./helpers";
import { getCommandShellGroup } from "./shells";
import { getSkillMcpMatcherResult, matchSkillMcpCall, readSkillMcpCallOutcome, readSkillMcpInvocation } from "./skill-mcp";
import type { CommandShell, ThreadCommandSummaryDisplay } from "./types";
import { WORKBENCH_CLI_COMMAND_MATCHERS } from "./workbench-cli";
import {
  getWorkbenchCommandRoute,
  getUnknownGitArcCommandRoute,
  getWorkbenchCommandRouteSummaryDisplay,
  isWorkbenchCommandPresentationName,
  type WorkbenchCommandPresentationContext,
  type WorkbenchCommandRoute,
} from "./workbench-command-rendering";

interface WorkbenchMcpCommandInput {
  argumentsValue: JsonValue;
  context?: WorkbenchCommandPresentationContext;
  /** The call's item: with active skill matchers in context, an external call routes through the skill presenting it. */
  item?: McpToolCallItem;
  server: string;
  tool: string;
}

type McpToolCallItem = Extract<ThreadItem, { type: "mcpToolCall" }>;
type CommandExecutionItem = Extract<ThreadItem, { type: "commandExecution" }>;
export type WorkbenchMcpShellCommandItem = CommandExecutionItem & {
  expensive?: true;
  /** Time the expensive command waited for a slot, once its result records it. */
  queuedMs?: number;
  shell: CommandShell;
  workbenchShell: true;
  /** The call answers once the command has run this long, and the command runs on in the background. */
  yieldMs?: number;
  /** The finished row records that its call answered first; a running row learns that from live shell state. */
  yielded?: true;
};

/**
 * The yielded shell a `shell_wait` collects, and how that wait ended: with the shell's result, or yielded again (at its
 * own `timeoutMs` or a steer) while the shell runs on; null while it waits or when it failed.
 */
export interface WorkbenchShellWaitLink {
  ended: "collected" | "yielded" | null;
  shellItemId: string;
  /** Nothing names the collected command, so the wait reads as itself, naming the shell. */
  unnamed?: true;
}

/** A `shell_wait` drawn as the command it collects, with the wait's own timing and outcome. */
export type WorkbenchMcpShellWaitCommandItem = CommandExecutionItem & { shell: CommandShell; shellWait: WorkbenchShellWaitLink };

const ShellCallInputSchema = getWorkbenchShellInputSchema({ parallel: false, yields: true });

export function isWorkbenchMcpServer(server: string) {
  return server === "wb" || server === "wbex";
}

// Shell-family calls stop through the shell they run or collect, never by their own call.
const SHELL_FAMILY_TOOLS: ReadonlySet<string> = new Set([
  WORKBENCH_SHELL_MCP_TOOL_NAME, WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME, WORKBENCH_SHELL_STOP_MCP_TOOL_NAME,
]);

export function isUserStoppableWorkbenchMcpCall(item: McpToolCallItem) {
  return item.status === "inProgress" && isWorkbenchMcpServer(item.server) && !SHELL_FAMILY_TOOLS.has(item.tool);
}

/** Plain words stay bare; others are quoted the way `tokenizeCommand` reads them back. */
function quoteCliWord(word: string) {
  if (/^[^\s'"\\]+$/u.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  return `"${word.replace(/["\\]/gu, character => `\\${character}`)}"`;
}

/** A recorded wb CLI call's arguments as the command line that ran them. */
export function formatWorkbenchCliCommand(argv: readonly string[]) {
  return ["wb", ...argv.map(quoteCliWord)].join(" ");
}

/** One MCP result content part's text, or null when the part is not text. */
export function readMcpTextContent(value: JsonValue) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && value.type === "text"
    && typeof value.text === "string"
    ? value.text
    : null;
}

function inferWorkbenchShellFromCwd(cwd: string): CommandShell {
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(cwd)) return "pwsh";
  if (cwd.startsWith("/")) return "shell";
  return null;
}

export function getWorkbenchMcpShellCommandItem(
  item: McpToolCallItem,
  fallbackCwd = ".",
): WorkbenchMcpShellCommandItem | null {
  if (!isWorkbenchMcpServer(item.server) || item.tool !== "shell") return null;
  const input = ShellCallInputSchema.safeParse(item.arguments);
  if (!input.success) return null;
  const result = WorkbenchShellResultSchema.safeParse(item.result?.structuredContent);
  // A failure says why in its error, or (when the user stopped it) as plain result text.
  const failureText = item.status === "failed"
    ? item.error?.message || item.result?.content.flatMap(part => readMcpTextContent(part) ?? []).join("\n") || null
    : null;
  // An expired result left only the arguments, which still name the command.
  if (!result.success && item.status !== "inProgress" && !failureText && item.resultExpiredAt === undefined) return null;
  const requestedCwd = input.data.workdir;
  const cwd = result.success
    ? result.data.cwd
    : requestedCwd && (/^[A-Za-z]:[\\/]/u.test(requestedCwd) || requestedCwd.startsWith("/"))
      ? requestedCwd
      : fallbackCwd;

  return {
    aggregatedOutput: result.success
      ? getWorkbenchShellAggregatedOutput(result.data)
      : failureText,
    command: input.data.command,
    commandActions: [],
    cwd,
    durationMs: item.durationMs,
    exitCode: result.success ? result.data.exitCode : null,
    id: item.id,
    pluginId: item.pluginId,
    processId: null,
    scriptPath: null,
    shell: result.success
      ? result.data.shell ?? inferWorkbenchShellFromCwd(cwd)
      : inferWorkbenchShellFromCwd(cwd),
    source: "agent",
    status: item.status,
    type: "commandExecution",
    workbenchShell: true,
    ...(input.data.expensive ? { expensive: true as const } : {}),
    ...(result.success && result.data.queuedMs !== undefined ? { queuedMs: result.data.queuedMs } : {}),
    ...(input.data.yield_ms !== undefined ? { yieldMs: input.data.yield_ms } : {}),
    ...(readStructuredField(item, "shellId") ? { yielded: true as const } : {}),
    ...(item.resultExpiredAt !== undefined ? { resultExpiredAt: item.resultExpiredAt } : {}),
  };
}

/** One string field of an MCP call's structured result, which may be any JSON. */
function readStructuredField(item: McpToolCallItem, key: string) {
  const structured = item.result?.structuredContent;
  const value = structured !== null && typeof structured === "object" && !Array.isArray(structured) ? structured[key] : null;
  return typeof value === "string" && value ? value : null;
}

/** The shell id a wb `shell_wait` call collects; a yielded shell's id is its row's item id. */
export function readWorkbenchShellWaitShellId(item: ThreadItem) {
  if (item.type !== "mcpToolCall" || !isWorkbenchMcpServer(item.server) || item.tool !== WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME) return null;
  const args = item.arguments;
  const shellId = args !== null && typeof args === "object" && !Array.isArray(args) ? args.shellId : null;
  return typeof shellId === "string" && shellId ? shellId : null;
}

/** The `server/tool` a `shell_wait` row says it collected, as display input; null for waits on shells. */
function readWaitedCall(item: McpToolCallItem | undefined) {
  if (!item || item.tool !== WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME) return null;
  const call = readStructuredField(item, "call");
  return call ? { call } : null;
}

function readShellWaitEnd(item: McpToolCallItem): WorkbenchShellWaitLink["ended"] {
  if (item.status === "inProgress") return null;
  const kind = readStructuredField(item, "kind");
  if (kind === "timedOut" || kind === "interruptedBySteer") return "yielded";
  return WorkbenchShellResultSchema.safeParse(item.result?.structuredContent).success ? "collected" : null;
}

/**
 * The shell a `shell_wait` collects, as far as the wait can tell: its row when loaded, else the command it names; a null
 * command when nothing does, as on older transcripts or once the wait's result expired.
 */
export interface WorkbenchShellWaitTarget {
  command: string | null;
  cwd: string;
  id: string;
  shell: CommandShell;
}

/**
 * The loaded shell row says it all; out of view, the wait's own row names the command once finished, and the live
 * yielded shell while it waits. Null only for a call that is not a wait on a shell id.
 */
export function readWorkbenchShellWaitTarget(
  wait: McpToolCallItem,
  { fallbackCwd, liveCommand, shellRow }: { fallbackCwd: string; liveCommand: string | null | undefined; shellRow: McpToolCallItem | undefined },
): WorkbenchShellWaitTarget | null {
  const shellId = readWorkbenchShellWaitShellId(wait);
  if (!shellId || readStructuredField(wait, "call")) return null;
  const loaded = shellRow ? getWorkbenchMcpShellCommandItem(shellRow, fallbackCwd) : null;
  if (loaded) return loaded;
  const command = readStructuredField(wait, "command") ?? (liveCommand || null);
  const result = WorkbenchShellResultSchema.safeParse(wait.result?.structuredContent);
  const cwd = result.success ? result.data.cwd : fallbackCwd;
  return { command, cwd, id: shellId, shell: (result.success ? result.data.shell : null) ?? inferWorkbenchShellFromCwd(cwd) };
}

export function getWorkbenchMcpShellWaitCommandItem(
  wait: McpToolCallItem,
  shell: WorkbenchShellWaitTarget,
): WorkbenchMcpShellWaitCommandItem {
  const result = WorkbenchShellResultSchema.safeParse(wait.result?.structuredContent);
  const failureText = wait.status === "failed" && !result.success
    ? wait.error?.message || wait.result?.content.flatMap(part => readMcpTextContent(part) ?? []).join("\n") || null
    : null;
  return {
    aggregatedOutput: result.success ? getWorkbenchShellAggregatedOutput(result.data) : failureText ?? "",
    command: shell.command ?? "",
    commandActions: [],
    cwd: shell.cwd,
    durationMs: wait.durationMs,
    exitCode: result.success ? result.data.exitCode : null,
    id: wait.id,
    pluginId: wait.pluginId,
    processId: null,
    scriptPath: null,
    shell: shell.shell,
    shellWait: { ended: readShellWaitEnd(wait), shellItemId: shell.id, ...(shell.command === null ? { unnamed: true as const } : {}) },
    source: "agent",
    status: wait.status,
    type: "commandExecution",
    ...(wait.resultExpiredAt !== undefined ? { resultExpiredAt: wait.resultExpiredAt } : {}),
  };
}

/** An unnamed wait's own summary, naming the shell it collects; null when the wait reads as its command. */
export function getWorkbenchShellWaitSummaryDisplay(link: WorkbenchShellWaitLink | undefined): ThreadCommandSummaryDisplay | null {
  return link?.unnamed
    ? getWorkbenchMcpCommandDisplay({ argumentsValue: { shellId: link.shellItemId }, server: "wb", tool: WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME })
    : null;
}

export function isWorkbenchFileRemoval(item: ThreadItem): item is McpToolCallItem & { tool: "rm" } {
  return item.type === "mcpToolCall" && isWorkbenchMcpServer(item.server) && item.tool === "rm";
}

export function getWorkbenchFileRemovalChanges(item: ThreadItem): NativeFileChange[] {
  if (!isWorkbenchFileRemoval(item)) return [];
  const args = item.arguments;
  const paths = args !== null && typeof args === "object" && !Array.isArray(args) && Array.isArray(args.paths)
    ? args.paths.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
  return paths.map((path, sourceChangeIndex) => ({
    change: { path, kind: { type: "delete" }, diff: "" },
    sourceItemId: item.id, sourceChangeIndex, danger: item.status === "failed",
  }));
}

/** An active skill's presentation of an external call, as an ordinary summary route its draw mode then places. */
function getSkillMcpCommandRoute({ argumentsValue, context, item, server, tool }: WorkbenchMcpCommandInput): WorkbenchCommandRoute | null {
  const runtime = context?.skillMcpMatchers;
  if (!runtime || !item) return null;
  const invocation = readSkillMcpInvocation(server, tool, argumentsValue);
  if (!invocation) return null;
  const match = matchSkillMcpCall(runtime, { ...invocation, ...readSkillMcpCallOutcome(item) }, item);
  if (!match) return null;
  return {
    kind: "simple",
    rendering: { claimedBy: `skill-mcp:${match.skillPath}`, result: getSkillMcpMatcherResult(match, invocation) },
  };
}

/**
 * A recorded CLI call no tool route names reads as the shell row it replaced: a wb CLI matcher's summary, else the
 * command itself.
 */
function getWorkbenchCliCallRoute(cliArgv: readonly string[], context: WorkbenchCommandPresentationContext | undefined): WorkbenchCommandRoute {
  const command = formatWorkbenchCliCommand(cliArgv);
  const matched = runThreadCommandMatchers({
    command, commandActions: [], cwd: ".", cwdDisplay: null, projectRootPath: ".",
    shell: null, shellGroup: getCommandShellGroup(null), skillMcpMatchers: context?.skillMcpMatchers, unwrappedCommand: command,
  }, { commonMatchers: WORKBENCH_CLI_COMMAND_MATCHERS, shellMatchers: [] });
  if (matched) {
    return {
      kind: "simple",
      rendering: {
        claimedBy: matched.claimedBy ?? "workbench-cli.call",
        result: CommandMatcher.Result({
          detailRows: matched.detailRows, hideCommandCwd: matched.hideCommandCwd, hideCommandOutput: matched.hideCommandOutput,
          omitFromDisplay: matched.omitFromDisplay, ongoingSummaryParts: matched.ongoingSummaryParts, ownRow: matched.ownRow,
          remainingCommand: null, skillMcp: matched.skillMcp, stop: true, summaryParts: matched.summaryParts, summaryStats: matched.summaryStats,
        }),
      },
    };
  }
  const parts = [CommandMatcher.Code(collapseWhitespace(command), { clamp: true })];
  return {
    kind: "simple",
    rendering: {
      claimedBy: "workbench-cli.call",
      result: CommandMatcher.Result({
        ongoingSummaryParts: parts, remainingCommand: null, stop: true, summaryParts: parts, summaryStats: { otherCommands: 1 },
      }),
    },
  };
}

/** A templated call's arguments name only its file; the fields it rendered fill in the text it actually sent. */
function withRenderedInput(argumentsValue: JsonValue, rendered: { [field: string]: string } | null): JsonValue {
  if (!rendered || argumentsValue === null || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) return argumentsValue;
  return { ...rendered, ...argumentsValue };
}

export function getWorkbenchMcpCommandRoute(input: WorkbenchMcpCommandInput): WorkbenchCommandRoute | null {
  const { argumentsValue, context, item, server, tool } = input;
  const skill = getSkillMcpCommandRoute(input);
  if (skill) return skill;
  if (!isWorkbenchMcpServer(server)) return null;
  const rendered = readWaitedCall(item) ?? readRenderedInput(item?.result?.structuredContent);
  // `mcp_call` on server `wb` presents as the tool it ran.
  const deferred = readWorkbenchDeferredCall(tool, argumentsValue);
  if (deferred) {
    const route = getWorkbenchMcpCommandRoute({
      argumentsValue: withRenderedInput(deferred.arguments as JsonValue, rendered), context, server, tool: deferred.tool,
    });
    if (route) return route;
  }
  const route = isWorkbenchCommandPresentationName(tool)
    ? getWorkbenchCommandRoute(tool, withRenderedInput(argumentsValue, rendered), context)
    : /^git_(?:arc|plan)(?:_|$)/u.test(tool) ? getUnknownGitArcCommandRoute() : null;
  return route ?? (item?.cliArgv ? getWorkbenchCliCallRoute(item.cliArgv, context) : null);
}

export function shouldUseWorkbenchMcpSpecializedRenderer(
  route: WorkbenchCommandRoute | null,
  isFailure: boolean,
) {
  if (route?.kind !== "specialized") return false;
  return !isFailure
    || route.operation.kind === "gitArc"
    || route.operation.kind === "gitArcWait"
    || route.operation.kind === "threadTitle"
    || route.operation.kind === "threadStatus"
    || route.operation.kind === "mcpDownload"
    || route.operation.kind === "web"
    || route.operation.kind === "html";
}

export function getWorkbenchMcpCommandDisplay(input: WorkbenchMcpCommandInput): ThreadCommandSummaryDisplay | null {
  return getWorkbenchCommandRouteSummaryDisplay(getWorkbenchMcpCommandRoute(input));
}
