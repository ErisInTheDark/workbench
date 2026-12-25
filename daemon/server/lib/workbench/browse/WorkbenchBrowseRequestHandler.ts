/*
 * Exports:
 * - default WorkbenchBrowseRequestHandler: execute typed Browse actions, BrowseMD scripts, sessions, streaming sequences, screenshots, DevTools recording summaries, and transcript recording for the daemon-owned Browse lifecycle.
 * - WorkbenchBrowseSerializedRunner: daemon-owned FIFO callback used to serialize command producers only.
 */
import fs from "node:fs/promises";
import { logProcess } from "workbench-shared/process/process-log";
import os from "node:os";
import path from "node:path";

import { normalizeRelativePath, safeResolveProjectPath } from "../../project-paths";
import type WorkbenchDatabaseController from "../../../database/WorkbenchDatabaseController";
import type {
  WorkbenchBrowseAgentAction,
  WorkbenchBrowseAgentResponse,
  WorkbenchBrowseAgentScriptRequest,
  WorkbenchBrowseAgentSequenceRequest,
  WorkbenchBrowseAgentSequenceProgressEvent,
  WorkbenchBrowseAgentSequenceResponse,
  WorkbenchBrowseCommandRequest,
  WorkbenchBrowseCommandResponse,
  WorkbenchBrowseResultEntryDetailKind,
  WorkbenchBrowseSessionControlRequest,
  WorkbenchBrowseSessionControlResponse,
  WorkbenchBrowseSessionListRequest,
  WorkbenchBrowseSessionListResponse,
  WorkbenchBrowseSessionMode,
} from "workbench-shared/types";
import WorkbenchBrowseSessionController from "./WorkbenchBrowseSessionController";
import BrowseBackgroundTasks, { BrowseRequestCapture } from "./BrowseBackgroundTasks";
import {
  normalizeWorkbenchBrowseAgentRequest,
  type WorkbenchBrowseAgentCommand,
} from "./actions/browse-action-registry";
import {
  compileWorkbenchBrowseMarkdown,
  tokenizeWorkbenchBrowseMarkdownLine,
  WorkbenchBrowseMarkdownParseError,
} from "./browse-markdown";
import { renderWorkbenchBrowseHelp } from "./browse-command-specs";
import { runBrowseRecording } from "./devtools/browse-recordings";
import WorkbenchBrowseDownloadMonitor from "./WorkbenchBrowseDownloadMonitor";
import WorkbenchBrowseRawCli from "./WorkbenchBrowseRawCli";
import WorkbenchBrowseRuntime, {
  type WorkbenchBrowseExecutionContext as WorkbenchBrowseProjectExecution,
} from "./WorkbenchBrowseRuntime";
import type { WorkbenchBrowseResultEvent, WorkbenchBrowseResultOrigin, WorkbenchBrowseResultSink } from "./browse-result-events";
import {
  createBrowseAgentSequenceProgressResponse,
  createBrowseAgentSequenceResponse,
  createBrowseCommandResponse,
} from "./browse-command-runtime";
import {
  getBrowseMarkdownAssignmentShapeError,
  getBrowseMarkdownHelperDisplay,
  getBrowseMarkdownWriteDisplay,
  isBrowseMarkdownFileCommand,
  parseBrowseMarkdownRedirections,
  resolveBrowseMarkdownWorkspacePath as resolveBrowseMarkdownWorkspaceRuntimePath,
  runBrowseMarkdownDownloadCommand as executeBrowseMarkdownDownloadCommand,
  runBrowseMarkdownFileCommand as executeBrowseMarkdownFileCommand,
  serializeBrowseMarkdownTokens,
} from "./browse-markdown-runtime";
import type { WorkbenchLocalCapabilitySettings } from "workbench-shared/types";

const DEFAULT_BROWSE_TIMEOUT_MS = 120_000;
const MAX_BROWSE_TIMEOUT_MS = 10 * 60_000;
const MAX_BROWSE_ARGS = 128;
const MAX_BROWSE_ARG_LENGTH = 16_384;
const MAX_BROWSE_STDIN_LENGTH = 2 * 1024 * 1024;
const MAX_BROWSE_MARKDOWN_SCRIPT_LENGTH = 2 * 1024 * 1024;
const MAX_BROWSE_MARKDOWN_COMMANDS = 50;
const MAX_BROWSE_MARKDOWN_VARIABLES = 64;
const MAX_BROWSE_MARKDOWN_VARIABLE_VALUE_LENGTH = 16_384;
const MAX_BROWSE_AGENT_SEQUENCE_ACTIONS = 50;
const BROWSE_SCREENSHOT_ASSET_THREAD_PATTERN = /^[A-Za-z0-9_-]+$/u;
const BROWSE_SCREENSHOT_DATA_URL_PATTERN = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([a-z0-9+/=\s]+)$/iu;
const BROWSE_SCREENSHOT_BASE64_PATTERN = /^[a-z0-9+/=\s]+$/iu;
const BROWSE_MARKDOWN_FILE_NAME_PATTERN = /^[A-Za-z0-9_.-]+\.browsemd$/u;
const BROWSE_MARKDOWN_VARIABLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const BROWSE_MARKDOWN_VARIABLE_REFERENCE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/u;

export type WorkbenchBrowseSerializedRunner = <TValue>(task: () => Promise<TValue>) => Promise<TValue>;

interface WorkbenchBrowseExecutionContext {
  background: BrowseBackgroundTasks;
  /** The request's end-of-request screenshot, shared by every copy of this context. */
  capture: BrowseRequestCapture;
  /** Screenshots of this request reach the model without a transcript image card. */
  hiddenScreenshots: boolean;
  persistScreenshot: (threadId: string, image: ScreenshotImagePayload) => Promise<string>;
  publicThreadId: (nativeThreadId: string) => Promise<string>;
  rawCli: WorkbenchBrowseRawCli;
  results: WorkbenchBrowseResultSink;
  runtime: WorkbenchBrowseRuntime;
  sessions: WorkbenchBrowseSessionController;
  signal: AbortSignal;
}
const browseCommandResponse = createBrowseCommandResponse;
const browseAgentSequenceResponse = createBrowseAgentSequenceResponse;
const browseAgentSequenceProgressResponse = createBrowseAgentSequenceProgressResponse;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizePositiveInteger(value: unknown, fallback: number, maximum: number) {
  const numericValue = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return fallback;
  }

  return Math.min(Math.trunc(numericValue), maximum);
}

function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeBrowseArgs(value: unknown) {
  if (!Array.isArray(value) || value.length > MAX_BROWSE_ARGS) {
    return null;
  }

  const args: string[] = [];
  for (const arg of value) {
    if (typeof arg !== "string" || arg.includes("\0") || arg.length > MAX_BROWSE_ARG_LENGTH) {
      return null;
    }
    args.push(arg);
  }
  return args;
}

function normalizeThreadId(value: unknown) {
  const threadId = normalizeString(value);
  return threadId && BROWSE_SCREENSHOT_ASSET_THREAD_PATTERN.test(threadId) ? threadId : "";
}

