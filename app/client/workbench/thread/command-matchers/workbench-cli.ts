/*
 * Exports:
 * - WorkbenchMessageCommand/parseWorkbenchMessageCommand: parse global thread messages.
 * - WorkbenchSubagentCommand/WorkbenchSubagentCommandTarget/parseWorkbenchSubagentCommand: parse semantic subagent actions, create metadata, and ordered id/name targets.
 * - WorkbenchSubagentQueueCheckCommand/parseWorkbenchSubagentQueueCheckCommand: parse an exact read-only queue check.
 * - WorkbenchTaskTitleCommand/parseWorkbenchTaskTitleCommand/isWorkbenchTaskTitleSetMatcherClaim: parse task title actions and identify standalone title-set displays.
 * - WorkbenchTaskStatusCommand/parseWorkbenchTaskStatusCommand/isWorkbenchTaskStatusMatcherClaim: parse task completion actions and identify standalone successful displays.
 * - parseWorkbenchFeedbackCommand: parse one titled feedback report for its dedicated disclosure.
 * - parseWorkbenchVisCommand: parse vis file commands and markup tests for their vis item.
 * - parseWorkbenchTodoCommand: parse `wb todo` list, add and remove calls for their todo row.
 * - parseWorkbenchWebCommand/parseWorkbenchHtmlCommand: parse a `wb web` search or fetch, or a `wb html` outline, find or read, for
 *   their run steps.
 * - WorkbenchSubagentCommandAction: supported subagent command actions.
 * - WORKBENCH_CLI_COMMAND_MATCHERS: shell-neutral matchers for wb help requests (before any command's own matcher), toc, rm,
 *   feedback, vis, web, html, todo, mcp (external calls an active skill presents first), task, token, message, subagent, and reload
 *   commands.
 */
import type { CommandAction, JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { SkillMcpMatchers } from "workbench-shared/workbench/skills/SkillMcpMatcherRuntime";
import {
  WORKBENCH_FEEDBACK_TITLE_FALLBACK,
  type WorkbenchFeedbackCategory,
  type WorkbenchFeedbackChannel,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";

import { CommandMatcher } from "./core";
import { tokenizeCommand } from "./helpers";
import { getSkillMcpMatcherResult, matchSkillMcpCall, readSkillMcpInvocation } from "./skill-mcp";
import type { CommandMatcherDefinition } from "./types";
import {
  getWorkbenchCommandRendering, readWorkbenchHtmlOperation, readWorkbenchWebOperation, WORKBENCH_VIS_ACTIONS,
  type WorkbenchFeedbackOperation, type WorkbenchHtmlOperation, type WorkbenchTodoOperation, type WorkbenchVisOperation,
  type WorkbenchWebOperation,
} from "./workbench-command-rendering";

export type WorkbenchSubagentCommandAction = "create" | "list" | "profiles" | "settle" | "stop" | "wait";

export interface WorkbenchSubagentCommandTarget {
  kind: "id" | "name";
  value: string;
}

export interface WorkbenchSubagentCommand {
  action: WorkbenchSubagentCommandAction;
  message: string | null;
  name: string | null;
  profileId: string | null;
  targets: WorkbenchSubagentCommandTarget[];
  title: string | null;
  userVisibleSimpleVersion?: string;
}

export interface WorkbenchSubagentQueueCheckCommand {
  queue: string;
}

export interface WorkbenchMessageCommand {
  message: string;
  target: { kind: "name" | "parent" | "thread"; value: string | null };
}

export function parseWorkbenchFeedbackCommand(command: string): WorkbenchFeedbackOperation | null {
  const tokens = tokenizeCommand(command.trim());
  if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "") || tokens[1] !== "feedback" || tokens.includes("--help")) return null;
  const separator = tokens.indexOf("--", 2);
  const optionTokens = separator >= 0 ? tokens.slice(0, separator) : tokens;
  const flag = (name: string) => {
    const index = optionTokens.indexOf(name);
    return index >= 0 ? optionTokens[index + 1] ?? null : null;
  };
  const category = flag("--category");
  const channel = flag("--channel");
  const title = flag("--title")?.trim() || WORKBENCH_FEEDBACK_TITLE_FALLBACK;
  const report = separator >= 0 ? tokens.slice(separator + 1).join(" ").trim() : "";
  if (
    !category || !["bug", "waste", "confusion", "opportunity"].includes(category)
    || !channel || !["wb", "project"].includes(channel)
    || !report
  ) return null;
  return {
    category: category as WorkbenchFeedbackCategory,
    channel: channel as WorkbenchFeedbackChannel,
    report,
    title,
  };
}

