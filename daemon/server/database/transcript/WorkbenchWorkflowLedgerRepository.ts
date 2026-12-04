/*
 * Exports:
 * - default WorkbenchWorkflowLedgerRepository: read what a thread's recent settled Workbench workflow calls, messages to its parent,
 *   subagent settles, answered questionnaires, completed compactions and user-visible agent messages contributed, in transcript order,
 *   anchored by its latest mode, process document list and tool guards however old.
 */
import type Database from "better-sqlite3";
import { WORKBENCH_MCP_SERVER_NAME } from "workbench-shared/workbench/mcp/mcp-server-settings";
import { WORKBENCH_TURN_END_MARKER } from "workbench-shared/workbench/thread/thread-turn-end-marker";
import {
  QUESTIONNAIRE_TOOL, readWorkflowLedgerEntries, SUBAGENT_SETTLE_TOOLS, THREAD_STATE_TOOL, type WorkflowLedgerEntry,
} from "workbench-shared/workbench/thread/workflow-modes";
import { WORKBENCH_TOOL_SERVERS } from "../stats/WorkbenchToolStatsRepository.ts";

/** Enough for many loops of every checklist and their messages; a longer thread only narrows the window, so gates ask for fresh proofs. */
const LEDGER_ROW_LIMIT = 1000;
const LEGACY_MODE_TOOL = "mode_set";
/**
 * `proof_of_work` and `mode_set` keep gate windows and modes of threads that filed before thread_state; `message_agent` opens
 * parent-message gates; settles open the coordination gate; questionnaires open the next vis round's gate.
 */
const LEDGER_TOOLS = [THREAD_STATE_TOOL, "proof_of_work", LEGACY_MODE_TOOL, "message_agent", ...SUBAGENT_SETTLE_TOOLS, QUESTIONNAIRE_TOOL];
/** A live thread reaches tools newer than its prefix through `mcp_call`; those calls are recorded under `mcp_call`, so name them here. */
const DEFERRED_CALL = `(c.tool_name = 'mcp_call' AND json_extract(c.arguments_json, '$.server') = '${WORKBENCH_MCP_SERVER_NAME}')`;

interface Anchor {
  readonly kind: WorkflowLedgerEntry["kind"];
  readonly tools: readonly string[];
  /** Argument fields setting it; `alwaysEditable` is the retired name for process documents. */
  readonly fields: readonly string[];
}

/**
 * State the thread set before the window still governs it, so the window narrows only gate history. Only the anchored entry is
 * kept, so no older proof window reopens.
 */
const ANCHORS: readonly Anchor[] = [
  { kind: "mode", tools: [THREAD_STATE_TOOL, LEGACY_MODE_TOOL], fields: ["mode"] },
  { kind: "processDocuments", tools: [THREAD_STATE_TOOL], fields: ["processDocuments", "alwaysEditable"] },
  { kind: "guards", tools: [THREAD_STATE_TOOL], fields: ["guards"] },
];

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
    const rows = this.database.prepare(`
      SELECT kind, tool_name, arguments_json, failed FROM (
        SELECT 'call' AS kind, c.tool_name, c.arguments_json, (c.state <> 'completed' OR c.error_text IS NOT NULL) AS failed,
          tr.turn_index, i.item_position
        FROM thread_items i
        JOIN thread_turns tr ON tr.id = i.turn_id
        JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id
        WHERE i.thread_id = ? AND c.callable_kind = 'mcp' AND c.server_name IN (${placeholders(WORKBENCH_TOOL_SERVERS)})
          AND (c.tool_name IN (${placeholders(LEDGER_TOOLS)}) OR ${DEFERRED_CALL} AND json_extract(c.arguments_json, '$.tool') IN (${placeholders(LEDGER_TOOLS)}))
          AND c.state IN ('completed', 'failed')
        UNION ALL
        SELECT 'message', NULL, NULL, NULL, tr.turn_index, i.item_position
        FROM thread_items i
        JOIN thread_turns tr ON tr.id = i.turn_id
        JOIN thread_item_assistant_messages a ON a.item_id = i.id
        WHERE i.thread_id = ? AND trim(a.text, ' ' || char(9, 10, 13)) NOT IN ('', ?)
        UNION ALL
        SELECT 'compaction', NULL, NULL, NULL, tr.turn_index, i.item_position
        FROM thread_items i
        JOIN thread_turns tr ON tr.id = i.turn_id
        JOIN thread_item_context_compactions k ON k.item_id = i.id
        WHERE i.thread_id = ? AND k.state = 'completed'
      )
      ORDER BY turn_index DESC, item_position DESC
      LIMIT ?
    `).all(
      threadId, ...WORKBENCH_TOOL_SERVERS, ...LEDGER_TOOLS, ...LEDGER_TOOLS, threadId, WORKBENCH_TURN_END_MARKER, threadId, this.windowRows,
    ) as LedgerRow[];
    const entries = rows.reverse().flatMap((row): WorkflowLedgerEntry[] => row.kind === "call"
      ? this.#entries(threadId, row)
      : [row.kind === "message" ? { kind: "message", audience: "user" } : { kind: "compaction" }]);
    if (rows.length < this.windowRows) return entries;
    const anchored = ANCHORS.filter(anchor => !entries.some(entry => entry.kind === anchor.kind)).flatMap(anchor => this.#latest(threadId, anchor));
    return [...anchored, ...entries];
  }

  #entries(threadId: string, row: CallRow) {
    return readWorkflowLedgerEntries({ threadId, tool: row.tool_name, args: JSON.parse(row.arguments_json), failed: row.failed !== 0 });
  }

  #latest(threadId: string, anchor: Anchor): WorkflowLedgerEntry[] {
    const direct = anchor.fields.map(field => `json_extract(c.arguments_json, '$.${field}') IS NOT NULL`).join(" OR ");
    const deferred = anchor.fields.map(field => `json_extract(c.arguments_json, '$.arguments.${field}') IS NOT NULL`).join(" OR ");
    const row = this.database.prepare(`
      SELECT 'call' AS kind, c.tool_name, c.arguments_json, 0 AS failed
      FROM thread_items i
      JOIN thread_turns tr ON tr.id = i.turn_id
      JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id
      WHERE i.thread_id = ? AND c.callable_kind = 'mcp' AND c.server_name IN (${placeholders(WORKBENCH_TOOL_SERVERS)})
        AND c.state = 'completed' AND c.error_text IS NULL AND (
          (c.tool_name IN (${placeholders(anchor.tools)}) AND (${direct}))
          OR (${DEFERRED_CALL} AND json_extract(c.arguments_json, '$.tool') IN (${placeholders(anchor.tools)}) AND (${deferred}))
        )
      ORDER BY tr.turn_index DESC, i.item_position DESC
      LIMIT 1
    `).get(threadId, ...WORKBENCH_TOOL_SERVERS, ...anchor.tools, ...anchor.tools) as CallRow | undefined;
    return row ? this.#entries(threadId, row).filter(entry => entry.kind === anchor.kind) : [];
  }
}
