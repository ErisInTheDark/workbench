/*
 * Exports:
 * - ThreadTimelineRange: the time bounds and context window one timeline read honours.
 * - ThreadActivity/ThreadActivityCall: what a thread is doing now (each unfinished call, newest edit, current mode, newest message
 *   to its parent and an unanswered model request), for the live subagent list and wait yields.
 * - default WorkbenchThreadTimelineRepository: one bounded classified read of a thread's recent work, one turn's classified items, and live activity facts.
 */
import type Database from "better-sqlite3";
import WorkbenchTurnProfileRepository from "../thread-state/WorkbenchTurnProfileRepository.ts";
import { z } from "workbench-shared/schema";
import { readWorkbenchDeferredCall } from "workbench-shared/workbench/mcp/mcp-server-settings";
import type { WorkbenchHarness } from "workbench-shared/types";
import { THREAD_STATE_TOOL } from "workbench-shared/workbench/thread/workflow-modes";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import { cumulativeUsage, type WorkbenchCumulativeTokenUsage } from "workbench-shared/workbench/stats/workbench-stats-usage";
import { WORKBENCH_TOOL_SERVERS } from "../stats/WorkbenchToolStatsRepository.ts";
import { SUBAGENT_SHELL_POLICY_STOP_MARKER } from "../../lib/workbench/subagent/subagent-shell-policy.ts";
import { WORKBENCH_LONG_WAIT_TOOLS } from "../../lib/workbench/commands/long-wait-tools.ts";
import type {
  ThreadTimelineCall,
  ThreadTimelineEvent,
  ThreadTimelineFacts,
  ThreadTimelineResponse,
  ThreadTimelineTurn,
} from "../../transcript/thread-timeline.ts";
import {
  sqlList, toolFileActivity, toolFileActivityPaths, toolFileActivityRule, toolFileActivitySourceSql,
  type ToolFileActivityRule,
} from "./tool-file-activity.ts";
import { HistoryQueryError } from "./history-query-contract.ts";

export interface ThreadTimelineRange {
  since: number | null;
  until: number | null;
  /** One context window to read: 0 the current provider session, 1 the one before it, and so on; null reads by time alone. */
  window: number | null;
}

export interface ThreadActivity {
  /** Epoch ms of the newest applied edit; null when the thread never edited. */
  lastEditAt: number | null;
  /** The workflow mode its latest successful mode switch entered, and when; null before any. */
  mode: { name: string; since: number } | null;
  /** Epoch ms of its newest delivered message to its parent; null when it never sent one. */
  lastParentMessageAt: number | null;
  /** Unfinished calls of the thread's live turns, oldest first. */
  runningCalls: ThreadActivityCall[];
  /** Since when (epoch ms) the newest model request of a live turn has had no output; null when not waiting. */
  modelWait: { since: number } | null;
}

export interface ThreadActivityCall {
  /** The transcript item, as transcript reads name it. */
  itemId: string;
  kind: "shell" | "tool";
  /** A shell's command, or the tool's name (a deferred Workbench call's target). */
  label: string;
  /** Epoch ms the call started. */
  since: number;
}

/** Calls an activity read lists; a thread rarely runs more at once. */
const RUNNING_CALL_LIMIT = 10;

/** Newest items this read analyses, so a long thread still explains its end. */
const ITEM_BOUND = 4_000;
const LEGACY_MODE_TOOL = "mode_set";
const MESSAGE_AGENT_TOOL = "message_agent";
const toolArgumentsSchema = z.record(z.string(), z.json());

interface ItemRow {
  arguments_json: string | null;
  callable_kind: string | null;
  command: string | null;
  completed_at: number | null;
  created_at: number;
  duration_ms: number | null;
  error_text: string | null;
  file_change_state: string | null;
  first_seen_at: number | null;
  id: number;
  input_kind: string | null;
  interaction_state: string | null;
  resolved_at: number | null;
  last_seen_at: number | null;
  model_response: string | null;
  namespace: string | null;
  output_name: string | null;
  output_namespace: string | null;
  process_state: string | null;
  server_name: string | null;
  started_at: number | null;
  state: string | null;
  success: number | null;
  tool_name: string | null;
  tool_duration_ms: number | null;
  thread_id: string;
  turn_id: string;
  turn_index: number;
  turn_state: string;
  type: string;
}

