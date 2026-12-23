/*
 * Exports:
 * - parseThreadRenderInput: parse canonical thread payloads/items without rewriting them, while adapting shorthand lab fixtures into renderable thread data.
 * - createThreadRenderFixture: one completed turn of canonical or shorthand items (command strings, `{ command }`, and
 *   `{ type }` user messages (with optional image or file `attachments`), agent messages, reasoning, web searches, MCP
 *   calls and a subscription's delivered `events` without an `id`),
 *   optionally with its start and end times.
 * - ThreadRenderFixtureTimes: a fixture turn's optional start and end, in epoch seconds.
 */

import type { CommandAction } from "workbench-shared/workbench/thread/workbench-thread-items";
import { ProviderKeySchema } from "workbench-shared/workbench/provider/provider-key";
import type { ThreadItem, JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { defaultProviderKey } from "workbench-shared/workbench/provider/provider-registrations";
import type { ThreadPayload, WorkbenchBrowseResultEntry, WorkbenchHarness } from "workbench-shared/types";
import { z } from "workbench-shared/schema";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import { WorkbenchEventDelivery } from "workbench-shared/workbench/thread/thread-event-delivery";

const LAB_EVENT_TIME = "2026-01-01T12:00:00.000Z";
const LabThreadIdSchema =z.string().brand<"WorkbenchThreadId">();
const LabDraftIdSchema = z.string().brand<"DraftId">();

type JsonObject = { [key: string]: JsonValue | undefined };
type CommandExecutionItem = Extract<ThreadItem, { type: "commandExecution" }>;
type AgentMessageItem = Extract<ThreadItem, { type: "agentMessage" }>;
type ReasoningItem = Extract<ThreadItem, { type: "reasoning" }>;
type UserMessageItem = Extract<ThreadItem, { type: "userMessage" }>;
type WebSearchItem = Extract<ThreadItem, { type: "webSearch" }>;
type McpToolCallItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

function isJsonObject(value: JsonValue): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(record: JsonObject, key: string) {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function readNullableString(record: JsonObject, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function readNumber(record: JsonObject, key: string) {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readStringArray(record: JsonObject, key: string) {
  const value = record[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function normalizeCommandAction(value: JsonValue): CommandAction | null {
  if (!isJsonObject(value)) {
    return null;
  }

  const command = readString(value, "command");
  const type = readString(value, "type");
  if (!command || !type) {
    return null;
  }

  if (type === "unknown") {
    return { type, command };
  }
  if (type === "read") {
    const name = readString(value, "name");
    const path = readString(value, "path");
    return name && path ? { type, command, name, path } : null;
  }
  if (type === "listFiles") {
    return { type, command, path: readNullableString(value, "path") };
  }
  if (type === "search") {
    return {
      type,
      command,
      path: readNullableString(value, "path"),
      query: readNullableString(value, "query"),
    };
  }
  return null;
}

function readCommandActions(record: JsonObject) {
  return Array.isArray(record.commandActions)
    ? record.commandActions
      .map(normalizeCommandAction)
      .filter((action): action is CommandAction => action !== null)
    : [];
}

function normalizeBrowseResultEntry(value: JsonValue): WorkbenchBrowseResultEntry | null {
  if (!isJsonObject(value)) {
    return null;
  }

  const action = readString(value, "action");
  const actionIndex = readNumber(value, "actionIndex");
  const assetUrl = readString(value, "assetUrl");
  const detailKind = readString(value, "detailKind");
  const detailLabel = readString(value, "detailLabel");
  const detailText = readString(value, "detailText");
  const durationMs = readNumber(value, "durationMs");
  const entryKey = readString(value, "entryKey");
  const recordedAt = readNumber(value, "recordedAt");
  const session = readString(value, "session");
  const state = readString(value, "state");
  const threadId = readString(value, "threadId");
  const turnId = readString(value, "turnId");
  if (!action || actionIndex === null || !entryKey || recordedAt === null || durationMs === null || !state || !threadId || !turnId) {
    return null;
  }

  return {
    action: action as WorkbenchBrowseResultEntry["action"],
    actionIndex,
    assetUrl: assetUrl ?? null,
    commandItemId: readString(value, "commandItemId"),
    detailKind: detailKind as WorkbenchBrowseResultEntry["detailKind"],
    detailLabel,
    detailText,
    durationMs,
    entryKey,
    recordedAt,
    session: session ?? null,
    state: state as WorkbenchBrowseResultEntry["state"],
    threadId,
    turnId,
  };
}

function readBrowseResultEntries(record: JsonObject) {
  return Array.isArray(record.browseResultEntries)
    ? record.browseResultEntries
      .map(normalizeBrowseResultEntry)
      .filter((entry): entry is WorkbenchBrowseResultEntry => entry !== null)
    : [];
}

function createCommandExecutionItem(value: string | JsonObject, index: number): CommandExecutionItem {
  const record = typeof value === "string" ? null : value;
  const command = typeof value === "string" ? value : readString(value, "command") ?? "";
  const id = record ? readString(record, "id") ?? `lab-command-${index + 1}` : `lab-command-${index + 1}`;
  const status = record && readString(record, "status") === "inProgress" ? "inProgress"
    : record && readString(record, "status") === "failed" ? "failed"
      : record && readString(record, "status") === "declined" ? "declined"
        : "completed";
  const source = record && readString(record, "source");

  return {
    type: "commandExecution",
    id,
    command,
    cwd: record ? readString(record, "cwd") ?? "." : ".",
    processId: record ? readString(record, "processId") : null,
    source: source === "userShell" || source === "unifiedExecStartup" || source === "unifiedExecInteraction" ? source : "agent",
    status,
    commandActions: record ? readCommandActions(record) : [],
    aggregatedOutput: record ? readString(record, "aggregatedOutput") : null,
    exitCode: record ? readNumber(record, "exitCode") : 0,
    durationMs: record ? readNumber(record, "durationMs") : null,
    pluginId: record ? readString(record, "pluginId") : null,
    scriptPath: record ? readString(record, "scriptPath") : null,
  };
}

/** `{ image: url }` or `{ file: name, path }`, in the order `#[attach:N]` numbers them. */
function readUserAttachments(record: JsonObject): UserMessageItem["content"] {
  const attachments = record.attachments;
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((value): UserMessageItem["content"] => {
    if (!isJsonObject(value)) return [];
    const image = readString(value, "image");
    if (image) return [{ type: "image", url: image }];
    const name = readString(value, "file");
    const path = readString(value, "path");
    return name && path ? [{ type: "file", name, path }] : [];
  });
}

function createUserMessageItem(record: JsonObject, index: number): UserMessageItem {
  const text = readString(record, "text");
  return {
    type: "userMessage",
    id: readString(record, "id") ?? `lab-user-${index + 1}`,
    clientId: readString(record, "clientId") ?? null,
    content: [...text ? [{ type: "text" as const, text, text_elements: [] }] : [], ...readUserAttachments(record)],
  };
}

function createAgentMessageItem(record: JsonObject, index: number): AgentMessageItem {
  return {
    type: "agentMessage",
    id: readString(record, "id") ?? `lab-agent-${index + 1}`,
    text: readString(record, "text") ?? "",
    phase: null,
    memoryCitation: null,
    delivery: null,
    questions: null,
  };
}

function createReasoningItem(record: JsonObject, index: number): ReasoningItem {
  return {
    type: "reasoning",
    id: readString(record, "id") ?? `lab-reasoning-${index + 1}`,
    summary: readStringArray(record, "summary"),
    content: readStringArray(record, "content"),
  };
}

function createWebSearchItem(record: JsonObject, index: number): WebSearchItem {
  return {
    type: "webSearch",
    id: readString(record, "id") ?? `lab-web-search-${index + 1}`,
    query: readString(record, "query") ?? "",
    action: null,
    results: null,
  };
}

/** A text `result` is the tool's text answer; any other JSON is its structured content. */
function createMcpToolCallItem(record: JsonObject, index: number): McpToolCallItem {
  const status = readString(record, "status");
  const error = readString(record, "error");
  const result = record.result ?? null;
  return {
    type: "mcpToolCall",
    id: `lab-mcp-${index + 1}`,
    server: readString(record, "server") ?? "",
    tool: readString(record, "tool") ?? "",
    status: status === "inProgress" || status === "failed" ? status : error ? "failed" : "completed",
    arguments: record.arguments ?? {},
    appContext: null,
    pluginId: null,
    readOnlyHint: null,
    result: result === null ? null : typeof result === "string"
      ? { content: [{ type: "text", text: result }], structuredContent: null, _meta: null }
      : { content: [], structuredContent: result, _meta: null },
    error: error ? { message: error } : null,
    durationMs: readNumber(record, "durationMs"),
  };
}

/**
 * One subscription's delivered events as the daemon sends them: an MCP server's event message. Events are payloads, or
 * `{ id, at, data }`; a bare payload gets its place as id and the lab's fixed time.
 */
function createEventsItem(record: JsonObject, index: number): UserMessageItem {
  const server = readString(record, "server") ?? "wb";
  const events = (Array.isArray(record.events) ? record.events : []).map((event, place) => {
    const occurrence = isJsonObject(event) && event.data !== undefined ? event : null;
    return {
      id: (occurrence && readString(occurrence, "id")) ?? String(place + 1),
      at: (occurrence && readString(occurrence, "at")) ?? LAB_EVENT_TIME,
      data: occurrence ? occurrence.data ?? null : event,
    };
  });
  const text = createWorkbenchAgentMessageText({
    message: WorkbenchEventDelivery.format({
      batches: [{
        server, id: readString(record, "subscription") ?? `lab${index + 1}`, event: readString(record, "event") ?? "", title: readString(record, "title"),
        arguments: record.arguments ?? {}, deliveryDetails: readString(record, "deliveryDetails"), coalesced: null, events,
        verdict: readString(record, "verdict"),
      }],
      notes: [],
    }),
    senderName: server, senderServer: server, senderThreadId: `lab-events-${server}`,
  });
  return { type: "userMessage", id: `lab-events-${index + 1}`, clientId: null, content: [{ type: "text", text, text_elements: [] }] };
}

function normalizeThreadItem(value: JsonValue, index: number): ThreadItem | null {
  if (typeof value === "string") {
    return createCommandExecutionItem(value, index);
  }

  if (!isJsonObject(value)) {
    return null;
  }

  const type = readString(value, "type");
  if (type === "plan") {
    return null;
  }
  if (type && readString(value, "id")) {
    return value as ThreadItem;
  }
  if ((!type || type === "commandExecution") && readString(value, "command")) {
    return createCommandExecutionItem(value, index);
  }

  switch (type) {
    case "userMessage":
      return createUserMessageItem(value, index);
    case "agentMessage":
      return createAgentMessageItem(value, index);
    case "reasoning":
      return createReasoningItem(value, index);
    case "webSearch":
      return createWebSearchItem(value, index);
    case "mcpToolCall":
      return createMcpToolCallItem(value, index);
    case "events":
      return createEventsItem(value, index);
    case "contextCompaction":
      return {
        type: "contextCompaction",
        id: `lab-context-compaction-${index + 1}`,
        status: "completed",
      };
    default:
      return null;
  }
}

/** When a fixture turn started and ended, in epoch seconds, so its timestamps draw. */
export type ThreadRenderFixtureTimes = Partial<Pick<Turn, "completedAt" | "startedAt">>;

function createLabTurn(items: ThreadItem[], times: ThreadRenderFixtureTimes = {}): Turn {
  const startedAt = times.startedAt ?? null;
  const completedAt = times.completedAt ?? null;
  return {
    id: "lab-turn",
    items,
    itemsView: "full",
    status: "completed",
    error: null,
    startedAt,
    completedAt,
    durationMs: startedAt === null || completedAt === null ? null : (completedAt - startedAt) * 1_000,
  };
}

function createLabThreadPayload(turns: Turn[], cwd = "."): ThreadPayload<WorkbenchThreadId> {
  return {
    id: LabThreadIdSchema.parse("thread-render-lab"),
    harness: defaultProviderKey,
    name: "Thread render lab",
    preview: "Pasted thread data",
    createdAt: 0,
    updatedAt: 0,
    status: turns.some((turn) => turn.status === "inProgress") ? "active" : "idle",
    cwd,
    source: "renderLab",
    path: null,
    agentNickname: null,
    agentRole: null,
    model: null,
    reasoningEffort: null,
    serviceTier: null,
    agentPath: null,
    isDraft: false,
    tokenUsage: null,
    turnHistory: turns.map((turn) => ({
      completedAt: turn.completedAt,
      durationMs: turn.durationMs,
      itemCount: turn.items.length,
      itemIds: turn.items.map((item) => item.id),
      loadState: "loaded",
      startedAt: turn.startedAt,
      status: turn.status,
      turnId: turn.id,
    })),
    turns,
  };
}

function readHarness(record: JsonObject, key: string): WorkbenchHarness {
  const value = readString(record, key);
  return ProviderKeySchema.parse(value ?? defaultProviderKey);
}

function normalizeTurn(value: JsonValue, index = 0): Turn | null {
  if (!isJsonObject(value) || !Array.isArray(value.items)) {
    return null;
  }

  const items = normalizeItems(value.items);

  return {
    ...value as Partial<Turn>,
    id: readString(value, "id") ?? `lab-turn-${index + 1}`,
    items,
    itemsView: value.itemsView === "summary" || value.itemsView === "notLoaded" ? value.itemsView : "full",
    status: value.status === "inProgress" || value.status === "failed" || value.status === "interrupted" ? value.status : "completed",
    error: isJsonObject(value.error ?? null) ? value.error as Turn["error"] : null,
    startedAt: readNumber(value, "startedAt"),
    completedAt: readNumber(value, "completedAt"),
    durationMs: readNumber(value, "durationMs"),
  };
}

function createThreadPayloadFromRecord(record: JsonObject): ThreadPayload | null {
  if (!Array.isArray(record.turns)) {
    return null;
  }

  const turns = record.turns.map((value, index) => {
    const turn = normalizeTurn(value, index);
    if (!turn) throw new Error(`Turn ${index + 1} must contain an items array.`);
    return turn;
  });
  const payload = createLabThreadPayload(turns, readString(record, "cwd") ?? ".");

  return {
    ...payload,
    ...record as Partial<ThreadPayload>,
    ...(record.isDraft === true
      ? { id: LabDraftIdSchema.parse(readString(record, "id") ?? payload.id), isDraft: true as const }
      : { id: LabThreadIdSchema.parse(readString(record, "id") ?? payload.id), isDraft: false as const }),
    harness: readHarness(record, "harness"),
    name: readString(record, "name"),
    preview: readString(record, "preview") ?? payload.preview,
    createdAt: readNumber(record, "createdAt") ?? payload.createdAt,
    updatedAt: readNumber(record, "updatedAt") ?? payload.updatedAt,
    status: readString(record, "status") ?? payload.status,
    source: readString(record, "source") ?? payload.source,
    path: readString(record, "path"),
    agentNickname: readString(record, "agentNickname"),
    agentRole: readString(record, "agentRole"),
    model: readString(record, "model"),
    reasoningEffort: readString(record, "reasoningEffort"),
    serviceTier: readString(record, "serviceTier"),
    agentPath: readString(record, "agentPath"),
    browseResultEntries: readBrowseResultEntries(record),
    turns,
    turnHistory: Array.isArray(record.turnHistory) ? (record as Partial<ThreadPayload>).turnHistory! : payload.turnHistory,
  };
}

export function createThreadRenderFixture(values: JsonValue[], times?: ThreadRenderFixtureTimes): ThreadPayload {
  return createLabThreadPayload([createLabTurn(normalizeItems(values), times)]);
}

function normalizeItems(values: JsonValue[]): ThreadItem[] {
  return values.map((value, index) => {
    const item = normalizeThreadItem(value, index);
    if (!item) throw new Error(`Item ${index + 1} is not supported. Supply a canonical item with type and id, or a supported shorthand item.`);
    return item;
  });
}
function normalizeThreadPayload(value: JsonValue): ThreadPayload | null {
  if (!isJsonObject(value) || !Array.isArray(value.turns)) {
    return null;
  }

  return createThreadPayloadFromRecord(value);
}

export function parseThreadRenderInput(text: string): { error: string; thread: ThreadPayload | null } {
  const trimmedText = text.trim();
  if (!trimmedText) {
    return {
      error: "",
      thread: null,
    };
  }

  try {
    const parsed = JSON.parse(trimmedText) as JsonValue;
    if (Array.isArray(parsed)) {
      const thread = createThreadRenderFixture(parsed);
      return thread ? { error: "", thread } : { error: "Array did not contain renderable thread items.", thread: null };
    }

    if (isJsonObject(parsed) && parsed.thread) {
      const thread = normalizeThreadPayload(parsed.thread);
      return thread ? { error: "", thread } : { error: "The thread field was not a renderable thread payload.", thread: null };
    }

    const threadPayload = normalizeThreadPayload(parsed);
    if (threadPayload) {
      return {
        error: "",
        thread: threadPayload,
      };
    }

    const turn = normalizeTurn(parsed);
    if (turn) {
      return {
        error: "",
        thread: createLabThreadPayload([turn]),
      };
    }

    const item = normalizeThreadItem(parsed, 0);
    if (item) {
      return {
        error: "",
        thread: createLabThreadPayload([createLabTurn([item])]),
      };
    }

    return {
      error: "Paste a ThreadPayload, { thread }, Turn, ThreadItem[], command strings, or command objects.",
      thread: null,
    };
  } catch (parseError) {
    return {
      error: parseError instanceof Error ? parseError.message : "Invalid JSON.",
      thread: null,
    };
  }
}
