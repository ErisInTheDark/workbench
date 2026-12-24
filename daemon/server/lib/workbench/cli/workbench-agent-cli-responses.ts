/*
 * Exports:
 * - WorkbenchAgentCliAdaptedResponse: semantic stdout, stderr, exit status and optional typed MCP facts.
 * - adaptWorkbenchAgentCliResponse: convert known server envelopes into command-oriented output; a `tool-result` envelope
 *   (`{ text, structuredContent?, rowFacts? }`) prints its text and carries its result to MCP and its row facts to the transcript, as
 *   subagent identities in any answer and a templated request's rendered input are.
 * - WorkbenchToolCallResult/toWorkbenchToolCallResult: one adapted answer as the tool result its MCP call and its recorded CLI call
 *   share: real structured content for the caller, row facts in `_meta` for the transcript.
 * - failedWorkbenchToolCallResult: the result of a call that ended with only a reason.
 */
import type { WorkbenchAgentCliRequest } from "./workbench-agent-cli-commands.ts";
import { renderGitArcResponse } from "./git-arc-output";
import { renderSubagentListOutput, renderSubagentSettleOutput, type SubagentLanes } from "../subagent/subagent-output";
import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import { createGitArcOperationRejected, formatGitArcFailureReceipt, GitArcFailureEnvelopeSchema } from "workbench-shared/workbench/git/git-arc-failures";
import type { GitArcMcpResult } from "workbench-shared/workbench/git/git-arc-mcp-result";
import { SUBAGENT_IDENTITIES_KEY } from "workbench-shared/workbench/thread/subagent-identity";
import { RENDERED_INPUT_ROW_FACT, withToolRowFacts, type ToolRowFacts } from "workbench-shared/workbench/thread/tool-row-facts";
import { z } from "workbench-shared/schema";

/** JSON answers up to this size print indented; larger ones print as the daemon sent them. */
const PRETTY_JSON_MAX_CHARS = 256 * 1_024;

export interface WorkbenchAgentCliAdaptedResponse {
  exitCode: number;
  stderr: string;
  stdout: string;
  structuredContent?: GitArcMcpResult;
  /** A `tool-result` envelope's structured result. */
  toolResult?: { [key: string]: unknown };
  /** Facts only the call's transcript row reads. */
  rowFacts?: ToolRowFacts;
}

type AdaptInput = {
  /** One Workbench tool as this caller invokes it, for outputs that point at another tool; bare ids by default. */
  formatTool?: (id: string) => string;
  httpOk: boolean;
  request: WorkbenchAgentCliRequest;
  text: string;
};

/** One Workbench tool call's result, the same whether the agent called the tool or ran its wb command. */
export type WorkbenchToolCallResult = {
  content: [{ type: "text"; text: string }];
  isError: boolean;
  structuredContent?: { [key: string]: unknown };
  _meta?: { [key: string]: unknown };
};

export function toWorkbenchToolCallResult(adapted: WorkbenchAgentCliAdaptedResponse): WorkbenchToolCallResult {
  const success = adapted.exitCode === 0;
  const structuredContent = adapted.structuredContent ?? adapted.toolResult;
  return withToolRowFacts({
    content: [{ type: "text", text: success ? adapted.stdout : adapted.stderr }],
    isError: !success,
    ...(structuredContent ? { structuredContent } : {}),
  }, adapted.rowFacts);
}

/** A call that ended before any answer: refused, failed or stopped, with only its reason to show. */
export function failedWorkbenchToolCallResult(text: string): WorkbenchToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Subagent identities and a template's rendered input are for the transcript, not the agent: they become row facts and the
 * printed answer is what it was without them.
 */
export function adaptWorkbenchAgentCliResponse(input: AdaptInput): WorkbenchAgentCliAdaptedResponse {
  const adapted = adaptWithIdentities(input);
  const rendered = input.request.renderedInput;
  return rendered ? { ...adapted, rowFacts: { ...adapted.rowFacts, [RENDERED_INPUT_ROW_FACT]: rendered } } : adapted;
}