interface UsageRow {
  admitted_at: number;
  cumulative_cache_write_input_tokens: number | null;
  cumulative_cached_input_tokens: number | null;
  cumulative_input_tokens: number | null;
  cumulative_output_tokens: number | null;
  cumulative_reasoning_output_tokens: number | null;
  cumulative_total_tokens: number | null;
  ended_at: number;
  harness_id: string;
  model: string | null;
  model_is_mixed: number | null;
  native_thread_id: string;
  turn_id: string;
  turn_index: number;
}

const itemSelect = `
  SELECT i.id, i.type, i.created_at, i.thread_id, tr.id AS turn_id, tr.turn_index, tr.state AS turn_state,
    tl.started_at, tl.completed_at, tl.first_seen_at, tl.last_seen_at, tl.model_response,
    um.input_kind, it.state AS interaction_state, it.resolved_at, fc.state AS file_change_state,
    o.namespace AS output_namespace, o.name AS output_name,
    p.command, p.state process_state, p.duration_ms, p.error_text,
    COALESCE(c.tool_name, ts.tool_name) AS tool_name, c.namespace, c.server_name, c.callable_kind, c.arguments_json,
    COALESCE(c.state, p.state, ts.state) AS state, c.success,
    ts.duration_ms AS tool_duration_ms
  FROM thread_turns tr
  JOIN thread_items i ON i.turn_id = tr.id
  LEFT JOIN thread_item_timelines tl ON tl.item_id = i.id
  LEFT JOIN thread_item_user_messages um ON um.item_id = i.id
  LEFT JOIN thread_item_interactions it ON it.item_id = i.id
  LEFT JOIN thread_item_file_changes fc ON fc.item_id = i.id
  LEFT JOIN thread_item_tool_outputs o ON o.item_id = i.id
  LEFT JOIN thread_operation_process_sources p ON p.item_id = i.id
  LEFT JOIN thread_operation_tool_sources ts ON ts.item_id = i.id
  LEFT JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id`;
const itemQuery = `${itemSelect}
  WHERE tr.thread_id = @threadId
    AND (@since IS NULL OR i.created_at >= @since)
    AND (@until IS NULL OR i.created_at <= @until)
    AND (@firstTurn IS NULL OR tr.turn_index BETWEEN @firstTurn AND @lastTurn)
  ORDER BY tr.turn_index DESC, i.item_position DESC, i.id DESC
  LIMIT ${ITEM_BOUND + 1}`;
/**
 * Every compaction moves a thread to a fresh provider session at a turn break, so one context window is the run of turns
 * sharing a native thread, newest first.
 */
const windowQuery = `
  SELECT MIN(turn_index) AS first_turn, MAX(turn_index) AS last_turn
  FROM thread_turns WHERE thread_id = @threadId
  GROUP BY native_thread_id ORDER BY first_turn DESC LIMIT 1 OFFSET @window`;
const turnItemQuery = `${itemSelect}
  WHERE tr.id = @turnId
  ORDER BY i.item_position, i.id`;

/** One SQL condition over item alias `i` for work that really changed a file, shared by the window and activity reads. */
function editedInSql() {
  const callable = toolFileActivity.filter(rule => rule.kind === "edit").map(rule =>
    `EXISTS (SELECT 1 FROM thread_operation_callable_tool_sources c WHERE c.item_id = i.id
      AND ${toolFileActivitySourceSql(rule.source)} AND c.tool_name IN (${sqlList(rule.tools)})
      AND c.state = 'completed' AND (c.success IS NULL OR c.success <> 0)
      AND json_type(c.arguments_json, '${rule.argument}') IS NOT NULL)`);
  return [
    `EXISTS (SELECT 1 FROM thread_item_file_changes f WHERE f.item_id = i.id AND f.state = 'completed')`,
    ...callable,
  ].join(" OR ");
}

