/*
 * Exports:
 * - default WorkbenchWorkflowLedgerRepository: read what a thread's recent settled Workbench workflow calls, messages to its parent,
 *   subagent settles and waits, answered questionnaires, completed compactions and user-visible agent messages contributed, in transcript order,
 *   anchored by its latest mode however old; and the process documents and tool guards its transcript last set, for converting
 *   threads whose settings predate storage.
 */
import type Database from "better-sqlite3";
import { WORKBENCH_MCP_CALL_TOOL, WORKBENCH_MCP_SERVER_NAME } from "workbench-shared/workbench/mcp/mcp-server-settings";
import { WORKBENCH_TURN_END_MARKER } from "workbench-shared/workbench/thread/thread-turn-end-marker";
import {
  QUESTIONNAIRE_TOOL, readThreadStateSettings, readWorkflowLedgerEntries, SUBAGENT_SETTLE_TOOLS, SUBAGENT_WAIT_TOOL, THREAD_STATE_TOOL,
  type ThreadWorkflowSettings, type WorkflowLedgerEntry,
} from "workbench-shared/workbench/thread/workflow-modes";
import { WORKBENCH_TOOL_SERVERS } from "../stats/WorkbenchToolStatsRepository.ts";

/** Enough for many loops of every checklist and their messages; a longer thread only narrows the window, so gates ask for fresh proofs. */
const LEDGER_ROW_LIMIT = 1000;
/** Turns read per window step, doubling up to the last size; most threads fill their window from their latest turns. */
const FIRST_TURN_BATCH = 16;
const LAST_TURN_BATCH = 1024;
const LEGACY_MODE_TOOL = "mode_set";
/**
 * `proof_of_work` and `mode_set` keep gate windows and modes of threads that filed before thread_state; `message_agent` opens
 * parent-message gates; settles open the coordination and next triage gates; waits open the next refill gate; questionnaires open the
 * next vis round's gate.
 */
const LEDGER_TOOLS = [
  THREAD_STATE_TOOL, "proof_of_work", LEGACY_MODE_TOOL, "message_agent", ...SUBAGENT_SETTLE_TOOLS, SUBAGENT_WAIT_TOOL, QUESTIONNAIRE_TOOL,
];
/** A live thread reaches tools newer than its prefix through `mcp_call`; those calls are recorded under `mcp_call`, so name them here. */
const DEFERRED_CALL = `(c.tool_name = '${WORKBENCH_MCP_CALL_TOOL}' AND json_extract(c.arguments_json, '$.server') = '${WORKBENCH_MCP_SERVER_NAME}')`;

/** Argument fields setting one converted setting; `alwaysEditable` is the retired name for process documents. */
const LEGACY_SETTING_FIELDS: Readonly<Record<keyof ThreadWorkflowSettings, readonly string[]>> = {
  processDocuments: ["processDocuments", "alwaysEditable"],
  guards: ["guards"],
};

type CallRow = { kind: "call"; tool_name: string; arguments_json: string; failed: number };
type LedgerRow =
  | CallRow
  | { kind: "message" | "compaction"; tool_name: null; arguments_json: null; failed: null };

function placeholders(values: readonly unknown[]) {
  return values.map(() => "?").join(", ");
}

export default class WorkbenchWorkflowLedgerRepository {
  constructor(private readonly database: Database.Database, private readonly windowRows = LEDGER_ROW_LIMIT) {}

  read(threadId: string): WorkflowLedgerEntry[] {
    const rows = this.#window(threadId);
    const entries = rows.reverse().flatMap((row): WorkflowLedgerEntry[] => row.kind === "call"
      ? this.#entries(threadId, row)
      : [row.kind === "message" ? { kind: "message", audience: "user" } : { kind: "compaction" }]);
    // The mode the thread entered before the window still governs it; only that entry is kept, so no older proof window reopens.
    if (rows.length < this.windowRows || entries.some(entry => entry.kind === "mode")) return entries;
    const mode = this.#latest(threadId, [THREAD_STATE_TOOL, LEGACY_MODE_TOOL], ["mode"]);
    const anchored = mode ? this.#entries(threadId, mode).filter(entry => entry.kind === "mode") : [];
    return [...anchored, ...entries];
  }

  /** What the thread's latest successful thread_state calls set of each setting, however old; unset ones are empty. */
  readLegacySettings(threadId: string): ThreadWorkflowSettings {
    const setting = <Key extends keyof ThreadWorkflowSettings>(key: Key): ThreadWorkflowSettings[Key] => {
      const row = this.#latest(threadId, [THREAD_STATE_TOOL], LEGACY_SETTING_FIELDS[key]);
      const settings = row ? readThreadStateSettings({ tool: row.tool_name, args: JSON.parse(row.arguments_json) }) : null;
      return settings?.[key] ?? [];
    };
    return { processDocuments: setting("processDocuments"), guards: setting("guards") };
  }