export function parseWorkbenchVisCommand(command: string): WorkbenchVisOperation | null {
  const tokens = tokenizeCommand(command.trim());
  if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "") || tokens[1] !== "vis") return null;
  const action = tokens[2];
  const rest = tokens.slice(3);
  if (action === "test") {
    return rest.length === 2 && rest[0] === "--markup" && rest[1]?.trim()
      ? { action: "test", path: "component markup" } : null;
  }
  if (action === "match") {
    const tool = readFlagValue(command, "tool")?.trim();
    return tool ? { action: "match", path: tool } : null;
  }
  const projectAt = action === "start" ? rest.indexOf("--project") : -1;
  const paths = rest.filter((token, index) => token !== "--" && (projectAt < 0 || (index !== projectAt && index !== projectAt + 1)));
  const known = WORKBENCH_VIS_ACTIONS.find(candidate => candidate === action);
  return known && paths.length === 1 ? { action: known, path: paths[0]! } : null;
}

const VALUE_FLAGS = new Set(["--name", "--limit", "--section", "--format", "--offset"]);

/** `wb <group> <action> …` operands and `--section` values; other flags and their values drop. */
function parseGroupCommand(command: string, group: "html" | "web") {
  const tokens = tokenizeCommand(command.trim());
  if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "") || tokens[1] !== group || tokens.includes("--help")) return null;
  const operands: string[] = [];
  const sections: string[] = [];
  const rest = tokens.slice(3);
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (!token.startsWith("--")) { operands.push(token); continue; }
    if (!VALUE_FLAGS.has(token)) continue;
    if (token === "--section" && rest[index + 1]) sections.push(rest[index + 1]!);
    index += 1;
  }
  return { action: tokens[2] ?? "", operands, sections };
}

/** `wb web search <query>` or `wb web fetch <url>`. */
export function parseWorkbenchWebCommand(command: string): WorkbenchWebOperation | null {
  const parsed = parseGroupCommand(command, "web");
  if (!parsed) return null;
  return readWorkbenchWebOperation(parsed.action, parsed.action === "search" ? { query: parsed.operands.join(" ") } : { url: parsed.operands[0] ?? "" });
}

/** `wb html <outline|find|read> <path|url> [pattern]`. */
export function parseWorkbenchHtmlCommand(command: string): WorkbenchHtmlOperation | null {
  const parsed = parseGroupCommand(command, "html");
  if (!parsed) return null;
  const [target = "", ...pattern] = parsed.operands;
  return readWorkbenchHtmlOperation(parsed.action, { target, pattern: pattern.join(" "), sections: parsed.sections });
}

/** `wb todo [--required|--optional] [-- <text>]` lists or adds; `wb todo remove -- <id>...` removes. */
export function parseWorkbenchTodoCommand(command: string): WorkbenchTodoOperation | null {
  const tokens = tokenizeCommand(command.trim());
  if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "") || tokens[1] !== "todo" || tokens.includes("--help")) return null;
  const separator = tokens.indexOf("--", 2);
  const options = tokens.slice(2, separator >= 0 ? separator : undefined);
  const rest = separator >= 0 ? tokens.slice(separator + 1) : [];
  if (options[0] === "remove") {
    const ids = rest.map(Number);
    return options.length === 1 && ids.length && ids.every(id => Number.isInteger(id) && id > 0) ? { action: "remove", ids } : null;
  }
  if (options.some(option => option !== "--required" && option !== "--optional")) return null;
  const text = rest.join(" ").trim();
  return text ? { action: "add", required: options.includes("--required"), text } : options.length ? null : { action: "list" };
}

function todoRenderingArguments(operation: WorkbenchTodoOperation) {
  return operation.action === "add" ? { required: operation.required, text: operation.text }
    : operation.action === "remove" ? { ids: operation.ids } : {};
}