/** Stored arguments as JSON data; a value the schema rejects is no evidence rather than a failure. */
function parseArguments(value: string | null): unknown {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return null;
  }
  const conformed = conformToZodSchema(toolArgumentsSchema, parsed);
  return conformed.success ? conformed.data : null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The mode one Workbench call switched to, or null when it was refused, failed or switched nothing. */
function appliedMode(row: ItemRow) {
  if (row.state !== "completed" || row.error_text !== null) return null;
  if (row.callable_kind !== "mcp" || row.server_name === null || !WORKBENCH_TOOL_SERVERS.includes(row.server_name)) return null;
  const args = parseArguments(row.arguments_json);
  const deferred = row.tool_name === LEGACY_MODE_TOOL || row.tool_name === THREAD_STATE_TOOL
    ? null
    : readWorkbenchDeferredCall(row.tool_name ?? "", args);
  const tool = deferred?.tool ?? row.tool_name;
  // A refused thread_state call still lands with status failed, and a stale `mode` argument must not rename a phase.
  const mode = recordOf(deferred?.arguments ?? args)?.mode;
  if ((tool !== THREAD_STATE_TOOL && tool !== LEGACY_MODE_TOOL) || typeof mode !== "string") return null;
  return mode.trim() || null;
}

/** Whether a stored call really changed files: a denied or failed edit never counts as work applied. */
function edited(row: ItemRow, rule: ToolFileActivityRule | null) {
  return rule?.kind === "edit" && row.state === "completed" && (row.success === null || row.success > 0);
}

/** A call's measured length, from whichever source recorded it. */
function measuredDuration(row: ItemRow) {
  return row.duration_ms ?? row.tool_duration_ms ?? null;
}

/** A call's start; a completed-only observation derives it from the measured duration it also recorded. */
function callStart(row: ItemRow) {
  if (row.started_at !== null) return row.started_at;
  const duration = measuredDuration(row);
  if (row.completed_at !== null) return duration === null ? row.completed_at : Math.max(0, row.completed_at - duration);
  const seen = row.first_seen_at ?? row.last_seen_at ?? row.created_at;
  return duration === null ? seen : Math.max(row.created_at, seen - duration);
}

function callEnd(row: ItemRow, startedAt: number, now: number) {
  if (row.completed_at !== null) return Math.max(startedAt, row.completed_at);
  // A live turn's running call is work up to this read; a settled turn's stale row never grows to now.
  if (row.state === "inProgress" && (row.turn_state === "admitted" || row.turn_state === "inProgress")) {
    return Math.max(startedAt, now);
  }
  if (row.last_seen_at !== null) return Math.max(startedAt, row.last_seen_at);
  return startedAt + Math.max(0, measuredDuration(row) ?? 0);
}

export default class WorkbenchThreadTimelineRepository {
  constructor(private readonly database: Database.Database) {}

  /**
   * Newest bounded slice of one thread, or of one of its context windows, classified into calls, inputs, mode switches and
   * compactions. A window the thread never had is the caller's mistake, reported with how many it has.
   */
  read(threadId: string, range: ThreadTimelineRange): ThreadTimelineFacts | null {
    const thread = this.database.prepare(`
      SELECT th.title, th.project_root, (SELECT ht.harness_id FROM thread_turns ht WHERE ht.thread_id = th.id
        ORDER BY ht.turn_index LIMIT 1) AS harness_id
      FROM workbench_threads th WHERE th.id = @threadId`).get({ threadId }) as
      { harness_id: string | null; project_root: string; title: string } | undefined;
    if (!thread) return null;
    const window = range.window === null ? null : this.#window(threadId, range.window);
    const now = Date.now();
    const rows = this.database.prepare(itemQuery).all({
      since: range.since, threadId, until: range.until,
      firstTurn: window?.firstTurnIndex ?? null, lastTurn: window?.lastTurnIndex ?? null,
    }) as ItemRow[];
    const items = rows.slice(0, ITEM_BOUND).reverse();
    const actions = this.#commandActions(items);
    const edits = this.#editPaths(items);
    const turns = this.#turns(items, now);
    return {
      baselineUsage: this.#baselineUsage(threadId, items),
      compactions: items.filter(row => row.type === "contextCompaction").length,
      context: this.#context(threadId),
      cwd: thread.project_root,
      events: this.#events(items, actions, edits, now),
      expiredTurns: (this.database.prepare(
        "SELECT COUNT(*) AS count FROM thread_turn_payload_retention r JOIN thread_turns t ON t.id = r.turn_id WHERE t.thread_id = ?",
      ).get(threadId) as { count: number }).count,
      harness: thread.harness_id as WorkbenchHarness | null,
      modelWait: range.until === null && (range.window ?? 0) === 0 ? this.#modelWait(threadId) : null,
      responses: this.#responses(turns),
      threadId,
      title: thread.title,
      truncated: rows.length > ITEM_BOUND,
      turns,
      window,
    };
  }