function adaptWithIdentities(input: AdaptInput): WorkbenchAgentCliAdaptedResponse {
  const payload = input.httpOk ? parseRecord(input.text) : null;
  const identities = payload?.[SUBAGENT_IDENTITIES_KEY];
  if (!payload || !Array.isArray(identities)) return adaptResponse(input);
  const { [SUBAGENT_IDENTITIES_KEY]: _identities, ...rest } = payload;
  const adapted = adaptResponse({ ...input, text: JSON.stringify(rest) });
  return { ...adapted, rowFacts: { ...adapted.rowFacts, [SUBAGENT_IDENTITIES_KEY]: identities } };
}

function adaptResponse({ formatTool = id => `\`${id}\``, httpOk, request, text }: AdaptInput): WorkbenchAgentCliAdaptedResponse {
  // Re-indenting megabytes of JSON (held file contents, say) blocked the daemon's event loop for seconds.
  if (httpOk && request.responseKind === "json" && text.length > PRETTY_JSON_MAX_CHARS) return raw(text.endsWith("\n") ? text : `${text}\n`);
  const payload = parseRecord(text);
  if (!httpOk) {
    const failureEnvelope = GitArcFailureEnvelopeSchema.safeParse(payload);
    const message = readError(payload) || text || "Workbench request failed.";
    return failed(
      failureEnvelope.success ? formatGitArcFailureReceipt(failureEnvelope.data.gitArcFailure) : message,
      failureEnvelope.success
        ? { kind: "failure", version: 1, failure: failureEnvelope.data.gitArcFailure }
        : request.responseKind.startsWith("git-arc-")
          ? { kind: "failure", version: 1, failure: createGitArcOperationRejected("unknown", message) }
          : undefined,
    );
  }
  if (request.responseKind.startsWith("git-arc-")) {
    const rendered = renderGitArcResponse(request, payload);
    return succeeded(rendered.text, rendered.structuredContent);
  }

  switch (request.responseKind) {
    case "reload-dirt": {
      const scopes = Array.isArray(payload?.dirtyScopes) ? payload.dirtyScopes.flatMap((entry) => {
        const scope = isRecord(entry) ? readString(entry, "scope") : "";
        return scope ? [scope] : [];
      }) : [];
      const staleBuilds = z.array(NativeRebuildSchema).safeParse(payload?.staleBuilds);
      const rebuilds = (staleBuilds.success ? staleBuilds.data : [])
        .map(({ label, buildScript }) => `rebuild: pnpm ${buildScript} (${label} sidecar sources changed)`);
      return succeeded([...scopes, ...rebuilds].join("\n"));
    }
    case "reload-ownership": {
      const ownership = ReloadOwnershipResponseSchema.safeParse(payload);
      return ownership.success ? succeeded(renderReloadOwnership(ownership.data)) : raw(text);
    }
    case "thread-title-get": {
      const title = readString(payload, "title");
      return succeeded(title ? `Task title: ${title}` : "No task title is set.");
    }
    case "thread-title":
      return succeeded(payload?.changed === false
        ? "Task title already matches"
        : `Task title set: ${readString(payload, "title") || "untitled"}`);
    case "thread-status":
      return succeeded(payload?.deferred === true
        ? `Task ${readString(payload, "agentStatus") || "unknown"} recorded for turn end.`
        : `Task marked ${readString(payload, "agentStatus") || "unknown"}.`);
    case "thread-refresh":
      return succeeded("Thread refresh scheduled.");
    case "subagent-create":
      return succeeded(readString(payload, "threadId") || "");
    case "subagent-list": {
      const subagents = Array.isArray(payload?.subagents) ? payload.subagents.filter(isRecord) as unknown as WorkbenchSubagentSummary[] : [];
      return succeeded(renderSubagentListOutput(subagents, request.body?.settled === true, readString(payload, "nextCursor") || null, { formatTool }));
    }
    case "subagent-settle": {
      const settled = Array.isArray(payload?.settled) ? payload.settled.filter(isRecord).flatMap((entry) => {
        const name = readString(entry, "name");
        const threadId = readString(entry, "threadId");
        const handover = isRecord(entry.handover) ? {
          claimCount: typeof entry.handover.claimCount === "number" ? entry.handover.claimCount : 0,
          ...Array.isArray(entry.handover.leftDirtStashes) ? {
            leftDirtStashes: entry.handover.leftDirtStashes.filter((name): name is string => typeof name === "string"),
          } : {},
          stashedPathCount: typeof entry.handover.stashedPathCount === "number" ? entry.handover.stashedPathCount : 0,
          todoIds: Array.isArray(entry.handover.todoIds) ? entry.handover.todoIds.filter((id): id is number => typeof id === "number") : [],
        } : null;
        return name && threadId ? [{ name, threadId, ...handover ? { handover } : {} }] : [];
      }) : [];
      const lanes = readSubagentLanes(payload?.lanes);
      return succeeded(renderSubagentSettleOutput({ settled, blocked: [], ...lanes ? { lanes } : {} }));
    }
    case "subagent-wait":
      // A wait that named children answers `{ text }`; a yielded or slice wait answers plain text.
      return raw(payload && typeof payload.text === "string" ? payload.text : text);
    case "browse-command":
      return adaptBrowseCommand(payload, text);
    case "browse-session-control":
      return adaptBrowseSessionControl(request, payload);
    case "daemon-reload":
      return adaptDaemonReload(payload, text);
    case "tool-result": {
      const toolResult = isRecord(payload?.structuredContent) ? payload.structuredContent : undefined;
      const rowFacts = isRecord(payload?.rowFacts) ? payload.rowFacts : undefined;
      return { ...succeeded(readString(payload, "text")), ...toolResult ? { toolResult } : {}, ...rowFacts ? { rowFacts } : {} };
    }
    case "json":
      return raw(formatJson(payload, text));
    case "native":
    default:
      return raw(text);
  }
}