export type WorkbenchTaskTitleCommand =
  | { action: "get" }
  | { action: "set"; title: string };

export interface WorkbenchTaskStatusCommand {
  status: "blocked" | "completed";
}

function readPowerShellHereString(command: string, startIndex: number) {
  const opener = command.slice(startIndex, startIndex + 2);
  if (opener !== "@'" && opener !== '@"') return null;

  let contentStart = startIndex + opener.length;
  if (command.startsWith("\r\n", contentStart)) contentStart += 2;
  else if (command[contentStart] === "\n") contentStart += 1;
  else return null;

  const terminatorPattern = opener === "@'"
    ? /\r?\n'@(?=$|\s|[;&|"])/gu
    : /\r?\n"@(?=$|\s|[;&|"])/gu;
  terminatorPattern.lastIndex = contentStart;
  const terminator = terminatorPattern.exec(command);
  if (!terminator) return null;
  return {
    nextIndex: terminator.index + terminator[0].length,
    value: command.slice(contentStart, terminator.index),
  };
}

function readValue(command: string, startIndex: number) {
  const hereString = readPowerShellHereString(command, startIndex);
  if (hereString) return hereString;

  let index = startIndex;
  const quote = command[index] === "\"" || command[index] === "'" ? command[index++] : null;
  let value = "";

  while (index < command.length) {
    const character = command[index];
    if (quote) {
      if (character === quote) {
        if (command[index + 1] === quote) {
          value += quote;
          index += 2;
          continue;
        }
        return { nextIndex: index + 1, value };
      }
      if (character === "\\" && command[index + 1] === quote) {
        value += quote;
        index += 2;
        continue;
      }
    } else if (/\s|[;&|]/u.test(character)) {
      return { nextIndex: index, value };
    }
    value += character;
    index += 1;
  }

  return { nextIndex: index, value };
}

function readFlagValues(command: string, flag: string) {
  const pattern = new RegExp(`(?:^|\\s)--${flag}(?:\\s+|=)`, "gu");
  const values: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command))) {
    const result = readValue(command, match.index + match[0].length);
    if (result.value) values.push(result.value);
    pattern.lastIndex = Math.max(pattern.lastIndex, result.nextIndex);
  }
  return values;
}

function readFlagValue(command: string, flag: string) {
  return readFlagValues(command, flag)[0] ?? null;
}

/**
 * A `wb mcp call` an active skill presents. The command text is the whole invocation, so matchers see no outcome; a
 * malformed `--arguments-json` presents nothing.
 */
function readSkillMcpCommandCall(runtime: SkillMcpMatchers, server: string, tool: string, argumentsJson: string | null, keep: string | null) {
  let argumentsValue: JsonValue = {};
  if (argumentsJson) {
    try { argumentsValue = JSON.parse(argumentsJson) as JsonValue; }
    catch { return null; }
  }
  const invocation = readSkillMcpInvocation(server, tool, argumentsValue, keep);
  if (!invocation) return null;
  const match = matchSkillMcpCall(runtime, { ...invocation, error: null, result: null, status: null });
  return match ? getSkillMcpMatcherResult(match, invocation) : null;
}

function hasBooleanFlag(command: string, flag: string) {
  return new RegExp(`(?:^|\\s)--${flag}(?=\\s|$|[;&|])`, "u").test(command);
}

function readSubagentTargets(command: string) {
  const pattern = /(?:^|\s)--(id|name)(?:\s+|=)/gu;
  const targets: WorkbenchSubagentCommandTarget[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command))) {
    const result = readValue(command, match.index + match[0].length);
    if (result.value) {
      targets.push({
        kind: match[1] as WorkbenchSubagentCommandTarget["kind"],
        value: result.value,
      });
    }
    pattern.lastIndex = Math.max(pattern.lastIndex, result.nextIndex);
  }
  return targets;
}