  #window(threadId: string, index: number): NonNullable<ThreadTimelineFacts["window"]> {
    const row = this.database.prepare(windowQuery).get({ threadId, window: index }) as
      { first_turn: number; last_turn: number } | undefined;
    if (!row) {
      const { windows } = this.database.prepare("SELECT COUNT(DISTINCT native_thread_id) AS windows FROM thread_turns WHERE thread_id = ?")
        .get(threadId) as { windows: number };
      throw new HistoryQueryError(`Thread ${threadId} has ${windows} context window${windows === 1 ? "" : "s"}; --window counts back from 0, the current one.`);
    }
    return { index, firstTurnIndex: row.first_turn, lastTurnIndex: row.last_turn };
  }

  /**
   * Every item of one turn as it stands when it is over, classified like `read`; null for an unknown turn. A call or
   * wait the turn left unfinished ends where it was last seen instead of growing to the present. Index-backed by the
   * turn, so it needs no item bound.
   */
  readTurn(turnId: string): Pick<ThreadTimelineFacts, "events" | "turns"> | null {
    const turn = this.database.prepare("SELECT thread_id, turn_index FROM thread_turns WHERE id = ?").get(turnId) as
      { thread_id: string; turn_index: number } | undefined;
    if (!turn) return null;
    const items = this.database.prepare(turnItemQuery).all({ turnId }) as ItemRow[];
    return {
      events: this.#events(items, this.#commandActions(items), this.#editPaths(items), 0),
      turns: this.#turnRange(turn.thread_id, turn.turn_index, turn.turn_index, null),
    };
  }

  /**
   * What one thread is doing now. A running command must belong to a live turn, so a command a settled turn
   * left in progress never reads as current work.
   */
  readActivity(threadId: string): ThreadActivity {
    const empty: ThreadActivity = { lastEditAt: null, lastParentMessageAt: null, mode: null, modelWait: null, runningCalls: [] };
    if (!this.database.prepare("SELECT 1 FROM workbench_threads WHERE id = ?").get(threadId)) return empty;
    const running = this.database.prepare(`
      SELECT i.public_id, p.command, tool.tool_name, callable.arguments_json,
        COALESCE(tl.started_at, tl.first_seen_at, i.created_at) AS since
      FROM thread_items i
      JOIN thread_turns tr ON tr.id = i.turn_id
      LEFT JOIN thread_operation_process_sources p ON p.item_id = i.id AND p.state = 'inProgress'
      LEFT JOIN thread_operation_tool_sources tool ON tool.item_id = i.id AND tool.state = 'inProgress'
      LEFT JOIN thread_operation_callable_tool_sources callable ON callable.item_id = i.id
      LEFT JOIN thread_item_timelines tl ON tl.item_id = i.id
      WHERE i.thread_id = @threadId AND tr.state IN ('admitted', 'inProgress') AND (p.item_id IS NOT NULL OR tool.item_id IS NOT NULL)
      ORDER BY since, tr.turn_index, i.item_position LIMIT @limit`).all({ threadId, limit: RUNNING_CALL_LIMIT }) as Array<{
      arguments_json: string | null; command: string | null; public_id: string; since: number; tool_name: string | null;
    }>;
    // Edits are matched in SQL so a long run of reads can never push the newest edit out of a scanned page.
    const edit = this.database.prepare(`
      SELECT MAX(COALESCE(tl.completed_at, tl.last_seen_at, i.created_at)) AS at
      FROM thread_items i
      LEFT JOIN thread_item_timelines tl ON tl.item_id = i.id
      WHERE i.thread_id = @threadId AND (i.type = 'fileChange' OR i.type = 'operation') AND (${editedInSql()})`)
      .get({ threadId }) as { at: number | null };
    // Successful calls only, as the workflow ledger counts them; `mcp_call` reaches either tool too.
    const call = (tool: string, field: string) => `c.server_name IN (${sqlList(WORKBENCH_TOOL_SERVERS)})
      AND c.state = 'completed' AND c.error_text IS NULL AND (
        (c.tool_name = '${tool}' AND json_extract(c.arguments_json, '$.${field}') IS NOT NULL)
        OR (c.tool_name = 'mcp_call' AND json_extract(c.arguments_json, '$.tool') = '${tool}'
          AND json_extract(c.arguments_json, '$.arguments.${field}') IS NOT NULL))`;
    const at = "COALESCE(tl.completed_at, tl.last_seen_at, i.created_at)";
    const from = `FROM thread_items i
      JOIN thread_turns tr ON tr.id = i.turn_id
      JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id
      LEFT JOIN thread_item_timelines tl ON tl.item_id = i.id
      WHERE i.thread_id = @threadId`;
    const mode = this.database.prepare(`
      SELECT COALESCE(json_extract(c.arguments_json, '$.mode'), json_extract(c.arguments_json, '$.arguments.mode')) AS name, ${at} AS since
      ${from} AND ${call(THREAD_STATE_TOOL, "mode")}
      ORDER BY tr.turn_index DESC, i.item_position DESC LIMIT 1`).get({ threadId }) as { name: string; since: number } | undefined;
    const parentMessage = this.database.prepare(`
      SELECT MAX(${at}) AS at ${from} AND ${call(MESSAGE_AGENT_TOOL, "parent")}`).get({ threadId }) as { at: number | null };
    return {
      lastEditAt: edit.at,
      lastParentMessageAt: parentMessage.at,
      mode: mode ? { name: mode.name, since: mode.since } : null,
      modelWait: this.#modelWait(threadId),
      runningCalls: running.map((row): ThreadActivityCall => row.command !== null
        ? { itemId: row.public_id, kind: "shell", label: row.command, since: row.since }
        : {
          itemId: row.public_id, kind: "tool", since: row.since,
          label: readWorkbenchDeferredCall(row.tool_name ?? "", parseArguments(row.arguments_json))?.tool ?? row.tool_name ?? "",
        }),
    };
  }

  /**
   * Only the newest response of a live turn counts: a settled turn's unanswered request, or an older one a later response
   * superseded, is history rather than current waiting.
   */
  #modelWait(threadId: string): ThreadActivity["modelWait"] {
    const newest = this.database.prepare(`
      SELECT mr.requested_at, mr.first_output_at, mr.completed_at
      FROM thread_turn_model_responses mr
      JOIN thread_turns tr ON tr.id = mr.turn_id
      WHERE tr.thread_id = @threadId AND tr.state IN ('admitted', 'inProgress')
      ORDER BY tr.turn_index DESC, COALESCE(mr.requested_at, mr.first_output_at, mr.completed_at) DESC LIMIT 1`).get({ threadId }) as
      { completed_at: number | null; first_output_at: number | null; requested_at: number | null } | undefined;
    return newest?.requested_at != null && newest.first_output_at === null && newest.completed_at === null
      ? { since: newest.requested_at } : null;
  }

  /** Command read actions per process item, so a read-only shell counts as a read rather than a shell. */
  #commandActions(items: readonly ItemRow[]) {
    const ids = items.filter(row => row.type === "operation" && row.command !== null).map(row => row.id);
    const actions = new Map<number, Array<{ kind: string; path: string }>>();
    if (!ids.length) return actions;
    const rows = this.database.prepare(`
      SELECT item_id, action_kind, path FROM thread_process_command_actions
      WHERE item_id IN (SELECT value FROM json_each(@ids)) ORDER BY item_id, action_index`).all({
      ids: JSON.stringify(ids),
    }) as Array<{ action_kind: string; item_id: number; path: string | null }>;
    for (const row of rows) {
      const entry = actions.get(row.item_id) ?? [];
      entry.push({ kind: row.action_kind, path: row.path ?? "" });
      actions.set(row.item_id, entry);
    }
    return actions;
  }

  /** Paths each file-change item changed. */
  #editPaths(items: readonly ItemRow[]) {
    const ids = items.filter(row => row.type === "fileChange").map(row => row.id);
    const paths = new Map<number, string[]>();
    if (!ids.length) return paths;
    const rows = this.database.prepare(`
      SELECT item_id, path FROM thread_file_changes
      WHERE item_id IN (SELECT value FROM json_each(@ids)) ORDER BY item_id, change_index`).all({
      ids: JSON.stringify(ids),
    }) as Array<{ item_id: number; path: string }>;
    for (const row of rows) {
      const entry = paths.get(row.item_id) ?? [];
      entry.push(row.path);
      paths.set(row.item_id, entry);
    }
    return paths;
  }

  #events(
    items: readonly ItemRow[],
    actions: ReadonlyMap<number, Array<{ kind: string; path: string }>>,
    edits: ReadonlyMap<number, string[]>,
    now: number,
  ): ThreadTimelineEvent[] {
    const events: ThreadTimelineEvent[] = [];
    let applied: string | null = null;
    for (const row of items) {
      const base = {
        at: callStart(row), modelResponse: row.model_response, position: row.id,
        turnId: row.turn_id, turnIndex: row.turn_index,
      };
      switch (row.type) {
        case "contextCompaction":
          events.push({ ...base, kind: "compaction", label: "compaction" });
          continue;
        case "userMessage":
          events.push({ ...base, kind: "input", label: row.input_kind === "steer" ? "steer" : "user message" });
          continue;
        case "functionCallOutput":
          if (row.output_namespace === "workbench" && row.output_name === "agent_message") {
            events.push({ ...base, kind: "input", label: "parent message" });
          }
          continue;
        case "questionnaire":
        case "approval":
          events.push({
            ...base, at: row.created_at, kind: "wait",
            ...(row.resolved_at !== null ? { endsAt: row.resolved_at }
              : row.turn_state === "admitted" || row.turn_state === "inProgress" ? { endsAt: now } : {}),
          });
          if (row.interaction_state === "answered") {
            events.push({
              ...base, at: row.resolved_at ?? base.at, kind: "input",
              label: row.type === "approval" ? "approval answer" : "questionnaire answer",
            });
          }
          continue;
        case "assistantMessage":
        case "reasoning":
        case "plan":
          events.push({ ...base, kind: "output", endsAt: callEnd(row, base.at, now) });
          continue;
        case "fileChange": {
          const startedAt = base.at;
          const applied = row.file_change_state === "completed";
          events.push({
            ...base, at: startedAt, kind: "call",
            call: {
              activity: applied ? "edit" : "tool", command: null, endedAt: callEnd(row, startedAt, now), ok: applied,
              paths: edits.get(row.id) ?? [], range: null, startedAt, stoppedByPolicy: false, tool: "patch",
            },
          });
          continue;
        }
        case "operation": {
          const mode = appliedMode(row);
          // Re-selecting the current mode is not a switch, so it must not invent a phase.
          if (mode && mode !== applied) {
            applied = mode;
            events.push({ ...base, kind: "mode", label: `mode ${mode}`, mode });
          }
          const call = this.#call(row, actions.get(row.id) ?? [], now);
          if (call) events.push({ ...base, at: call.startedAt, call, kind: "call" });
          continue;
        }
        default:
          continue;
      }
    }
    return events;
  }

  #call(row: ItemRow, actions: readonly { kind: string; path: string }[], now: number): ThreadTimelineCall | null {
    const startedAt = callStart(row);
    const endedAt = callEnd(row, startedAt, now);
    if (row.process_state !== null) {
      const reads = actions.length && actions.every(action => action.kind === "read" && action.path) ? actions : [];
      return {
        activity: reads.length ? "read" : "shell",
        command: row.command?.trim() || null,
        endedAt,
        ok: row.process_state === "completed",
        paths: reads.map(action => action.path),
        range: null,
        startedAt,
        stoppedByPolicy: (row.error_text ?? "").startsWith(SUBAGENT_SHELL_POLICY_STOP_MARKER),
        tool: reads.length ? "read" : "shell",
      };
    }
    if (row.tool_name === null) return null;
    const rule = toolFileActivityRule({
      callableKind: row.callable_kind, namespace: row.namespace, serverName: row.server_name, toolName: row.tool_name,
    });
    const files = rule ? toolFileActivityPaths(rule, parseArguments(row.arguments_json)) : { paths: [], range: null };
    const applied = edited(row, rule);
    const workbench = row.callable_kind === "mcp" && row.server_name !== null && WORKBENCH_TOOL_SERVERS.includes(row.server_name);
    const deferred = workbench ? readWorkbenchDeferredCall(row.tool_name, parseArguments(row.arguments_json)) : null;
    const longWait = workbench && WORKBENCH_LONG_WAIT_TOOLS.has(deferred?.tool ?? row.tool_name);
    return {
      // A refused or failed edit is not a change; it stays a plain tool call so no waste rule reads it as work.
      activity: rule?.kind === "edit" ? (applied ? "edit" : "tool") : rule?.kind ?? "tool",
      command: null,
      endedAt,
      ok: row.state === "completed",
      paths: files.paths,
      range: rule?.kind === "read" ? files.range : null,
      startedAt,
      stoppedByPolicy: false,
      tool: row.tool_name,
      ...longWait ? {
        longWait: true,
        timingKnown: measuredDuration(row) !== null || (row.started_at !== null
          && (row.completed_at !== null || row.state === "inProgress")),
      } : {},
    };
  }

  /** Latest reported context measurement, as used over its window. */
  #context(threadId: string) {
    const row = this.database.prepare(
      "SELECT last_total_tokens, model_context_window FROM thread_context_usage WHERE thread_id = ?",
    ).get(threadId) as { last_total_tokens: number | null; model_context_window: number | null } | undefined;
    return row?.last_total_tokens && row.model_context_window
      ? { used: row.last_total_tokens, window: row.model_context_window }
      : null;
  }

  /**
   * Usage of the last turn before this window, so the first visible turn prices only its own tokens.
   * The bounded read never wants the whole thread's usage against a short window.
   */
  #baselineUsage(threadId: string, items: readonly ItemRow[]): WorkbenchCumulativeTokenUsage | null {
    const first = items[0];
    if (!first) return null;
    const row = this.database.prepare(`
      SELECT u.cumulative_input_tokens, u.cumulative_cached_input_tokens, u.cumulative_cache_write_input_tokens,
        u.cumulative_output_tokens, u.cumulative_reasoning_output_tokens, u.cumulative_total_tokens
      FROM thread_turns tr JOIN thread_turn_usage u ON u.turn_id = tr.id
      WHERE tr.thread_id = @threadId AND tr.turn_index < @turnIndex AND u.cumulative_total_tokens IS NOT NULL
      ORDER BY tr.turn_index DESC LIMIT 1`).get({ threadId, turnIndex: first.turn_index }) as
      Omit<UsageRow, "admitted_at" | "ended_at" | "harness_id" | "model" | "model_is_mixed" | "native_thread_id" | "turn_id" | "turn_index"> | undefined;
    if (!row || row.cumulative_total_tokens === null) return null;
    return cumulativeUsage({
      cumulative_cache_write_input_tokens: row.cumulative_cache_write_input_tokens ?? 0,
      cumulative_cached_input_tokens: row.cumulative_cached_input_tokens ?? 0,
      cumulative_input_tokens: row.cumulative_input_tokens ?? 0,
      cumulative_output_tokens: row.cumulative_output_tokens ?? 0,
      cumulative_reasoning_output_tokens: row.cumulative_reasoning_output_tokens ?? 0,
      cumulative_total_tokens: row.cumulative_total_tokens,
    });
  }

  /** Usage for the turns this window actually shows, with their real end, so cost lands where each turn ended. */
  #turns(items: readonly ItemRow[], now: number): ThreadTimelineTurn[] {
    if (!items.length) return [];
    return this.#turnRange(items[0]!.thread_id, items[0]!.turn_index, items.at(-1)!.turn_index, now);
  }

  /** Recorded timing and usage of every model response in these turns, oldest request first. */
  #responses(turns: readonly ThreadTimelineTurn[]): ThreadTimelineResponse[] {
    if (!turns.length) return [];
    const rows = this.database.prepare(`
      SELECT turn_id, model_response, requested_at, first_output_at, completed_at,
        input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens
      FROM thread_turn_model_responses WHERE turn_id IN (${turns.map(() => "?").join(", ")})
      ORDER BY COALESCE(requested_at, first_output_at, completed_at)`).all(...turns.map(turn => turn.turnId)) as Array<{
        cache_write_input_tokens: number | null; cached_input_tokens: number | null; completed_at: number | null;
        first_output_at: number | null; input_tokens: number | null; model_response: string; output_tokens: number | null;
        requested_at: number | null; turn_id: string;
      }>;
    return rows.map(row => ({
      completedAt: row.completed_at, firstOutputAt: row.first_output_at, modelResponse: row.model_response,
      requestedAt: row.requested_at, turnId: row.turn_id,
      // Input is what measures context, so a response without it has no usable usage.
      usage: row.input_tokens === null ? null : {
        inputTokens: row.input_tokens, cachedInputTokens: row.cached_input_tokens ?? 0,
        cacheWriteInputTokens: row.cache_write_input_tokens ?? 0, outputTokens: row.output_tokens ?? 0,
      },
    }));
  }

  /** `now` lets a live turn's work run up to this read, like its running calls; null reads turns as they ended. */
  #turnRange(threadId: string, firstIndex: number, lastIndex: number, now: number | null): ThreadTimelineTurn[] {
    const rows = this.database.prepare(`
      SELECT tr.id turn_id, tr.turn_index, tr.harness_id, tr.native_thread_id, COALESCE(tr.started_at, tr.created_at) admitted_at,
        CASE WHEN tr.ended_at IS NULL AND @now IS NOT NULL AND tr.state IN ('admitted', 'inProgress')
          THEN MAX(@now, COALESCE(tr.started_at, tr.created_at))
          ELSE COALESCE(tr.ended_at, tr.started_at, tr.created_at) END ended_at,
        u.model, u.model_is_mixed,
        u.cumulative_input_tokens, u.cumulative_cached_input_tokens, u.cumulative_cache_write_input_tokens,
        u.cumulative_output_tokens, u.cumulative_reasoning_output_tokens, u.cumulative_total_tokens
      FROM thread_turns tr
      LEFT JOIN thread_turn_usage u ON u.turn_id = tr.id
      WHERE tr.thread_id = @threadId AND tr.turn_index BETWEEN @firstIndex AND @lastIndex
      ORDER BY tr.turn_index`).all({ firstIndex, lastIndex, now, threadId }) as UsageRow[];
    const profiles = new Map(new WorkbenchTurnProfileRepository(this.database)
      .read(threadId, rows.map(row => row.turn_id)).map(snapshot => [snapshot.turnId, snapshot]));
    return rows.map(row => ({
      admittedAt: row.admitted_at,
      endedAt: row.ended_at,
      model: row.model,
      modelIsMixed: Boolean(row.model_is_mixed),
      provider: row.harness_id as WorkbenchHarness,
      session: row.native_thread_id,
      turnId: row.turn_id,
      turnIndex: row.turn_index,
      profile: profiles.get(row.turn_id)?.profile ?? null,
      profileSource: profiles.get(row.turn_id)?.profileSource ?? null,
      usage: row.cumulative_total_tokens === null ? null : {
        cacheWriteInputTokens: row.cumulative_cache_write_input_tokens ?? 0,
        cachedInputTokens: row.cumulative_cached_input_tokens ?? 0,
        inputTokens: row.cumulative_input_tokens ?? 0,
        outputTokens: row.cumulative_output_tokens ?? 0,
        reasoningOutputTokens: row.cumulative_reasoning_output_tokens ?? 0,
        totalTokens: row.cumulative_total_tokens,
      },
    }));
  }
}