function normalizeBrowseRequest(value: unknown): WorkbenchBrowseCommandRequest | null {
  if (!isRecord(value)) {
    return null;
  }

  const args = normalizeBrowseArgs(value.args);
  if (!args) {
    return null;
  }

  const stdin = typeof value.stdin === "string" ? value.stdin : null;
  if (stdin !== null && stdin.length > MAX_BROWSE_STDIN_LENGTH) {
    return null;
  }

  const threadId = normalizeThreadId(value.threadId);
  if (!threadId) {
    return null;
  }

  return {
    args,
    cwd: normalizeString(value.cwd) || null,
    projectId: normalizeString(value.projectId) || null,
    stdin,
    threadId,
    timeoutMs: normalizePositiveInteger(value.timeoutMs, DEFAULT_BROWSE_TIMEOUT_MS, MAX_BROWSE_TIMEOUT_MS),
  };
}

function normalizeMode(value: unknown): WorkbenchBrowseSessionMode | null {
  return value === "headed" || value === "headless" ? value : null;
}

function normalizeBrowseMarkdownVariables(value: unknown) {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }

  const entries = Object.entries(value);
  if (entries.length > MAX_BROWSE_MARKDOWN_VARIABLES) {
    return null;
  }

  const variables: Record<string, string> = {};
  for (const [name, variableValue] of entries) {
    if (!BROWSE_MARKDOWN_VARIABLE_PATTERN.test(name)
      || typeof variableValue !== "string"
      || variableValue.includes("\0")
      || variableValue.length > MAX_BROWSE_MARKDOWN_VARIABLE_VALUE_LENGTH) {
      return null;
    }
    variables[name] = variableValue;
  }
  return variables;
}

function normalizeBrowseMarkdownRequest(value: Record<string, unknown>): WorkbenchBrowseAgentScriptRequest | null {
  const threadId = normalizeThreadId(value.threadId);
  const cwd = normalizeString(value.cwd);
  if (!threadId || !cwd) {
    return null;
  }

  const script = typeof value.script === "string" ? value.script : null;
  const scriptPath = typeof value.scriptPath === "string" ? normalizeString(value.scriptPath) : null;
  const commands = Array.isArray(value.commands)
    && value.commands.length > 0
    && value.commands.length <= MAX_BROWSE_MARKDOWN_COMMANDS
    && value.commands.every((command) => typeof command === "string" && command.length <= MAX_BROWSE_MARKDOWN_SCRIPT_LENGTH)
      ? value.commands as string[]
      : null;
  if ((script ? 1 : 0) + (scriptPath ? 1 : 0) + (commands ? 1 : 0) !== 1) {
    return null;
  }
  if ((script !== null && script.length > MAX_BROWSE_MARKDOWN_SCRIPT_LENGTH)
    || (commands && commands.reduce((length, command) => length + command.length, 0) > MAX_BROWSE_MARKDOWN_SCRIPT_LENGTH)) {
    return null;
  }
  const vars = normalizeBrowseMarkdownVariables(value.vars);
  if (value.vars !== undefined && value.vars !== null && !vars) {
    return null;
  }

  const base = {
    cwd,
    ...(value.hiddenScreenshots === true ? { hiddenScreenshots: true } : {}),
    mode: normalizeMode(value.mode),
    session: normalizeString(value.session) || null,
    streamProgress: value.streamProgress === true,
    summary: normalizeString(value.summary) || null,
    stopOnError: value.stopOnError === false ? false : true,
    threadId,
    timeoutMs: normalizePositiveInteger(value.timeoutMs, DEFAULT_BROWSE_TIMEOUT_MS, MAX_BROWSE_TIMEOUT_MS),
    vars,
  };

  if (commands) return { ...base, commands };
  return script !== null ? { ...base, script } : { ...base, scriptPath: scriptPath ?? "" };
}

function normalizeBrowseMarkdownFileName(value: string) {
  const normalizedPath = value.replace(/\\/gu, "/").replace(/^\/+/u, "").trim();
  if (!normalizedPath || normalizedPath.includes("/") || normalizedPath === "." || normalizedPath === ".." || normalizedPath.includes("..")) {
    return null;
  }
  const fileName = normalizedPath.endsWith(".browsemd") ? normalizedPath : `${normalizedPath}.browsemd`;
  return BROWSE_MARKDOWN_FILE_NAME_PATTERN.test(fileName) ? fileName : null;
}

interface BrowseMarkdownRuntimeContext {
  cwd: string;
  downloadMonitor: WorkbenchBrowseDownloadMonitor;
  execution: WorkbenchBrowseExecutionContext;
  projectExecution: WorkbenchBrowseProjectExecution;
  signal: AbortSignal;
  scriptRequest: WorkbenchBrowseAgentScriptRequest;
  variables: Map<string, string>;
  workspaceRootPaths: string[];
}

interface BrowseMarkdownCommandResult extends WorkbenchBrowseCommandResponse {
  browseResultAction?: string | null;
  browseResultDetail?: {
    detailKind: WorkbenchBrowseResultEntryDetailKind | null;
    detailLabel: string | null;
    detailText: string | null;
  } | null;
  outputRedirected?: boolean;
}

interface BrowseMarkdownStatement {
  commandIndex?: number;
  kind: "command" | "javascript";
  lineNumber: number;
  text: string;
}

function normalizeBrowseMarkdownIncludeName(value: string) {
  const normalizedPath = value.replace(/\\/gu, "/").replace(/^\/+/u, "").trim();
  if (!normalizedPath || normalizedPath === "." || normalizedPath.includes("..")) {
    return null;
  }
  return normalizedPath.endsWith(".browsemd") ? normalizedPath : `${normalizedPath}.browsemd`;
}

async function readBrowseMarkdownSource(
  request: WorkbenchBrowseAgentScriptRequest,
  projectExecution: WorkbenchBrowseProjectExecution,
) {
  if (request.commands !== undefined) {
    return {
      baseDirectoryPath: projectExecution.cwd,
      commandScripts: request.commands,
      workspaceRootPaths: projectExecution.workspaceRootPaths,
    };
  }
  if (request.scriptPath === undefined) {
    return {
      baseDirectoryPath: projectExecution.cwd,
      commandScripts: [request.script],
      workspaceRootPaths: projectExecution.workspaceRootPaths,
    };
  }

  const fileName = normalizeBrowseMarkdownFileName(request.scriptPath);
  if (!fileName) {
    throw new Error("BrowseMD scriptPath must name a .browsemd file directly inside .workbench/browse.");
  }

  const scriptsDirectoryPath = path.join(projectExecution.owningRootPath, ".workbench", "browse");
  const scriptFilePath = safeResolveProjectPath(scriptsDirectoryPath, fileName);
  const script = await fs.readFile(scriptFilePath, "utf8");
  if (script.length > MAX_BROWSE_MARKDOWN_SCRIPT_LENGTH) {
    throw new Error("BrowseMD script file is too large.");
  }
  return {
    baseDirectoryPath: path.dirname(scriptFilePath),
    commandScripts: [script],
    workspaceRootPaths: projectExecution.workspaceRootPaths,
  };
}