function parseSingleWorkbenchSubagentCommand(command: string): WorkbenchSubagentCommand | null {
  const normalized = command.trim();
  const actionMatch = normalized.match(/^wb(?:\.cmd)?\s+subagent\s+(list|profiles|create|wait|stop|settle)\b/iu);
  if (!actionMatch) return null;
  const action = actionMatch[1].toLowerCase() as WorkbenchSubagentCommandAction;
  const userVisibleSimpleVersion = action === "create"
    ? readFlagValue(normalized, "user-visible-simple-version")
    : null;
  return {
    action,
    message: readFlagValue(normalized, "message"),
    name: action === "create" ? readFlagValue(normalized, "name") : null,
    profileId: readFlagValue(normalized, "profile"),
    targets: action === "settle" || action === "stop" || action === "wait"
      ? readSubagentTargets(normalized)
      : [],
    title: readFlagValue(normalized, "title"),
    ...(userVisibleSimpleVersion ? { userVisibleSimpleVersion } : {}),
  };
}

export function parseWorkbenchSubagentCommand(
  command: string,
  commandActions: readonly CommandAction[] = [],
): WorkbenchSubagentCommand | null {
  for (const action of commandActions) {
    const parsedAction = parseSingleWorkbenchSubagentCommand(action.command);
    if (parsedAction) {
      return parsedAction;
    }
  }
  return parseSingleWorkbenchSubagentCommand(command);
}

function parseSingleWorkbenchSubagentQueueCheckCommand(command: string): WorkbenchSubagentQueueCheckCommand | null {
  const tokens = tokenizeCommand(command.trim());
  if (tokens?.length !== 4
    || !/^wb(?:\.cmd)?$/iu.test(tokens[0]!)
    || tokens[1]?.toLocaleLowerCase() !== "subagent"
    || tokens[2]?.toLocaleLowerCase() !== "queue"
    || !tokens[3]
    || tokens[3].startsWith("-")) return null;
  return { queue: tokens[3] };
}

export function parseWorkbenchSubagentQueueCheckCommand(
  command: string,
  commandActions: readonly CommandAction[] = [],
): WorkbenchSubagentQueueCheckCommand | null {
  for (const action of commandActions) {
    const parsedAction = parseSingleWorkbenchSubagentQueueCheckCommand(action.command);
    if (parsedAction) return parsedAction;
  }
  return parseSingleWorkbenchSubagentQueueCheckCommand(command);
}

function parseSingleWorkbenchMessageCommand(command: string): WorkbenchMessageCommand | null {
  const normalized = command.trim();
  if (!/^wb(?:\.cmd)?\s+message\b/iu.test(normalized)) return null;
  const message = readFlagValue(normalized, "message");
  if (!message) return null;
  const name = readFlagValue(normalized, "name");
  const threadId = readFlagValue(normalized, "thread");
  const parent = hasBooleanFlag(normalized, "parent");
  if ([Boolean(name), Boolean(threadId), parent].filter(Boolean).length !== 1) return null;
  return {
    message,
    target: parent
      ? { kind: "parent", value: null }
      : name
        ? { kind: "name", value: name }
        : { kind: "thread", value: threadId },
  };
}

export function parseWorkbenchMessageCommand(
  command: string,
  commandActions: readonly CommandAction[] = [],
): WorkbenchMessageCommand | null {
  for (const action of commandActions) {
    const parsedAction = parseSingleWorkbenchMessageCommand(action.command);
    if (parsedAction) return parsedAction;
  }
  return parseSingleWorkbenchMessageCommand(command);
}

const THREAD_STATE_COMMAND = /^wb(?:\.cmd)?\s+thread\s+state(?:\s|$)/iu;

/** `wb thread state` titles and statuses render like the task commands they replaced; a mode switch takes precedence. */
function readThreadStateFlag(normalized: string, flag: "status" | "title") {
  if (!THREAD_STATE_COMMAND.test(normalized) || readFlagValue(normalized, "mode")) return null;
  if (flag === "title" && readFlagValue(normalized, "status")) return null;
  return readFlagValue(normalized, flag);
}

