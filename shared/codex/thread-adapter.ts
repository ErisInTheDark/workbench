/*
 * Exports:
 * - formatSessionSource: flatten generated session sources for sidebar display.
 * - formatThreadStatus: flatten generated statuses for state comparisons.
 * - getCodexThreadCwdFilterPaths/getCodexThreadCwdFilterPathsForRoots: build exact-match cwd filter variants.
 * - isCodexThreadWithinRoot/isCodexThreadAtRoot: browser-safe absolute path checks.
 * - isProjectCodexThread: test project membership.
 * - isProjectCodexThreadAtExpectedCwd: validate relationship-owned descendant cwd.
 * - toThreadSummary: normalise sidebar metadata without changing identity provenance.
 * - toThreadPayload: normalise thread details without changing identity provenance.
 * - toThreadResumePayload: normalise resume metadata and its initial turn page.
 * - toThreadTurn: admit native item identity evidence before a turn reaches Workbench consumers.
 * - CodexThreadSource/CodexTurnSource: accepted native or canonical content before conversion.
 * - UnsupportedCodexMediaReferenceError: sanitised failure for unsupported provider-file media.
 * - toWorkbenchCodexInput/toWorkbenchCodexItem: normalise native media, remove image transport frames and fold newer message phases into Workbench's.
 * - readWorkbenchTurnHistory: normalise the existing provider-thread history extension at its boundary.
 */
import type { ThreadPayloadData, ThreadSummary, WorkbenchHarness, WorkbenchThreadTurnHistoryEntry } from "../types.ts";
import type { SessionSource } from "./generated/app-server/v2/SessionSource.ts";
import type { Thread } from "./generated/app-server/v2/Thread.ts";
import type { ThreadResumeResponse } from "./generated/app-server/v2/ThreadResumeResponse.ts";
import type { ThreadTokenUsage } from "./generated/app-server/v2/ThreadTokenUsage.ts";
import type { Turn } from "../workbench/thread/workbench-thread-turn.ts";
import type { Turn as NativeTurn } from "./generated/app-server/v2/Turn.ts";
import type { ThreadItem as NativeThreadItem } from "./generated/app-server/v2/ThreadItem.ts";
import type { UserInput as NativeUserInput } from "./generated/app-server/v2/UserInput.ts";
import type { ThreadItem, UserInput, FunctionCallOutputContentItem, JsonValue } from "../workbench/thread/workbench-thread-items.ts";
import { normalizeWorkbenchThreadItemTimeline } from "../workbench/thread/thread-item-timeline.ts";
import { withCodexItemMetadata } from "./thread-item-source.ts";
import { formatThreadStatus } from "../workbench/thread/thread-runtime-state.ts";
import { normalizeThreadLocation as normalizeAbsolutePathForComparison } from "../workbench/thread/thread-location.ts";
import { stripCodexAttachmentFrames } from "./attachment-input.ts";
export { formatThreadStatus } from "../workbench/thread/thread-runtime-state.ts";
export {
  isThreadWithinRoot as isCodexThreadWithinRoot, isThreadAtRoot as isCodexThreadAtRoot,
  isProjectThread as isProjectCodexThread, isProjectThreadAtExpectedCwd as isProjectCodexThreadAtExpectedCwd,
} from "../workbench/thread/thread-location.ts";

export type CodexTurnSource = Turn | NativeTurn;
export type CodexThreadSource = Omit<Thread, "turns"> & { turns: CodexTurnSource[] };
type CompatibleThread = CodexThreadSource;

export class UnsupportedCodexMediaReferenceError extends Error {
  override readonly name = "UnsupportedCodexMediaReferenceError";

  constructor() {
    super("Codex file-backed media are not supported by this Workbench integration.");
  }
}

export function toWorkbenchCodexInput(input: UserInput | NativeUserInput): UserInput {
  if (input.type === "image" || input.type === "audio") {
    if (!("url" in input)) throw new UnsupportedCodexMediaReferenceError();
    return input;
  }
  return input;
}

function toWorkbenchCodexOutputPart(part: FunctionCallOutputContentItem | NativeThreadItemOutputPart): FunctionCallOutputContentItem {
  if (part.type === "input_image") {
    if (!("image_url" in part)) throw new UnsupportedCodexMediaReferenceError();
    return part;
  }
  if (part.type === "input_audio") {
    if (!("audio_url" in part)) throw new UnsupportedCodexMediaReferenceError();
    return part;
  }
  return part;
}

