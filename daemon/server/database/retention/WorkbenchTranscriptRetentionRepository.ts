/*
 * Exports:
 * - WorkbenchTranscriptRetentionCutoffs: expiry clocks and observed threads excluded from whole-turn expiry.
 * - default WorkbenchTranscriptRetentionRepository: aggregate durable tool facts, record expiring turns' work, keep expiring narrative searchable, and expire
 *   eligible result payloads in one atomic step and whole turns in bounded atomic batches. Results expire once their thread
 *   settles, or once old and superseded by a later meaningful turn; user file messages' results are narrative and stay with their turn.
 */
import type Database from "better-sqlite3";
import { purgeArchivedSearchNarrative, retainSearchNarrative } from "../history/WorkbenchHistoryIndex.ts";
import { WORKBENCH_TOOL_SERVERS } from "../stats/WorkbenchToolStatsRepository.ts";
import WorkbenchTurnWorkRepository from "../stats/WorkbenchTurnWorkRepository.ts";
import { USER_FILE_MESSAGE_TOOL } from "workbench-shared/workbench/thread/user-file-message";
import {
  agentMessageInputSql,
  agentMessageOutputSql,
  registerTranscriptAgentMessageFunction,
} from "../transcript/transcript-agent-message-sql.ts";

export interface WorkbenchTranscriptRetentionCutoffs {
  expiredAt: number;
  resultCutoff: number;
  transcriptCutoff: number;
  observedThreadIds?: readonly string[];
}

const DAY_MS = 86_400_000;
const WORKBENCH_TOOL_SERVERS_SQL = WORKBENCH_TOOL_SERVERS.map(server => `'${server}'`).join(", ");

/** Agent wake-up turns made only of these items never become a thread's latest meaningful turn. */
const TRIVIAL_ITEM_SQL = `(
  later_item.type IN ('reasoning', 'assistantMessage')
  OR (later_item.type = 'userMessage' AND ${agentMessageInputSql("later_item")})
  OR (later_item.type = 'functionCallOutput' AND ${agentMessageOutputSql("later_item")})
  OR (later_item.type = 'operation' AND EXISTS (SELECT 1 FROM thread_operation_callable_tool_sources task
    WHERE task.item_id = later_item.id AND task.server_name IN (${WORKBENCH_TOOL_SERVERS_SQL}) AND (task.tool_name = 'task_completed'
      OR (task.tool_name = 'thread_state' AND json_extract(task.arguments_json, '$.status') = 'completed'))))
)`;

/** A user file message's result is what the user read, so it stays like commentary text. */
const USER_FILE_MESSAGE_SQL = `COALESCE(callable.server_name IN (${WORKBENCH_TOOL_SERVERS_SQL}) AND (callable.tool_name = '${USER_FILE_MESSAGE_TOOL}'
  OR (callable.tool_name = 'mcp_call' AND json_extract(callable.arguments_json, '$.tool') = '${USER_FILE_MESSAGE_TOOL}')), 0)`;

const LATEST_MEANINGFUL_TURN_SQL = `(
  SELECT later.turn_index FROM thread_turns later
  WHERE later.thread_id = item.thread_id AND EXISTS (
    SELECT 1 FROM thread_items later_item WHERE later_item.turn_id = later.id AND NOT ${TRIVIAL_ITEM_SQL}
  )
  ORDER BY later.turn_index DESC LIMIT 1
)`;

export default class WorkbenchTranscriptRetentionRepository {
  constructor(private readonly database: Database.Database) {
    registerTranscriptAgentMessageFunction(database);
  }

  /** Expires every eligible result payload and purges narrative of archived threads; returns the results expired. */
  expireResultPayloads(cutoffs: Pick<WorkbenchTranscriptRetentionCutoffs, "expiredAt" | "resultCutoff">) {
    return this.database.transaction(() => {
      const expired = this.expireResults(cutoffs.resultCutoff, cutoffs.expiredAt);
      purgeArchivedSearchNarrative(this.database);
      return expired;
    })();
  }

  /**
   * Expires at most `maxTurns` whole eligible turns as one atomic batch; returns how many it expired, so fewer than
   * `maxTurns` means none are left. Each turn's items cascade through every item table, so batches bound the writer hold.
   */
  expireTurnPayloads(cutoffs: Omit<WorkbenchTranscriptRetentionCutoffs, "resultCutoff">, maxTurns: number) {
    return this.database.transaction(() => this.expireTranscripts(
      cutoffs.transcriptCutoff, cutoffs.expiredAt, cutoffs.observedThreadIds ?? [], maxTurns,
    ))();
  }