function parseSingleWorkbenchTaskTitleCommand(command: string): WorkbenchTaskTitleCommand | null {
  const normalized = command.trim();
  if (/^wb(?:\.cmd)?\s+task\s+get\s*$/iu.test(normalized)) return { action: "get" };
  const stateTitle = readThreadStateFlag(normalized, "title");
  if (stateTitle) return { action: "set", title: stateTitle };
  if (!/^wb(?:\.cmd)?\s+task\s+set(?:\s|$)/iu.test(normalized)) return null;
  const title = readFlagValue(normalized, "title");
  return title ? { action: "set", title } : null;
}

export function parseWorkbenchTaskTitleCommand(
  command: string,
  commandActions: readonly CommandAction[] = [],
): WorkbenchTaskTitleCommand | null {
  for (const action of commandActions) {
    const parsedAction = parseSingleWorkbenchTaskTitleCommand(action.command);
    if (parsedAction) return parsedAction;
  }
  return parseSingleWorkbenchTaskTitleCommand(command);
}

export function isWorkbenchTaskTitleSetMatcherClaim(claimedBy: string | null | undefined) {
  return claimedBy?.split(",").includes("workbench-cli.task-title-set") ?? false;
}

function parseSingleWorkbenchTaskStatusCommand(command: string): WorkbenchTaskStatusCommand | null {
  const normalized = command.trim();
  const stateStatus = readThreadStateFlag(normalized, "status")?.toLowerCase();
  if (stateStatus === "completed" || stateStatus === "blocked") return { status: stateStatus };
  const match = /^wb(?:\.cmd)?\s+task\s+(completed|blocked)\s*$/iu.exec(normalized);
  return match ? { status: match[1]!.toLowerCase() as WorkbenchTaskStatusCommand["status"] } : null;
}

export function parseWorkbenchTaskStatusCommand(
  command: string,
  commandActions: readonly CommandAction[] = [],
): WorkbenchTaskStatusCommand | null {
  for (const action of commandActions) {
    const parsedAction = parseSingleWorkbenchTaskStatusCommand(action.command);
    if (parsedAction) return parsedAction;
  }
  return parseSingleWorkbenchTaskStatusCommand(command);
}

export function isWorkbenchTaskStatusMatcherClaim(claimedBy: string | null | undefined) {
  return claimedBy?.split(",").includes("workbench-cli.task-status") ?? false;
}

function semanticMatcherResult(ongoing: string, completed: string) {
  return CommandMatcher.Result({
    ongoingSummaryParts: [CommandMatcher.Text(ongoing)],
    remainingCommand: null,
    stop: true,
    summaryParts: [CommandMatcher.Text(completed)],
  });
}

function hiddenCommandResult(ongoing: string, completed: string) {
  return CommandMatcher.Result({
    hideCommandCwd: true,
    hideCommandOutput: true,
    ongoingSummaryParts: [CommandMatcher.Text(ongoing)],
    remainingCommand: null,
    stop: true,
    summaryParts: [CommandMatcher.Text(completed)],
  });
}

function subagentCountLabel(count: number) {
  return count === 1 ? "subagent" : `${count} subagents`;
}

function renderSubagentCliFallback(command: WorkbenchSubagentCommand) {
  const countLabel = subagentCountLabel(command.targets.length);
  switch (command.action) {
    case "create": return semanticMatcherResult("Creating subagent", "Created subagent");
    case "settle": return semanticMatcherResult(`Settling ${countLabel}`, `Settled ${countLabel}`);
    case "stop": return semanticMatcherResult(`Stopping ${countLabel}`, `Stopped ${countLabel}`);
    case "wait": return semanticMatcherResult(`Waiting for ${countLabel}`, `Waited for ${countLabel}`);
    case "list":
    case "profiles":
      return getWorkbenchCommandRendering(`subagent_${command.action}`, {})?.result ?? null;
  }
}

/** The command a `wb … --help` asks about (the words before its first flag), or null when it asks for no help. */
function readWorkbenchHelpSubject(command: string) {
  const tokens = tokenizeCommand(command.trim());
  if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "")) return null;
  const separator = tokens.indexOf("--");
  const options = separator < 0 ? tokens : tokens.slice(0, separator);
  if (!options.includes("--help")) return null;
  const firstFlag = options.findIndex(token => token.startsWith("-"));
  return options.slice(0, firstFlag).join(" ");
}