function adaptBrowseCommand(payload: Record<string, unknown> | null, fallback: string): WorkbenchAgentCliAdaptedResponse {
  if (!payload) {
    return raw(fallback);
  }
  const ok = payload.ok === true;
  const stdout = readString(payload, "stdout");
  const stderr = readString(payload, "stderr");
  const error = readError(payload);
  const requestedExitCode = typeof payload.exitCode === "number" && Number.isFinite(payload.exitCode)
    ? Math.max(0, Math.trunc(payload.exitCode))
    : null;
  return {
    exitCode: ok ? requestedExitCode ?? 0 : requestedExitCode && requestedExitCode > 0 ? requestedExitCode : 1,
    stderr: joinOutput(error, stderr),
    stdout,
  };
}

function adaptBrowseSessionControl(
  request: WorkbenchAgentCliRequest,
  payload: Record<string, unknown> | null,
): WorkbenchAgentCliAdaptedResponse {
  const action = readString(request.body, "action");
  const session = readString(request.body, "session") || "(unknown session)";
  if (payload?.stopped !== true) {
    return succeeded(`Browse session ${session} was already stopped.`);
  }
  return succeeded(action === "forget" ? `Forgot Browse session ${session}` : `Stopped Browse session ${session}`);
}

const ReloadOwnerScopeSchema = z.object({
  dependantScopes: z.array(z.string()).optional(),
  description: z.string(),
  destructive: z.boolean(),
  paths: z.array(z.string()),
  scope: z.string(),
});
const NativeRebuildSchema = z.object({ label: z.string(), buildScript: z.string() });
const ReloadOwnershipResponseSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("owners"), outside: z.array(z.string()), owners: z.array(ReloadOwnerScopeSchema), unowned: z.array(z.string()),
    rebuilds: z.array(NativeRebuildSchema.extend({ paths: z.array(z.string()) })).optional(),
    appFailure: z.string().optional(),
  }),
  ReloadOwnerScopeSchema.extend({ kind: z.literal("owns"), boundaryPatterns: z.array(z.string()) }),
]);
type ReloadOwnershipResponse = z.infer<typeof ReloadOwnershipResponseSchema>;