type NativeThreadItemOutputPart = Exclude<Extract<NativeThreadItem, { type: "functionCallOutput" }>["output"], string>[number];

export function toWorkbenchCodexItem(item: ThreadItem | NativeThreadItem): ThreadItem {
  if (item.type === "userMessage") return { ...item, content: stripCodexAttachmentFrames(item.content.map(toWorkbenchCodexInput)) };
  if (item.type === "functionCallOutput") {
    return { ...item, output: typeof item.output === "string" ? item.output : item.output.map(toWorkbenchCodexOutputPart) };
  }
  // A partial answer is non-terminal answer text; Workbench keeps Codex's unknown-phase handling for it.
  if (item.type === "agentMessage") {
    const { moderation: _moderation, ...message } = { moderation: null, ...item };
    return { ...message, phase: item.phase === "partial_answer" ? null : item.phase };
  }
  if (item.type === "imageGeneration") {
    if (!("result" in item)) throw new UnsupportedCodexMediaReferenceError();
    return item;
  }
  return item;
}

function toWorkbenchTurnError(error: NativeTurn["error"] | Turn["error"]): Turn["error"] {
  // Codex's forward-compatible error variants are typed loosely, but the value always arrives as parsed JSON.
  return error ? { ...error, codexErrorInfo: error.codexErrorInfo as JsonValue } : null;
}
type ThreadResumePayloadSource = Pick<ThreadResumeResponse, "thread">
  & Partial<Pick<ThreadResumeResponse, "initialTurnsPage" | "model" | "reasoningEffort" | "serviceTier">>;

function upperCaseWindowsDrive(filePath: string) {
  return filePath.replace(/^[a-z]:/iu, (drive) => drive.toUpperCase());
}