function isPathInside(parentPath: string, childPath: string) {
  const relativePath = path.relative(parentPath, childPath);
  return !relativePath || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

async function resolveBrowseMarkdownIncludePath(
  projectExecution: WorkbenchBrowseProjectExecution,
  currentBaseDirectoryPath: string,
  includeTarget: string,
) {
  const target = includeTarget.trim();
  if (target.startsWith("~/")) {
    const includeName = normalizeBrowseMarkdownIncludeName(target.slice(2));
    if (!includeName) {
      throw new Error(`Invalid BrowseMD include target: ${includeTarget}`);
    }
    return path.join(os.homedir(), ".workbench", "browse", includeName);
  }

  const projectMatch = /^([^:]+):(.+)$/u.exec(target);
  if (projectMatch) {
    const rootName = projectMatch[1]?.trim() ?? "";
    const includeName = normalizeBrowseMarkdownIncludeName(projectMatch[2] ?? "");
    const root = projectExecution.workspaceRoots.find((candidate) => candidate.id === rootName || candidate.name === rootName);
    if (!root || !includeName) {
      throw new Error(`BrowseMD include target ${includeTarget} does not match a root in the current workspace.`);
    }
    return path.join(root.rootPath, ".workbench", "browse", includeName);
  }

  const includeName = normalizeBrowseMarkdownIncludeName(target);
  if (!includeName) {
    throw new Error(`Invalid BrowseMD include target: ${includeTarget}`);
  }
  if (target.startsWith(".") || target.includes("/")) {
    const includePath = path.resolve(currentBaseDirectoryPath, includeName);
    if (!projectExecution.workspaceRootPaths.some((rootPath) => isPathInside(rootPath, includePath))) {
      throw new Error(`BrowseMD include ${includeTarget} resolved outside the current workspace.`);
    }
    return includePath;
  }

  return path.join(projectExecution.owningRootPath, ".workbench", "browse", includeName);
}

async function expandBrowseMarkdownIncludes(
  projectExecution: WorkbenchBrowseProjectExecution,
  script: string,
  baseDirectoryPath: string,
  stack: string[] = [],
) {
  const outputLines: string[] = [];
  const lines = script.replace(/\r\n?/gu, "\n").split("\n");
  for (const [index, line] of lines.entries()) {
    const includeMatch = line.trim().match(/^@include\s+(.+)$/u);
    if (!includeMatch) {
      outputLines.push(line);
      continue;
    }

    const includePath = await resolveBrowseMarkdownIncludePath(projectExecution, baseDirectoryPath, includeMatch[1] ?? "");
    const includeKey = normalizeRelativePath(path.resolve(includePath));
    if (stack.includes(includeKey)) {
      throw new Error(`BrowseMD include cycle detected at ${includeKey}.`);
    }
    let includeScript: string;
    try {
      includeScript = await fs.readFile(includePath, "utf8");
    } catch (error) {
      throw new Error(`Unable to read BrowseMD include on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    outputLines.push(await expandBrowseMarkdownIncludes(projectExecution, includeScript, path.dirname(includePath), [...stack, includeKey]));
  }
  return outputLines.join("\n");
}

function readBrowseMarkdownStatements(script: string, commandIndex?: number) {
  const statements: BrowseMarkdownStatement[] = [];
  const lines = script.replace(/\r\n?/gu, "\n").split("\n");
  let fenceStartLine: number | null = null;
  let fenceLines: string[] = [];
  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (fenceStartLine !== null) {
      fenceLines.push(line);
      if (/^```+\s*$/u.test(line.trim())) {
        statements.push({
          ...(commandIndex === undefined ? {} : { commandIndex }),
          kind: "javascript",
          lineNumber: fenceStartLine,
          text: fenceLines.join("\n"),
        });
        fenceStartLine = null;
        fenceLines = [];
      }
      continue;
    }

    if (/^```+\s*(?:js|javascript|init-js|init-javascript)\s*$/iu.test(line.trim())) {
      fenceStartLine = lineNumber;
      fenceLines = [line];
      continue;
    }

    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine === "---" || trimmedLine.startsWith("# ") || trimmedLine.startsWith("## ") || trimmedLine.startsWith("### ") || trimmedLine.startsWith("// ")) {
      continue;
    }
    statements.push({
      ...(commandIndex === undefined ? {} : { commandIndex }),
      kind: "command",
      lineNumber,
      text: line,
    });
  }

  if (fenceStartLine !== null) {
    throw new Error(`BrowseMD line ${fenceStartLine}: Unclosed fenced code block.`);
  }
  return statements;
}

function splitBrowseMarkdownPipeline(line: string) {
  return splitBrowseMarkdownOutsideQuotes(line, "|").map((segment) => segment.trim()).filter(Boolean);
}

function splitBrowseMarkdownOutsideQuotes(line: string, separator: string) {
  const segments: string[] = [];
  let segment = "";
  let quote: string | null = null;
  let escaped = false;
  for (const character of line) {
    if (escaped) {
      segment += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      segment += character;
      escaped = true;
      continue;
    }
    if (quote) {
      segment += character;
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === "\"" || character === "`") {
      segment += character;
      quote = character;
      continue;
    }
    if (character === separator) {
      segments.push(segment);
      segment = "";
      continue;
    }
    segment += character;
  }
  segments.push(segment);
  return segments;
}

function expandBrowseMarkdownVariables(line: string, variables: ReadonlyMap<string, string>) {
  let output = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? "";
    if (character === "\\" && line[index + 1] === "$") {
      output += "$";
      index += 1;
      continue;
    }
    if (character !== "$") {
      output += character;
      continue;
    }

    const reference = readBrowseMarkdownVariableReference(line, index);
    if (!reference) {
      output += character;
      continue;
    }
    output += variables.get(reference.name) ?? "";
    index = reference.endIndex - 1;
  }
  return output;
}

function readBrowseMarkdownVariableReference(line: string, startIndex: number) {
  if (line[startIndex + 1] === "{") {
    const closingIndex = line.indexOf("}", startIndex + 2);
    if (closingIndex < 0) {
      return null;
    }
    const name = line.slice(startIndex + 2, closingIndex);
    return BROWSE_MARKDOWN_VARIABLE_REFERENCE_NAME_PATTERN.test(name)
      ? { endIndex: closingIndex + 1, name }
      : null;
  }

  const match = line.slice(startIndex + 1).match(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/u);
  const name = match?.[0] ?? "";
  return name ? { endIndex: startIndex + 1 + name.length, name } : null;
}

function parseBrowseMarkdownAssignment(line: string) {
  const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=\$\(([\s\S]*)\)$/u);
  return match ? { command: match[2]?.trim() ?? "", name: match[1] ?? "" } : null;
}

function setBrowseMarkdownVariable(variables: Map<string, string>, name: string, stdout: string) {
  const value = stdout.replace(/\r?\n$/u, "");
  variables.set(name, value);

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }

  for (const [fieldName, fieldValue] of Object.entries(parsed)) {
    if (!BROWSE_MARKDOWN_VARIABLE_PATTERN.test(fieldName)) {
      continue;
    }
    const stringValue = stringifyBrowseMarkdownVariableField(fieldValue);
    if (stringValue !== null) {
      variables.set(`${name}.${fieldName}`, stringValue);
    }
  }
}