  private aggregateCandidateResults(where: string, parameters: Record<string, number | string>) {
    this.database.prepare(`
      INSERT INTO thread_tool_daily_aggregates
        (project_id, thread_id, day, tool_name, call_count, failure_count)
      SELECT thread.project_id, item.thread_id, CAST(item.created_at / ${DAY_MS} AS INTEGER) day,
        callable.tool_name, COUNT(*), SUM(callable.state = 'failed')
      FROM thread_items item
      JOIN workbench_threads thread ON thread.id = item.thread_id
      JOIN thread_operation_callable_tool_sources callable ON callable.item_id = item.id
      LEFT JOIN thread_item_payload_retention retained ON retained.item_id = item.id
      WHERE callable.server_name IN (${WORKBENCH_TOOL_SERVERS_SQL})
        AND callable.state IN ('completed', 'failed')
        AND ${where}
      GROUP BY project_id, thread_id, day, tool_name
      ON CONFLICT(project_id, thread_id, day, tool_name) DO UPDATE SET
        call_count = call_count + excluded.call_count,
        failure_count = failure_count + excluded.failure_count
    `).run(parameters);
  }

  private expireResults(cutoff: number, expiredAt: number) {
    const inserted = this.database.prepare(`
      INSERT OR IGNORE INTO thread_item_payload_retention(item_id, expired_at)
      SELECT item.id, @expiredAt
      FROM thread_items item
      JOIN thread_turns turn ON turn.id = item.turn_id
      LEFT JOIN workbench_thread_retention thread ON thread.thread_id = item.thread_id
      LEFT JOIN thread_item_payload_retention retained ON retained.item_id = item.id
      LEFT JOIN thread_operation_process_sources process ON process.item_id = item.id
      LEFT JOIN thread_operation_callable_tool_sources callable ON callable.item_id = item.id
      LEFT JOIN thread_callable_mcp_results mcp ON mcp.item_id = item.id
      LEFT JOIN thread_callable_dynamic_content dynamic ON dynamic.item_id = item.id
      LEFT JOIN thread_item_tool_outputs output ON output.item_id = item.id
      WHERE retained.item_id IS NULL AND (
        (process.output_text IS NOT NULL AND process.state NOT IN ('queued', 'inProgress'))
        OR (mcp.item_id IS NOT NULL AND callable.state IN ('completed', 'failed') AND NOT ${USER_FILE_MESSAGE_SQL})
        OR (dynamic.item_id IS NOT NULL AND callable.state IN ('completed', 'failed'))
        OR output.item_id IS NOT NULL
      ) AND (
        thread.settled_at IS NOT NULL
        OR (item.created_at < @cutoff AND turn.turn_index < ${LATEST_MEANINGFUL_TURN_SQL})
      )
    `).run({ cutoff, expiredAt }).changes;
    if (!inserted) return 0;
    this.aggregateCandidateResults("retained.expired_at = @expiredAt", { expiredAt });
    this.database.exec(`
      UPDATE thread_operation_process_sources SET output_text = NULL
      WHERE item_id IN (
        SELECT item_id FROM thread_item_payload_retention WHERE expired_at = ${expiredAt}
      );
      DELETE FROM thread_callable_mcp_results
      WHERE item_id IN (
        SELECT item_id FROM thread_item_payload_retention WHERE expired_at = ${expiredAt}
      );
      DELETE FROM thread_callable_dynamic_content
      WHERE item_id IN (
        SELECT item_id FROM thread_item_payload_retention WHERE expired_at = ${expiredAt}
      );
      DELETE FROM thread_tool_output_parts
      WHERE item_id IN (
        SELECT item_id FROM thread_item_payload_retention WHERE expired_at = ${expiredAt}
      );
      UPDATE thread_item_tool_outputs SET body_kind = 'text', body_text = ''
      WHERE item_id IN (
        SELECT item_id FROM thread_item_payload_retention WHERE expired_at = ${expiredAt}
      );
    `);
    return inserted;
  }

  private expireTranscripts(cutoff: number, expiredAt: number, observedThreadIds: readonly string[], maxTurns: number) {
    // Earlier batches share `expiredAt`, so this batch is addressed by its own turn ids.
    const expiring = this.database.prepare(`
      INSERT OR IGNORE INTO thread_turn_payload_retention(turn_id, expired_at)
      SELECT turn.id, @expiredAt
      FROM thread_turns turn
      JOIN workbench_thread_retention retention ON retention.thread_id = turn.thread_id
      LEFT JOIN thread_turn_payload_retention expired ON expired.turn_id = turn.id
      WHERE retention.settled_at < @cutoff AND expired.turn_id IS NULL
        AND turn.thread_id NOT IN (SELECT value FROM json_each(@observedThreadIds))
      LIMIT @maxTurns
      RETURNING turn_id
    `).pluck().all({ cutoff, expiredAt, maxTurns, observedThreadIds: JSON.stringify(observedThreadIds) });
    if (!expiring.length) return 0;
    const turnIds = JSON.stringify(expiring);
    const batch = "SELECT value FROM json_each(@turnIds)";
    this.aggregateCandidateResults(`retained.item_id IS NULL AND item.turn_id IN (${batch})`, { turnIds });
    new WorkbenchTurnWorkRepository(this.database).record(expiring as string[], expiredAt);
    retainSearchNarrative(this.database, "SELECT value FROM json_each(?)", [turnIds]);
    this.database.prepare(`DELETE FROM transcript_native_records WHERE turn_id IN (${batch})`).run({ turnIds });
    this.database.prepare(`DELETE FROM thread_items WHERE turn_id IN (${batch})`).run({ turnIds });
    return expiring.length;
  }
}