export function getCodexThreadCwdFilterPaths(rootPath: string) {
  const normalizedRootPath = normalizeAbsolutePathForComparison(rootPath);
  if (!normalizedRootPath) {
    return [];
  }

  const candidates = new Set<string>([
    String(rootPath ?? "").trim().replace(/\/+$/, ""),
    normalizedRootPath,
  ]);

  if (/^[a-z]:\//iu.test(normalizedRootPath)) {
    const backslashPath = normalizedRootPath.replace(/\//g, "\\");
    const upperDriveBackslashPath = upperCaseWindowsDrive(backslashPath);
    candidates.add(backslashPath);
    candidates.add(upperDriveBackslashPath);
    candidates.add(`\\\\?\\${backslashPath}`);
    candidates.add(`\\\\?\\${upperDriveBackslashPath}`);
  }

  return Array.from(candidates).filter(Boolean);
}

export function getCodexThreadCwdFilterPathsForRoots(rootPaths: string[]) {
  return Array.from(new Set(rootPaths.flatMap((rootPath) => getCodexThreadCwdFilterPaths(rootPath))));
}

export function formatSessionSource(source: SessionSource) {
  if (typeof source === "string") {
    return source;
  }

  if ("custom" in source) {
    return `custom:${source.custom}`;
  }

  if (typeof source.subAgent === "string") {
    return `subAgent:${source.subAgent}`;
  }

  if ("thread_spawn" in source.subAgent) {
    const role = source.subAgent.thread_spawn.agent_role?.trim();
    const nickname = source.subAgent.thread_spawn.agent_nickname?.trim();
    return `subAgent:${role || nickname || "spawned"}`;
  }

  if ("other" in source.subAgent) {
    return `subAgent:${source.subAgent.other}`;
  }

  return "subAgent";
}

export function toThreadSummary<Id extends string>(thread: Omit<CompatibleThread, "id"> & { id: Id }, harness: WorkbenchHarness = "codex"): ThreadSummary<Id> {
  return {
    id: thread.id,
    harness,
    name: thread.name,
    preview: thread.preview,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status: formatThreadStatus(thread.status),
    cwd: thread.cwd,
    source: formatSessionSource(thread.source),
    path: thread.path,
    agentNickname: thread.agentNickname,
    agentRole: thread.agentRole,
  };
}

export function toThreadTurn(turn: CodexTurnSource, harness: WorkbenchHarness = "codex"): Turn {
  return harness === "codex" ? {
    ...turn,
    error: toWorkbenchTurnError(turn.error),
    items: turn.items.map(item => item.type === "generic" ? item : withCodexItemMetadata(toWorkbenchCodexItem(item))),
  } : { ...turn, error: toWorkbenchTurnError(turn.error), items: turn.items.map(toWorkbenchCodexItem) };
}

export function toThreadPayload<Id extends string>(
  thread: Omit<CompatibleThread, "id"> & { id: Id },
  harness: WorkbenchHarness = "codex",
  model: string | null = null,
  reasoningEffort: string | null = null,
  serviceTier: string | null = null,
  agentPath: string | null = null,
  tokenUsage: ThreadTokenUsage | null = null,
  nextPageCursor: string | null | undefined = undefined,
): ThreadPayloadData<Id> & { isDraft: false } {
  return {
    ...toThreadSummary(thread, harness),
    model,
    reasoningEffort,
    serviceTier,
    agentPath,
    isDraft: false,
    ...(nextPageCursor !== undefined ? { nextPageCursor } : {}),
    tokenUsage,
    turnHistory: readWorkbenchTurnHistory(thread) ?? createTurnHistoryFromTurns(thread.turns),
    turns: thread.turns.map((turn) => toThreadTurn(turn, harness)),
  };
}

export function toThreadResumePayload<Id extends string>(
  response: Omit<ThreadResumePayloadSource, "thread"> & { thread: Omit<Thread, "id"> & { id: Id } },
  harness: WorkbenchHarness = "codex",
  model: string | null = response.model ?? null,
  reasoningEffort: string | null = response.reasoningEffort ?? null,
  serviceTier: string | null = response.serviceTier ?? null,
  agentPath: string | null = null,
): ThreadPayloadData<Id> & { isDraft: false } {
  const thread = response.initialTurnsPage
    ? { ...response.thread, turns: response.initialTurnsPage.data }
    : response.thread;
  return toThreadPayload(thread, harness, model, reasoningEffort, serviceTier, agentPath);
}

function createTurnHistoryFromTurns(turns: CodexTurnSource[]): WorkbenchThreadTurnHistoryEntry[] {
  return turns.map((turn) => ({
    completedAt: turn.completedAt,
    durationMs: turn.durationMs,
    itemCount: turn.items.length,
    ...(turn.itemsView === "notLoaded" ? {} : { itemIds: turn.items.map((item) => item.id) }),
    loadState: turn.itemsView === "notLoaded" ? "unloaded" : "loaded",
    startedAt: turn.startedAt,
    status: turn.status,
    turnId: turn.id,
  }));
}

export function readWorkbenchTurnHistory(thread: CompatibleThread) {
  const value = (thread as CompatibleThread & { workbenchTurnHistory?: unknown }).workbenchTurnHistory;
  return Array.isArray(value)
    ? value
      .map(normalizeWorkbenchThreadTurnHistoryEntry)
      .filter((entry): entry is WorkbenchThreadTurnHistoryEntry => Boolean(entry))
    : null;
}

function asNullableNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeStringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : undefined;
}

function normalizeWorkbenchThreadTurnHistoryEntry(value: unknown): WorkbenchThreadTurnHistoryEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  if (
    typeof record.turnId !== "string"
    || typeof record.itemCount !== "number"
    || !Number.isFinite(record.itemCount)
    || (record.loadState !== "loaded" && record.loadState !== "missing" && record.loadState !== "unloaded")
  ) {
    return null;
  }

  const itemIds = normalizeStringArray(record.itemIds);
  const itemTimeline = normalizeWorkbenchThreadItemTimeline(record.itemTimeline);
  return {
    completedAt: asNullableNumber(record.completedAt),
    durationMs: asNullableNumber(record.durationMs),
    itemCount: record.itemCount,
    ...(itemIds ? { itemIds } : {}),
    ...(itemTimeline.length ? { itemTimeline } : {}),
    loadState: record.loadState,
    startedAt: asNullableNumber(record.startedAt),
    status: typeof record.status === "string" ? record.status as WorkbenchThreadTurnHistoryEntry["status"] : null,
    turnId: record.turnId,
  };
}