  /**
   * The newest window rows, newest first. Turns are read newest first in growing batches until the window fills, so a long
   * thread reads only its recent turns instead of every item it ever recorded.
   */
  #window(threadId: string): LedgerRow[] {
    const rows: LedgerRow[] = [];
    let before = Number.MAX_SAFE_INTEGER;
    for (let batch = FIRST_TURN_BATCH; rows.length < this.windowRows; batch = Math.min(batch * 2, LAST_TURN_BATCH)) {
      const turns = this.#turns().all(threadId, before, batch) as Array<{ id: string; turn_index: number }>;
      if (!turns.length) break;
      rows.push(...this.#rows().all(
        JSON.stringify(turns.map(turn => turn.id)), threadId, ...WORKBENCH_TOOL_SERVERS, ...LEDGER_TOOLS, ...LEDGER_TOOLS,
        threadId, WORKBENCH_TURN_END_MARKER, threadId, this.windowRows - rows.length,
      ) as LedgerRow[]);
      before = turns.at(-1)!.turn_index;
    }
    return rows;
  }

  #turnsStatement: Database.Statement | null = null;
  #turns() {
    return this.#turnsStatement ??= this.database.prepare(`
      SELECT id, turn_index FROM thread_turns WHERE thread_id = ? AND turn_index < ? ORDER BY turn_index DESC LIMIT ?
    `);
  }

  #rowsStatement: Database.Statement | null = null;
  /** Ledger rows within the given turns, newest first. */
  #rows() {
    return this.#rowsStatement ??= this.database.prepare(`
      WITH turns AS (SELECT tr.id, tr.turn_index FROM thread_turns tr WHERE tr.id IN (SELECT value FROM json_each(?)))
      SELECT kind, tool_name, arguments_json, failed FROM (
        SELECT 'call' AS kind, c.tool_name, c.arguments_json, (c.state <> 'completed' OR c.error_text IS NOT NULL) AS failed,
          tr.turn_index, i.item_position
        FROM turns tr
        JOIN thread_items i ON i.thread_id = ? AND i.turn_id = tr.id
        JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id
        WHERE c.callable_kind = 'mcp' AND c.server_name IN (${placeholders(WORKBENCH_TOOL_SERVERS)})
          AND (c.tool_name IN (${placeholders(LEDGER_TOOLS)}) OR ${DEFERRED_CALL} AND json_extract(c.arguments_json, '$.tool') IN (${placeholders(LEDGER_TOOLS)}))
          AND c.state IN ('completed', 'failed')
        UNION ALL
        SELECT 'message', NULL, NULL, NULL, tr.turn_index, i.item_position
        FROM turns tr
        JOIN thread_items i ON i.thread_id = ? AND i.turn_id = tr.id
        JOIN thread_item_assistant_messages a ON a.item_id = i.id
        WHERE trim(a.text, ' ' || char(9, 10, 13)) NOT IN ('', ?)
        UNION ALL
        SELECT 'compaction', NULL, NULL, NULL, tr.turn_index, i.item_position
        FROM turns tr
        JOIN thread_items i ON i.thread_id = ? AND i.turn_id = tr.id
        JOIN thread_item_context_compactions k ON k.item_id = i.id
        WHERE k.state = 'completed'
      )
      ORDER BY turn_index DESC, item_position DESC
      LIMIT ?
    `);
  }

  #entries(threadId: string, row: CallRow) {
    return readWorkflowLedgerEntries({ threadId, tool: row.tool_name, args: JSON.parse(row.arguments_json), failed: row.failed !== 0 });
  }

  /** The latest successful call of `tools`, directly or through `mcp_call`, that sent any of `fields`. */
  #latest(threadId: string, tools: readonly string[], fields: readonly string[]): CallRow | undefined {
    const direct = fields.map(field => `json_extract(c.arguments_json, '$.${field}') IS NOT NULL`).join(" OR ");
    const deferred = fields.map(field => `json_extract(c.arguments_json, '$.arguments.${field}') IS NOT NULL`).join(" OR ");
    return this.database.prepare(`
      SELECT 'call' AS kind, c.tool_name, c.arguments_json, 0 AS failed
      FROM thread_items i
      JOIN thread_turns tr ON tr.id = i.turn_id
      JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id
      WHERE i.thread_id = ? AND c.callable_kind = 'mcp' AND c.server_name IN (${placeholders(WORKBENCH_TOOL_SERVERS)})
        AND c.state = 'completed' AND c.error_text IS NULL AND (
          (c.tool_name IN (${placeholders(tools)}) AND (${direct}))
          OR (${DEFERRED_CALL} AND json_extract(c.arguments_json, '$.tool') IN (${placeholders(tools)}) AND (${deferred}))
        )
      ORDER BY tr.turn_index DESC, i.item_position DESC
      LIMIT 1
    `).get(threadId, ...WORKBENCH_TOOL_SERVERS, ...tools, ...tools) as CallRow | undefined;
  }
}