export const WORKBENCH_CLI_COMMAND_MATCHERS: CommandMatcherDefinition[] = [
  // First, so no command's own matcher reads a help request as that command running.
  CommandMatcher({
    id: "workbench-cli.help",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const subject = readWorkbenchHelpSubject(stage.text);
      return subject ? CommandMatcher.Result({
        ongoingSummaryParts: [CommandMatcher.Text("Reading help for "), CommandMatcher.Code(subject)],
        remainingCommand: null,
        stop: true,
        summaryParts: [CommandMatcher.Text("Read help for "), CommandMatcher.Code(subject)],
        summaryStats: { readFiles: 1 },
      }) : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.skill",
    match: ({ knownSkills, stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const tokens = tokenizeCommand(stage.text.trim());
      if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "") || tokens[1]?.toLocaleLowerCase() !== "skill") return null;
      const operands = tokens.slice(2);
      const names = operands.filter(token => token !== "--locate");
      if (names.length !== 1) return null;
      return getWorkbenchCommandRendering("skill", {
        name: names[0]!, locate: names.length < operands.length,
      }, { knownSkills })?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.toc",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const normalized = stage.text.trim();
      const commandMatch = /^wb(?:\.cmd)?\s+toc(?:\s+|$)/iu.exec(normalized);
      if (!commandMatch) return null;
      const file = readValue(normalized, commandMatch[0].length).value;
      return file ? getWorkbenchCommandRendering("toc", { file })?.result ?? null : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.rm",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const tokens = tokenizeCommand(stage.text.trim());
      if (!tokens || !/^wb(?:\.cmd)?$/iu.test(tokens[0] ?? "") || tokens[1] !== "rm") return null;
      const separator = tokens.indexOf("--", 2);
      const paths = tokens.slice(2).filter((token, index) => (
        separator >= 0 && index + 2 > separator ? true : !token.startsWith("-")
      ));
      return paths.length ? getWorkbenchCommandRendering("rm", { paths })?.result ?? null : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.feedback",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const operation = parseWorkbenchFeedbackCommand(stage.text);
      return operation ? getWorkbenchCommandRendering("feedback", {
        category: operation.category,
        channel: operation.channel,
        report: operation.report,
        title: operation.title,
      })?.result ?? null : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.vis",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const operation = parseWorkbenchVisCommand(stage.text);
      return operation ? getWorkbenchCommandRendering(`vis_${operation.action}`, { path: operation.path })?.result ?? null : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.web",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const operation = parseWorkbenchWebCommand(stage.text);
      return operation ? getWorkbenchCommandRendering(`web_${operation.action}`, operation)?.result ?? null : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.html",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const operation = parseWorkbenchHtmlCommand(stage.text);
      return operation ? getWorkbenchCommandRendering(`html_${operation.action}`, operation)?.result ?? null : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.todo",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const operation = parseWorkbenchTodoCommand(stage.text);
      return operation
        ? getWorkbenchCommandRendering(operation.action === "remove" ? "todo_remove" : "todo", todoRenderingArguments(operation))?.result ?? null
        : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.network-request",
    match: ({ stage, summaryParts }) => summaryParts.length || !/^wb(?:\.cmd)?\s+network\s+request(?=\s|$)/iu.test(stage.text.trim())
      ? null
      : getWorkbenchCommandRendering("network_request", {})?.result ?? null,
  }),
  CommandMatcher({
    id: "workbench-cli.thread-summary",
    match: ({ stage, summaryParts }) => {
      const normalized = stage.text.trim();
      if (summaryParts.length || !/^wb(?:\.cmd)?\s+thread\s+summary(?=\s|$)/iu.test(normalized)) return null;
      const threadIds = [...normalized.matchAll(/--thread\s+(\S+)/gu)].map(match => match[1]!);
      return getWorkbenchCommandRendering("thread_summary", { threadIds })?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.mcp",
    match: ({ skillMcpMatchers, stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const normalized = stage.text.trim();
      const action = /^wb(?:\.cmd)?\s+mcp\s+(tools|request|call|authorize|connect|register|download|events|subscribe|unsubscribe|edit\s+subscription)(?=\s|$)/iu
        .exec(normalized)?.[1]?.toLowerCase().replace(/\s+/gu, "_");
      if (!action) return null;
      if (action === "authorize" || action === "connect" || action === "register" || action === "subscribe") {
        return getWorkbenchCommandRendering(`mcp_${action}`, {})?.result ?? null;
      }
      if (action === "events") {
        const server = readFlagValue(normalized, "server");
        return getWorkbenchCommandRendering("mcp_events", server ? { server } : {})?.result ?? null;
      }
      if (action === "unsubscribe") {
        const ids = [...normalized.matchAll(/--id\s+(\S+)/gu)].map(match => match[1]!);
        const server = readFlagValue(normalized, "server");
        return getWorkbenchCommandRendering("mcp_unsubscribe", { ...ids.length ? { ids } : {}, ...server ? { server } : {} })?.result ?? null;
      }
      if (action === "edit_subscription") {
        const id = readFlagValue(normalized, "id");
        const flagged = (flag: string) => new RegExp(`\\s--${flag}(?=\\s|=|$)`, "u").test(normalized);
        return getWorkbenchCommandRendering("mcp_edit_subscription", {
          ...id ? { id } : {},
          ...flagged("title") ? { title: true } : {},
          ...flagged("delivery-details") ? { deliveryDetails: readFlagValue(normalized, "delivery-details") ?? "" } : {},
          ...flagged("arguments-json") ? { arguments: true } : {},
          ...flagged("max-per-hour") ? { maxPerHour: true } : {},
          ...flagged("keep-awake") || flagged("no-keep-awake") ? { keepAwake: true } : {},
          ...flagged("filter") ? { filter: true } : {},
        })?.result ?? null;
      }
      if (action === "download") {
        const name = readFlagValue(normalized, "name");
        const server = readFlagValue(normalized, "server");
        const url = readFlagValue(normalized, "url");
        return getWorkbenchCommandRendering("mcp_download", {
          ...name ? { name } : {}, ...server ? { server } : {}, ...url ? { url } : {},
        })?.result ?? null;
      }
      const server = readFlagValue(normalized, "server");
      if (action === "tools") {
        const separator = normalized.indexOf(" -- ");
        const query = separator >= 0 ? normalized.slice(separator + 4).trim() : "";
        return getWorkbenchCommandRendering("mcp_tools", {
          ...query ? { query } : {}, ...server ? { server } : {},
          includeDisabled: hasBooleanFlag(normalized, "include-disabled"),
        })?.result ?? null;
      }
      const tool = readFlagValue(normalized, "tool");
      const skill = action === "call" && server && tool && skillMcpMatchers
        ? readSkillMcpCommandCall(skillMcpMatchers, server, tool, readFlagValue(normalized, "arguments-json"), readFlagValue(normalized, "keep"))
        : null;
      if (skill) return skill;
      return getWorkbenchCommandRendering(action === "call" ? "mcp_call" : "mcp_request", {
        ...server ? { server } : {}, ...tool ? { tool } : {},
      })?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.tokens",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length) return null;
      const normalized = stage.text.trim();
      if (/^wb(?:\.cmd)?\s+tokens\s+instructions(?:\s|$)/iu.test(normalized)) {
        return getWorkbenchCommandRendering("tokens_instructions", {})?.result ?? null;
      }
      if (/^wb(?:\.cmd)?\s+tokens\s+project(?:\s|$)/iu.test(normalized)) {
        return getWorkbenchCommandRendering("tokens_project", {})?.result ?? null;
      }
      if (/^wb(?:\.cmd)?\s+tokens\s+skill(?:\s|$)/iu.test(normalized)) {
        return getWorkbenchCommandRendering("tokens_skill", {})?.result ?? null;
      }
      if (/^wb(?:\.cmd)?\s+tokens(?:\s|$)/iu.test(normalized)) {
        return getWorkbenchCommandRendering("tokens", {})?.result ?? null;
      }
      return null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.task-status",
    match: ({ stage, summaryParts }) => {
      const command = parseSingleWorkbenchTaskStatusCommand(stage.text);
      if (summaryParts.length || !command) return null;
      return command.status === "completed"
        ? semanticMatcherResult("Marking task completed", "Task completed")
        : semanticMatcherResult("Marking task blocked", "Task blocked");
    },
  }),
  CommandMatcher({
    id: "workbench-cli.task-title-set",
    match: ({ stage, summaryParts }) => {
      const command = parseSingleWorkbenchTaskTitleCommand(stage.text);
      if (summaryParts.length || command?.action !== "set") return null;
      return getWorkbenchCommandRendering("task_set", { title: command.title })?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.task-title-get",
    match: ({ stage, summaryParts }) => {
      const command = parseSingleWorkbenchTaskTitleCommand(stage.text);
      if (summaryParts.length || command?.action !== "get") return null;
      return getWorkbenchCommandRendering("task_get", {})?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.thread-state",
    match: ({ stage, summaryParts }) => {
      const normalized = stage.text.trim();
      if (summaryParts.length || !THREAD_STATE_COMMAND.test(normalized)) return null;
      const files = ["proofs-json", "not-applicable"].some(flag => readFlagValue(normalized, flag));
      const documents = /(?:^|\s)--(?:process-document|clear-process-documents)(?:\s|=|$)/u.test(normalized);
      const mode = readFlagValue(normalized, "mode");
      return getWorkbenchCommandRendering("thread_state", {
        ...files ? { proofs: {} } : {}, ...documents ? { processDocuments: [] } : {}, ...mode ? { mode } : {},
      })?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.thread-refresh",
    match: ({ stage, summaryParts }) => {
      if (summaryParts.length || !/^wb(?:\.cmd)?\s+thread\s+refresh(?:\s|$)/iu.test(stage.text.trim())) return null;
      return getWorkbenchCommandRendering("thread_refresh", {})?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.reload",
    match: ({ stage }) => {
      const normalized = stage.text.trim();
      if (!/^wb(?:\.cmd)?\s+reload(?:\s|$)/iu.test(normalized)) return null;
      const selections = [...normalized.matchAll(/(?:^|\s)--([a-z][a-z0-9-]*:[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*(?:\+[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*)*)(?=\s|$)/gu)]
        .map((match) => match[1]);
      const label = /(?:^|\s)--hard(?:\s|$)/u.test(normalized)
        ? "Workbench process"
        : selections.length ? selections.join(", ") : "dirty Workbench scopes";
      return hiddenCommandResult(`Reloading ${label}`, `Reloaded ${label}`);
    },
  }),
  CommandMatcher({
    id: "workbench-cli.dirt",
    match: ({ stage, summaryParts }) => summaryParts.length || !/^wb(?:\.cmd)?\s+dirt(?:\s|$)/iu.test(stage.text.trim())
      ? null
      : hiddenCommandResult("Checking reload dirt", "Checked reload dirt"),
  }),
  CommandMatcher({
    id: "workbench-cli.message-wait",
    match: ({ stage, summaryParts }) => {
      const command = stage.text.trim();
      if (summaryParts.length || !/^wb(?:\.cmd)?\s+message\s+wait(?:\s|$)/iu.test(command)) return null;
      const names = readFlagValues(command, "name");
      const threadIds = readFlagValues(command, "thread");
      if (!names.length && !threadIds.length) return null;
      return getWorkbenchCommandRendering("message_wait", { names, threadIds })?.result ?? null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.message",
    match: ({ stage }) => {
      const command = parseWorkbenchMessageCommand(stage.text);
      if (!command) return null;
      const target = command.target.kind === "parent" ? "parent"
        : command.target.kind === "name" ? "subagent"
          : "thread";
      return semanticMatcherResult(`Messaging ${target}`, `Messaged ${target}`);
    },
  }),
  CommandMatcher({
    id: "workbench-cli.subagent-queue-check",
    match: ({ stage }) => {
      const command = parseSingleWorkbenchSubagentQueueCheckCommand(stage.text);
      return command
        ? getWorkbenchCommandRendering("subagent_queue", { queue: command.queue })?.result ?? null
        : null;
    },
  }),
  CommandMatcher({
    id: "workbench-cli.subagent",
    match: ({ stage }) => {
      const command = parseWorkbenchSubagentCommand(stage.text);
      if (!command) return null;
      return renderSubagentCliFallback(command);
    },
  }),
];