function stringifyBrowseMarkdownVariableField(value: unknown) {
  if (value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

async function runBrowseMarkdownBrowseCommand(
  context: BrowseMarkdownRuntimeContext,
  line: string,
  actionIndex: number,
  lineNumber: number,
): Promise<BrowseMarkdownCommandResult> {
  const sequence = compileWorkbenchBrowseMarkdown(line, {
    cwd: context.scriptRequest.cwd,
    lineNumberOffset: lineNumber - 1,
    mode: context.scriptRequest.mode ?? null,
    session: context.scriptRequest.session ?? null,
    streamProgress: false,
    summary: null,
    stopOnError: true,
    threadId: context.scriptRequest.threadId,
    timeoutMs: context.scriptRequest.timeoutMs ?? null,
  });
  if (sequence.actions.length !== 1) {
    return {
      durationMs: 0,
      error: "BrowseMD pipeline segments must compile to exactly one Browse command.",
      exitCode: 1,
      ok: false,
      stderr: "BrowseMD pipeline segments must compile to exactly one Browse command.\n",
      stdout: "",
    };
  }
  return await runBrowseAgentCommand(context.execution, sequence.actions[0] as WorkbenchBrowseAgentAction, {
    actionIndex,
    projectExecution: context.projectExecution,
  });
}

async function runBrowseMarkdownPipeline(
  context: BrowseMarkdownRuntimeContext,
  line: string,
  actionIndex: number,
  lineNumber: number,
) {
  const expandedLine = expandBrowseMarkdownVariables(line, context.variables);
  const segments = splitBrowseMarkdownPipeline(expandedLine)
    .map((segment) => parseBrowseMarkdownRedirections(tokenizeWorkbenchBrowseMarkdownLine(segment, lineNumber)));
  let stdin = "";
  let finalResult: BrowseMarkdownCommandResult = { durationMs: 0, exitCode: 0, ok: true, stderr: "", stdout: "" };
  for (const [segmentIndex, { append, commandTokens, inputPath, outputPath }] of segments.entries()) {
    if (inputPath) {
      stdin = await fs.readFile(resolveBrowseMarkdownWorkspaceRuntimePath(context, inputPath), "utf8");
    }
    const executableTokens = commandTokens[0]?.toLowerCase() === "browse" ? commandTokens.slice(1) : commandTokens;
    const command = executableTokens[0]?.toLowerCase() ?? "";
    const args = executableTokens.slice(1);
    if (command === "wait" && args[0]?.toLowerCase() === "download") {
      finalResult = {
        ...await executeBrowseMarkdownDownloadCommand(context, args),
        browseResultAction: "Wait for download",
        browseResultDetail: {
          detailKind: "text",
          detailLabel: null,
          detailText: "download",
        },
      };
    } else if (isBrowseMarkdownFileCommand(command)) {
      const display = getBrowseMarkdownHelperDisplay(command, args);
      finalResult = {
        ...await executeBrowseMarkdownFileCommand(context, command, args, stdin),
        browseResultAction: display.action,
        browseResultDetail: {
          detailKind: display.detailText ? "text" : null,
          detailLabel: null,
          detailText: display.detailText,
        },
      };
    } else {
      try {
        finalResult = await runBrowseMarkdownBrowseCommand(context, serializeBrowseMarkdownTokens(executableTokens), actionIndex, lineNumber);
      } catch (error) {
        if (segmentIndex > 0 && error instanceof WorkbenchBrowseMarkdownParseError && /Unsupported BrowseMD command/u.test(error.message)) {
          throw new Error(`${error.message} BrowseMD pipes split on unquoted |; quote arguments containing |.`, { cause: error });
        }
        throw error;
      }
    }
    if (!finalResult.ok) {
      return finalResult;
    }
    stdin = finalResult.stdout;
    if (segmentIndex === segments.length - 1 && outputPath) {
      const resolvedOutputPath = resolveBrowseMarkdownWorkspaceRuntimePath(context, outputPath);
      await fs.mkdir(path.dirname(resolvedOutputPath), { recursive: true });
      if (append) {
        await fs.appendFile(resolvedOutputPath, finalResult.stdout);
      } else {
        await fs.writeFile(resolvedOutputPath, finalResult.stdout);
      }
      const display = getBrowseMarkdownWriteDisplay(outputPath, append);
      finalResult = {
        ...finalResult,
        browseResultAction: display.action,
        browseResultDetail: {
          detailKind: "text",
          detailLabel: null,
          detailText: display.detailText,
        },
        outputRedirected: true,
        stdout: "",
      };
    }
  }
  return finalResult;
}

function getBrowseMarkdownStatementLabel(statement: BrowseMarkdownStatement) {
  const line = `line ${statement.lineNumber}`;
  return statement.commandIndex === undefined
    ? `BrowseMD ${line}`
    : `BrowseMD command ${statement.commandIndex + 1}, ${line}`;
}

async function runBrowseMarkdownRequest(execution: WorkbenchBrowseExecutionContext, scriptRequest: WorkbenchBrowseAgentScriptRequest): Promise<WorkbenchBrowseCommandResponse> {
  const origin = await execution.results.captureOrigin(scriptRequest.threadId);
  execution.signal.throwIfAborted();
  const startedAt = Date.now();
  const projectExecution = await execution.runtime.resolveExecutionContext({
    cwd: scriptRequest.cwd,
    projectId: null,
    threadId: scriptRequest.threadId,
  });
  const source = await readBrowseMarkdownSource(scriptRequest, projectExecution);
  const scripts = await Promise.all(source.commandScripts.map(async (commandScript) =>
    await expandBrowseMarkdownIncludes(projectExecution, commandScript, source.baseDirectoryPath)));
  if (scripts.reduce((length, script) => length + script.length, 0) > MAX_BROWSE_MARKDOWN_SCRIPT_LENGTH) {
    throw new Error("BrowseMD script is too large after includes.");
  }
  const indexedCommands = "commands" in scriptRequest;
  const statements = scripts.flatMap((script, commandIndex) =>
    readBrowseMarkdownStatements(script, indexedCommands ? commandIndex : undefined));
  if (!statements.length) {
    throw new Error("BrowseMD script did not contain any commands.");
  }
  if (statements.length > MAX_BROWSE_AGENT_SEQUENCE_ACTIONS) {
    throw new Error(`BrowseMD scripts can include at most ${MAX_BROWSE_AGENT_SEQUENCE_ACTIONS} commands after includes.`);
  }

  const downloadMonitor = new WorkbenchBrowseDownloadMonitor({
    cwd: scriptRequest.cwd,
    timeoutMs: scriptRequest.timeoutMs ?? DEFAULT_BROWSE_TIMEOUT_MS,
    workspaceRootPaths: source.workspaceRootPaths,
  });
  await downloadMonitor.initialize();

  const context: BrowseMarkdownRuntimeContext = {
    cwd: scriptRequest.cwd,
    downloadMonitor,
    execution,
    projectExecution,
    signal: execution.signal,
    scriptRequest,
    variables: new Map(Object.entries(scriptRequest.vars ?? {})),
    workspaceRootPaths: source.workspaceRootPaths,
  };
  let stdout = "";
  let stderr = "";
  for (const [index, statement] of statements.entries()) {
    const label = getBrowseMarkdownStatementLabel(statement);
    let assignment: ReturnType<typeof parseBrowseMarkdownAssignment>;
    let result: BrowseMarkdownCommandResult;
    try {
      const assignmentShapeError = statement.kind === "command" ? getBrowseMarkdownAssignmentShapeError(statement.text) : null;
      if (assignmentShapeError) throw new Error(assignmentShapeError);
      assignment = statement.kind === "command" ? parseBrowseMarkdownAssignment(statement.text) : null;
      result = statement.kind === "javascript"
        ? await runBrowseMarkdownBrowseCommand(context, statement.text, index, statement.lineNumber)
        : assignment
          ? await runBrowseMarkdownPipeline(context, assignment.command, index, statement.lineNumber)
          : await runBrowseMarkdownPipeline(context, statement.text, index, statement.lineNumber);
    } catch (error) {
      return {
        durationMs: Date.now() - startedAt,
        error: `${label}: ${error instanceof Error ? error.message : String(error)}`,
        exitCode: 1,
        ok: false,
        stderr,
        stdout,
      };
    }
    execution.signal.throwIfAborted();
    stderr += result.stderr;
    if (result.browseResultAction) {
      execution.results.record(createAutomaticBrowseResult({
        action: result.browseResultAction,
        actionIndex: index,
        assetUrl: null,
        detailOverride: result.browseResultDetail,
        result,
        session: scriptRequest.session ?? null,
        threadId: scriptRequest.threadId,
      }), origin);
    }
    if (!result.ok) {
      return {
        durationMs: Date.now() - startedAt,
        error: `${label}: ${result.error ?? "command failed."}`,
        exitCode: result.exitCode ?? 1,
        ok: false,
        stderr,
        stdout,
      };
    }
    if (assignment) {
      if (!BROWSE_MARKDOWN_VARIABLE_PATTERN.test(assignment.name)) {
        return {
          durationMs: Date.now() - startedAt,
          error: `${label}: Invalid BrowseMD variable name: ${assignment.name}`,
          exitCode: 1,
          ok: false,
          stderr,
          stdout,
        };
      }
      setBrowseMarkdownVariable(context.variables, assignment.name, result.stdout);
    } else if (!result.outputRedirected) {
      stdout += result.stdout && !result.stdout.endsWith("\n") ? `${result.stdout}\n` : result.stdout;
    }
  }
  return {
    durationMs: Date.now() - startedAt,
    exitCode: 0,
    ok: true,
    stderr,
    stdout,
  };
}

function hasBrowseFlag(args: readonly string[], flag: string) {
  return args.some((arg) => arg === flag);
}

function hasBrowseHelpFlag(args: readonly string[]) {
  return args.some((arg) => arg === "--help" || arg === "-h");
}

function getUnsupportedBrowseHelpError() {
  return "Browse endpoint help mode is not supported. Use the /browse skill instructions as the Workbench Browse contract.";
}

function getRawBrowseArgsError(args: readonly string[]) {
  const command = args[0]?.toLowerCase() ?? "";
  if (hasBrowseHelpFlag(args)) {
    return getUnsupportedBrowseHelpError();
  }
  if (command === "snapshot" && args.some((arg, index) => index > 0 && arg.toLowerCase() === "compact")) {
    return "Raw Browse args use CLI flags: use `snapshot --compact`. BrowseMD scripts also support `snapshot --compact`; bare `snapshot compact` is only kept as a BrowseMD compatibility alias.";
  }
  return null;
}

function normalizeScreenshotDeliveryArgs(args: readonly string[]) {
  if (args[0] !== "screenshot") {
    throw new Error("Screenshots can only be captured through the browse screenshot command.");
  }
  if (hasBrowseFlag(args, "--path") || hasBrowseFlag(args, "-p")) {
    throw new Error("Workbench Browse screenshots are delivered into the thread and do not allow --path.");
  }
  return hasBrowseFlag(args, "--base64")
    ? [...args]
    : [...args, "--base64"];
}

async function runBrowseCommand(
  execution: WorkbenchBrowseExecutionContext,
  request: WorkbenchBrowseCommandRequest,
  typedCommand?: WorkbenchBrowseAgentCommand,
  projectExecution?: WorkbenchBrowseProjectExecution,
): Promise<WorkbenchBrowseCommandResponse> {
  if (!typedCommand) return await execution.rawCli.run(request, execution.signal);
  if (!projectExecution) throw new Error("Typed Browse execution requires a resolved project context.");
  return await execution.runtime.run(typedCommand, projectExecution, execution.signal);
}

interface ScreenshotImagePayload {
  mimeType: string;
  payload: string;
}

interface StoredScreenshotAsset {
  assetUrl: string;
}

function parseScreenshotBase64(stdout: string): ScreenshotImagePayload {
  const parsed = JSON.parse(stdout) as unknown;
  if (!isRecord(parsed) || typeof parsed.base64 !== "string") {
    throw new Error("Browse screenshot output did not contain a base64 image payload.");
  }
  const base64 = parsed.base64.trim();
  const dataUrlMatch = BROWSE_SCREENSHOT_DATA_URL_PATTERN.exec(base64);
  if (dataUrlMatch) {
    const [, mimeType, payload] = dataUrlMatch;
    return { mimeType, payload };
  }
  if (!BROWSE_SCREENSHOT_BASE64_PATTERN.test(base64)) {
    throw new Error("Browse screenshot output was not valid base64 image data.");
  }
  return { mimeType: "image/png", payload: base64 };
}

function createScreenshotDataUrl(image: ScreenshotImagePayload) {
  return `data:${image.mimeType};base64,${image.payload.replace(/\s+/gu, "")}`;
}

function extensionForScreenshotMimeType(mimeType: string) {
  switch (mimeType.toLowerCase()) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return null;
  }
}

async function writeScreenshotTranscriptAsset(threadId: string, image: ScreenshotImagePayload, assets: Pick<WorkbenchDatabaseController, "writeTranscriptAsset">) {
  const extension = extensionForScreenshotMimeType(image.mimeType);
  if (!extension) {
    throw new Error(`Unsupported screenshot image type: ${image.mimeType}.`);
  }

  const bytes = Buffer.from(image.payload.replace(/\s+/gu, ""), "base64");
  if (!bytes.length) {
    throw new Error("Browse screenshot output was empty.");
  }

  return (await assets.writeTranscriptAsset({
    threadId, bytes, mimeType: extension === "jpg" ? "image/jpeg" : `image/${extension}`,
  })).assetUrl;
}

async function captureBrowseSessionScreenshotAsset(
  execution: WorkbenchBrowseExecutionContext,
  request: WorkbenchBrowseCommandRequest,
  projectExecution: WorkbenchBrowseProjectExecution,
): Promise<StoredScreenshotAsset | null> {
  const sessionIndex = request.args.findIndex((arg) => arg === "--session");
  const session = sessionIndex >= 0 ? request.args[sessionIndex + 1] : "";
  if (!session) {
    return null;
  }

  const normalized = normalizeWorkbenchBrowseAgentRequest({
    action: "screenshot",
    cwd: request.cwd ?? null,
    projectId: request.projectId ?? null,
    session,
    threadId: request.threadId,
    timeoutMs: request.timeoutMs ?? null,
  });
  if (!normalized.ok || normalized.command.action === "cleanup" || normalized.command.action === "forget") {
    return null;
  }
  const screenshotRequest = {
    args: ["screenshot", "--base64", "--session", session],
    cwd: request.cwd ?? null,
    projectId: request.projectId ?? null,
    threadId: request.threadId,
    timeoutMs: request.timeoutMs ?? null,
  };
  const screenshotResult = await runBrowseCommand(execution, screenshotRequest, normalized.command, projectExecution);
  execution.signal.throwIfAborted();
  if (!screenshotResult.ok) {
    throw new Error("Automatic Browse screenshot capture failed.");
  }

  const image = parseScreenshotBase64(screenshotResult.stdout);
  return {
    assetUrl: await execution.persistScreenshot(request.threadId, image),
  };
}

async function runBrowseCommandAndMaybeDeliverScreenshot(
  execution: WorkbenchBrowseExecutionContext,
  payload: WorkbenchBrowseCommandRequest,
  typedCommand?: WorkbenchBrowseAgentCommand,
  projectExecution?: WorkbenchBrowseProjectExecution,
  origin?: WorkbenchBrowseResultOrigin | null,
) {
  const shouldDeliver = payload.args[0] === "screenshot";
  const screenshotOrigin = shouldDeliver && origin === undefined
    ? await execution.results.captureOrigin(payload.threadId) : origin;
  execution.signal.throwIfAborted();
  const commandPayload = shouldDeliver
    ? { ...payload, args: normalizeScreenshotDeliveryArgs(payload.args) }
    : payload;
  const result = await runBrowseCommand(execution, commandPayload, typedCommand, projectExecution);
  execution.signal.throwIfAborted();
  if (!shouldDeliver || !result.ok) {
    return result;
  }

  const image = parseScreenshotBase64(result.stdout);
  const assetUrl = await execution.persistScreenshot(payload.threadId, image);
  execution.signal.throwIfAborted();
  const delivery = await execution.results.deliverScreenshot(payload.threadId, createScreenshotDataUrl(image), screenshotOrigin, { hidden: execution.hiddenScreenshots });
  const deliveryFields = delivery.kind === "injected"
    ? { injected: true, injectionAcceptedAt: delivery.acceptedAt, injectionTurnId: delivery.turnId }
    : delivery.kind === "steered" ? { steered: true, steerTurnId: delivery.turnId } : {};
  return {
    ...result,
    assetUrl,
    stdout: JSON.stringify({
      screenshot: "captured",
      // The stored transcript image, so callers such as vis can show it with their own entry.
      assetUrl,
      ...(delivery.kind === "turnEnded" ? { delivered: false, reason: "Its turn ended before the screenshot could reach it." } : deliveryFields),
    }, null, 2),
    ...deliveryFields,
  };
}

function shouldAutoCaptureScreenshot(action: WorkbenchBrowseAgentAction["action"]) {
  return action === "open"
    || action === "click"
    || action === "cursor"
    || action === "fill"
    || action === "type"
    || action === "key"
    || action === "mouseClick"
    || action === "mouseDrag"
    || action === "mouseHover"
    || action === "mouseScroll"
    || action === "select"
    || action === "wait"
    || action === "back"
    || action === "eval"
    || action === "forward"
    || action === "highlight"
    || action === "reload"
    || action === "viewport";
}

function truncateBrowseResultDetail(value: string) {
  const trimmedValue = value.trim();
  return trimmedValue.length > 4000 ? `${trimmedValue.slice(0, 3997)}...` : trimmedValue;
}

function getBrowseResultDetail(result: WorkbenchBrowseAgentResponse) {
  if (!result.ok) {
    return {
      detailKind: "error",
      detailLabel: result.error ? "Error" : "stderr",
      detailText: truncateBrowseResultDetail(result.error || result.stderr || "Browse command failed."),
    } as const;
  }

  if (result.stdout.trim()) {
    return {
      detailKind: "result",
      detailLabel: "stdout",
      detailText: truncateBrowseResultDetail(result.stdout),
    } as const;
  }

  if (result.stderr.trim()) {
    return {
      detailKind: "text",
      detailLabel: "stderr",
      detailText: truncateBrowseResultDetail(result.stderr),
    } as const;
  }

  return {
    detailKind: null,
    detailLabel: null,
    detailText: null,
  };
}

interface BrowseResultDetailInput {
  detailKind: WorkbenchBrowseResultEntryDetailKind | null;
  detailLabel: string | null;
  detailText: string | null;
}

function createAutomaticBrowseResult(
  {
    action,
    actionIndex,
    result,
    session,
    threadId,
    assetUrl,
    detailOverride,
  }: {
    action: WorkbenchBrowseAgentAction["action"] | (string & {});
    actionIndex: number;
    result: WorkbenchBrowseAgentResponse;
    session: string | null;
    threadId: string;
    assetUrl: string | null;
    detailOverride?: BrowseResultDetailInput | null;
  },
): WorkbenchBrowseResultEvent {
  const detail = result.ok && detailOverride ? detailOverride : getBrowseResultDetail(result);
  return {
    action,
    actionIndex,
    assetUrl,
    detailKind: detail.detailKind,
    detailLabel: detail.detailLabel,
    detailText: detail.detailText,
    durationMs: result.durationMs,
    session,
    state: result.ok ? "completed" : "failed",
    threadId,
  };
}

async function runBrowseAgentCommand(
  execution: WorkbenchBrowseExecutionContext,
  payload: WorkbenchBrowseAgentAction,
  {
    actionIndex = 0,
    projectExecution,
  }: {
    actionIndex?: number;
    projectExecution?: WorkbenchBrowseProjectExecution;
  } = {},
): Promise<WorkbenchBrowseAgentResponse> {
  const startedAt = Date.now();
  if (payload.action === "help") {
    return {
      action: "help",
      durationMs: Date.now() - startedAt,
      exitCode: 0,
      ok: true,
      stderr: "",
      stdout: renderWorkbenchBrowseHelp(payload.topic ?? undefined),
    };
  }
  if (payload.action === "sessions") {
    const listResponse = await execution.sessions.listSessions({
      cwd: payload.cwd ?? null,
      includeRuntime: payload.includeRuntime,
      projectId: payload.projectId ?? null,
      threadId: null,
      timeoutMs: payload.timeoutMs ?? null,
    }, execution.signal);
    return {
      action: "sessions",
      durationMs: Date.now() - startedAt,
      exitCode: 0,
      ok: true,
      stderr: "",
      stdout: JSON.stringify(listResponse, null, 2),
    };
  }

  const normalized = normalizeWorkbenchBrowseAgentRequest(payload);
  if (normalized.ok === false) {
    return {
      durationMs: Date.now() - startedAt,
      error: normalized.error,
      exitCode: null,
      ok: false,
      stderr: "",
      stdout: "",
    };
  }

  if (normalized.command.action === "cleanup") {
    void startedAt;
    return await execution.sessions.cleanupThreadSessions(normalized.command, execution.signal);
  }

  const origin = await execution.results.captureOrigin(normalized.command.action === "forget"
    ? normalized.command.threadId : normalized.command.commandRequest.threadId);
  execution.signal.throwIfAborted();
  if (normalized.command.action === "forget") {
    const command = normalized.command;
    const result = await execution.sessions.forgetPersistentSession(command, execution.signal);
    execution.signal.throwIfAborted();
    execution.results.record(createAutomaticBrowseResult({
      action: "forget",
      actionIndex,
      assetUrl: null,
      result,
      session: command.session,
      threadId: command.threadId,
    }), origin);
    return result;
  }

  const command = normalized.command;
  const executionContext = projectExecution ?? await execution.runtime.resolveExecutionContext(command.commandRequest);
  execution.signal.throwIfAborted();
  const sessionFacts = (session: string) => ({
    cwd: executionContext.cwd,
    mode: command.runtimeRequest.kind === "open" || command.runtimeRequest.kind === "command" ? command.runtimeRequest.mode : null,
    name: session,
    projectId: executionContext.projectId,
    projectRootPath: executionContext.projectRootPath,
    threadId: command.commandRequest.threadId,
  });
  const admission = command.runtimeRequest.kind === "open" && command.session
    ? await execution.sessions.admitOpen(sessionFacts(command.session), execution.signal)
    : null;
  if (admission && !admission.admitted) {
    return {
      action: command.action,
      args: command.commandRequest.args,
      durationMs: Date.now() - startedAt,
      error: admission.error,
      exitCode: 1,
      ok: false,
      session: command.session ?? undefined,
      stderr: "",
      stdout: "",
    };
  }
  // A screenshot restores the device metrics it started with when it ends, undoing a viewport set meanwhile.
  if (command.session) await execution.background.settled(command.session);
  execution.signal.throwIfAborted();
  const result = await runBrowseRecording(
    command,
    { cwd: executionContext.cwd, signal: execution.signal, workspaceRootPaths: executionContext.workspaceRootPaths },
    async (prepared) => await runBrowseCommandAndMaybeDeliverScreenshot(execution, prepared.commandRequest, prepared, executionContext, origin),
  );
  const recordResult = (assetUrl: string | null) => {
    if (execution.signal.aborted) return;
    execution.results.record(createAutomaticBrowseResult({
      action: command.action,
      actionIndex,
      assetUrl: assetUrl ?? result.assetUrl ?? null,
      result,
      session: command.session ?? null,
      threadId: command.commandRequest.threadId,
    }), origin);
  };
  if (result.ok && command.session && shouldAutoCaptureScreenshot(command.action)) {
    execution.capture.defer({
      session: command.session,
      take: () => captureBrowseSessionScreenshotAsset(execution, command.commandRequest, executionContext)
        .then((screenshot) => recordResult(screenshot?.assetUrl ?? null))
        .catch((error: unknown) => {
          if (error !== execution.signal.reason) {
            logProcess({ source: "BROWSE", subject: "screenshot capture", status: "failed", error });
          }
          recordResult(null);
        }),
      skip: () => recordResult(null),
    });
  } else {
    recordResult(null);
  }
  if (result.ok && command.session) {
    if (command.action === "stop") {
      await execution.sessions.forgetSession(command.session);
    } else {
      await execution.sessions.rememberSession(sessionFacts(command.session));
    }
  }

  return {
    ...result,
    ...(result.ok && admission?.admitted && admission.warning ? { stdout: `${admission.warning}\n${result.stdout}` } : {}),
    action: command.action,
    args: command.commandRequest.args,
    session: command.session ?? undefined,
  };
}

async function runBrowseAgentCommandSequence(
  execution: WorkbenchBrowseExecutionContext,
  payload: WorkbenchBrowseAgentSequenceRequest,
  {
    emitProgress,
  }: {
    emitProgress?: (event: WorkbenchBrowseAgentSequenceProgressEvent) => void;
  } = {},
): Promise<WorkbenchBrowseAgentSequenceResponse> {
  const startedAt = Date.now();
  const stopOnError = payload.stopOnError !== false;
  const results: WorkbenchBrowseAgentResponse[] = [];
  let stoppedAtIndex: number | null = null;

  emitProgress?.({
    startedAt,
    summary: payload.summary?.trim() || null,
    totalActions: payload.actions.length,
    type: "browse-sequence-start",
  });

  for (const [index, action] of payload.actions.entries()) {
    emitProgress?.({
      action: action.action,
      index,
      session: "session" in action ? action.session ?? null : null,
      startedAt: Date.now(),
      type: "browse-action-start",
    });
    if (execution.signal.aborted) {
      throw execution.signal.reason;
    }
    const result = await runBrowseAgentCommand(execution, action, { actionIndex: index });
    results.push(result);
    emitProgress?.({
      action: result.action ?? action.action,
      index,
      result,
      type: "browse-action-complete",
    });
    if (!result.ok && stopOnError) {
      stoppedAtIndex = index;
      break;
    }
  }

  const ok = results.length === payload.actions.length && results.every((result) => result.ok);
  const sequenceResponse = {
    durationMs: Date.now() - startedAt,
    error: ok ? undefined : results.find((result) => !result.ok)?.error ?? "A Browse action failed.",
    ok,
    results,
    stoppedAtIndex,
  };
  emitProgress?.({
    ...sequenceResponse,
    type: "browse-sequence-complete",
  });
  return sequenceResponse;
}

export default class WorkbenchBrowseRequestHandler {
  private readonly background = new BrowseBackgroundTasks();
  private readonly assetWrites = new Set<Promise<string>>();
  private readonly rawCli: WorkbenchBrowseRawCli;
  private readonly results: WorkbenchBrowseResultSink;
  private readonly runtime: WorkbenchBrowseRuntime;
  private readonly sessions: WorkbenchBrowseSessionController;

  constructor(
    results: WorkbenchBrowseResultSink,
    runtime: WorkbenchBrowseRuntime,
    stores: Pick<ConstructorParameters<typeof WorkbenchBrowseSessionController>[0], "profileStore" | "registry"> & {
      profileStore: ConstructorParameters<typeof WorkbenchBrowseRawCli>[1];
    },
    private readonly publicThreadId: (nativeThreadId: string) => Promise<string> = async (threadId) => threadId,
    private readonly readLocalCapabilities: () => Promise<WorkbenchLocalCapabilitySettings> = async () => ({ browseRawCommandsEnabled: false }),
    private readonly assets?: Pick<WorkbenchDatabaseController, "writeTranscriptAsset">,
  ) {
    this.results = results;
    this.runtime = runtime;
    this.rawCli = new WorkbenchBrowseRawCli(runtime, stores.profileStore);
    this.sessions = new WorkbenchBrowseSessionController({ runtime, ...stores });
  }

  async handle(body: Buffer, signal: AbortSignal, runSerializedCommands: WorkbenchBrowseSerializedRunner) {
    const startedAt = Date.now();
    const capture = new BrowseRequestCapture();
    const runSerialized: WorkbenchBrowseSerializedRunner = async (task) => await runSerializedCommands(async () => {
      try { return await task(); }
      finally { capture.flush(this.background, signal); }
    });
    const execution: WorkbenchBrowseExecutionContext = {
      background: this.background,
      capture,
      hiddenScreenshots: false,
      persistScreenshot: async (threadId, image) => {
        signal.throwIfAborted();
        if (!this.assets) throw new Error("Browse screenshot storage is not configured.");
        const write = writeScreenshotTranscriptAsset(threadId, image, this.assets);
        this.assetWrites.add(write);
        try { return await write; }
        finally { this.assetWrites.delete(write); }
      },
      publicThreadId: this.publicThreadId,
      rawCli: this.rawCli,
      results: this.results,
      runtime: this.runtime,
      sessions: this.sessions,
      signal,
    };
    try {
    const requestBody = (() => {
      try {
        return JSON.parse(body.toString("utf8")) as unknown;
      } catch {
        return null;
      }
    })();
    if (isRecord(requestBody) && ("commands" in requestBody || "script" in requestBody || "scriptPath" in requestBody)) {
      const scriptRequest = normalizeBrowseMarkdownRequest(requestBody);
      if (!scriptRequest) {
        return browseCommandResponse({
          durationMs: Date.now() - startedAt,
          exitCode: null,
          error: "A valid BrowseMD request requires exactly one of commands, script, or scriptPath, plus cwd and threadId.",
          ok: false,
          stderr: "",
          stdout: "",
        }, { status: 400 });
      }

      try {
        const scriptExecution = { ...execution, hiddenScreenshots: scriptRequest.hiddenScreenshots === true };
        return browseCommandResponse(await runSerialized(async () => await runBrowseMarkdownRequest(scriptExecution, scriptRequest)));
      } catch (error) {
        return browseCommandResponse({
          durationMs: Date.now() - startedAt,
          exitCode: null,
          error: error instanceof Error ? error.message : "Unable to compile BrowseMD script.",
          ok: false,
          stderr: "",
          stdout: "",
        }, { status: 400 });
      }
    }

    if (isRecord(requestBody) && Array.isArray(requestBody.actions)) {
      if (requestBody.actions.length > MAX_BROWSE_AGENT_SEQUENCE_ACTIONS) {
        return browseAgentSequenceResponse({
          durationMs: Date.now() - startedAt,
          error: `Browse action sequences can include at most ${MAX_BROWSE_AGENT_SEQUENCE_ACTIONS} actions.`,
          ok: false,
          results: [],
          stoppedAtIndex: null,
        }, { status: 400 });
      }

      const sequenceRequest = {
        actions: requestBody.actions as WorkbenchBrowseAgentAction[],
        streamProgress: requestBody.streamProgress === true,
        summary: normalizeString(requestBody.summary) || null,
        stopOnError: requestBody.stopOnError === false ? false : true,
      } satisfies WorkbenchBrowseAgentSequenceRequest;
      if (sequenceRequest.streamProgress) {
        return browseAgentSequenceProgressResponse(async (emitProgress) => {
          await runSerialized(async () => {
            await runBrowseAgentCommandSequence(execution, sequenceRequest, { emitProgress });
          });
        });
      }

      return browseAgentSequenceResponse(await runSerialized(async () => await runBrowseAgentCommandSequence(execution, sequenceRequest)));
    }

    if (Array.isArray(requestBody)) {
      if (requestBody.length > MAX_BROWSE_AGENT_SEQUENCE_ACTIONS) {
        return browseAgentSequenceResponse({
          durationMs: Date.now() - startedAt,
          error: `Browse action sequences can include at most ${MAX_BROWSE_AGENT_SEQUENCE_ACTIONS} actions.`,
          ok: false,
          results: [],
          stoppedAtIndex: null,
        }, { status: 400 });
      }

      return browseAgentSequenceResponse(await runSerialized(async () => await runBrowseAgentCommandSequence(execution, {
        actions: requestBody as WorkbenchBrowseAgentAction[],
        streamProgress: false,
        stopOnError: true,
      })));
    }

    if (isRecord(requestBody) && typeof requestBody.action === "string") {
      return browseCommandResponse(await runSerialized(async () => await runBrowseAgentCommand(execution, requestBody as unknown as WorkbenchBrowseAgentAction)));
    }

    const payload = normalizeBrowseRequest(requestBody);
    if (!payload) {
      return browseCommandResponse({
        durationMs: Date.now() - startedAt,
        error: "A valid browse command request is required.",
        exitCode: null,
        ok: false,
        stderr: "",
        stdout: "",
      }, { status: 400 });
    }

    const rawArgsError = getRawBrowseArgsError(payload.args);
    if (rawArgsError) {
      return browseCommandResponse({
        durationMs: Date.now() - startedAt,
        error: rawArgsError,
        exitCode: null,
        ok: false,
        stderr: "",
        stdout: "",
      }, { status: 400 });
    }

    const localCapabilities = await this.readLocalCapabilities();
    if (!localCapabilities.browseRawCommandsEnabled) {
      return browseCommandResponse({
        disabled: true,
        durationMs: Date.now() - startedAt,
        error: "Raw Browse CLI-args passthrough is disabled. Use typed Browse API actions, or ask the user to enable raw Browse commands in Workbench Settings before sending raw args.",
        exitCode: null,
        ok: false,
        stderr: "",
        stdout: "",
      }, { status: 403 });
    }

      return browseCommandResponse(await runSerialized(async () => await runBrowseCommandAndMaybeDeliverScreenshot(execution, payload)));
    } catch (error) {
      return browseCommandResponse({
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "Unable to run browse command.",
        exitCode: null,
        ok: false,
        stderr: "",
        stdout: "",
      }, { status: 400 });
    }
  }

  async stopSettledThreadSessions(settled: (threadId: string) => Promise<boolean | null>, signal?: AbortSignal) {
    await this.sessions.stopSettledThreadSessions(settled, signal);
  }

  async waitForIdle() {
    await this.background.idle();
    await Promise.allSettled([...this.assetWrites]);
  }

  async listSessions(request: WorkbenchBrowseSessionListRequest, signal?: AbortSignal): Promise<WorkbenchBrowseSessionListResponse> {
    return await this.sessions.listSessions(request, signal);
  }

  async controlSession(request: WorkbenchBrowseSessionControlRequest, signal?: AbortSignal): Promise<WorkbenchBrowseSessionControlResponse> {
    return request.action === "forget"
      ? await this.sessions.stopSession({ ...request, action: "forget" }, signal)
      : await this.sessions.stopSession(request, signal);
  }
}