function renderReloadOwnership(response: ReloadOwnershipResponse) {
  const heading = ({ dependantScopes = [], description, destructive, scope }: z.infer<typeof ReloadOwnerScopeSchema>) => [
    scope,
    ...destructive ? [`DESTRUCTIVE: ${description}`] : [],
    ...dependantScopes.length ? [`(also reloads ${dependantScopes.join(", ")})`] : [],
  ].join("  ");
  const group = (title: string, paths: readonly string[]) => paths.length ? [title, ...paths.map(sourcePath => `  ${sourcePath}`)] : [];
  if (response.kind === "owns") {
    return [
      ...group(heading(response), response.paths.length ? response.paths : ["(no loaded files)"]),
      ...group("boundary patterns (any matching file):", response.boundaryPatterns),
    ].join("\n");
  }
  const lines = [
    ...(response.rebuilds ?? []).flatMap(({ buildScript, paths }) =>
      group(`rebuild with pnpm ${buildScript} (stale bin/ stops Workbench starting):`, paths)),
    ...response.owners.flatMap(owner => group(heading(owner), owner.paths)),
    ...group(response.appFailure ? "no daemon reload scope:" : "no reload scope:", response.unowned),
    ...group("outside the running Workbench checkout:", response.outside),
    ...response.appFailure ? [`app scopes unavailable: ${response.appFailure}`] : [],
  ];
  return lines.length ? lines.join("\n") : "No files given.";
}

function adaptDaemonReload(payload: Record<string, unknown> | null, fallback: string) {
  if (!payload) {
    return raw(fallback);
  }
  if (payload.state === "failed") {
    return failed(readError(payload) || "Daemon reload failed.");
  }
  const applied = readStringArray(payload, "appliedScopes");
  const queued = readStringArray(payload, "queuedScopes");
  return succeeded([
    "Reload succeeded.",
    `Applied: ${applied.length ? applied.join(", ") : "none"}`,
    `Queued: ${queued.length ? queued.join(", ") : "none"}`,
  ].join("\n"));
}

function readSubagentLanes(value: unknown): SubagentLanes | null {
  if (!isRecord(value)) return null;
  const unreadable = readString(value, "unreadable");
  if (unreadable) return { unreadable };
  const working = Array.isArray(value.working) ? value.working.filter(isRecord).flatMap((entry) => {
    const profile = readString(entry, "profile");
    return profile && typeof entry.count === "number" ? [{ profile, count: entry.count }] : [];
  }) : [];
  return { working, waiting: readStringArray(value, "waiting"), idle: readStringArray(value, "idle") };
}

function readError(payload: Record<string, unknown> | null) {
  return readString(payload, "error") || readString(payload, "message");
}

function readString(record: Record<string, unknown> | null | undefined, key: string) {
  const value = record?.[key];
  return typeof value === "string" ? value : "";
}

function readStringArray(record: Record<string, unknown> | null | undefined, key: string) {
  const value = record?.[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function parseRecord(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatJson(payload: Record<string, unknown> | null, fallback: string) {
  return payload ? `${JSON.stringify(payload, null, 2)}\n` : fallback;
}

function joinOutput(...values: string[]) {
  return values.filter(Boolean).map(ensureNewline).join("");
}

function ensureNewline(value: string) {
  return value && !value.endsWith("\n") ? `${value}\n` : value;
}

function raw(stdout = ""): WorkbenchAgentCliAdaptedResponse {
  return { exitCode: 0, stderr: "", stdout };
}

function succeeded(stdout: string, structuredContent?: GitArcMcpResult): WorkbenchAgentCliAdaptedResponse {
  return { exitCode: 0, stderr: "", stdout: ensureNewline(stdout), ...(structuredContent ? { structuredContent } : {}) };
}

function failed(stderr: string, structuredContent?: GitArcMcpResult): WorkbenchAgentCliAdaptedResponse {
  return { exitCode: 1, stderr: ensureNewline(stderr), stdout: "", ...(structuredContent ? { structuredContent } : {}) };
}
