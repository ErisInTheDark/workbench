/*
 * Exports:
 * - CommandAuditSelection: whose recorded shell commands an audit reads: exact threads or one whole project.
 * - default WorkbenchCommandAuditRepository: rank finished shell commands (Workbench `shell` calls and native process runs) by
 *   run time, or sum them into time buckets for one command pattern, straight from stored transcript rows.
 */
import type Database from "better-sqlite3";
import type { RemoteCommandAuditQuery, RemoteCommandAuditResult } from "workbench-shared/workbench/network/network-remote-calls";
import { compileShellPattern } from "../../lib/workbench/subagent/subagent-shell-policy.ts";
import { WORKBENCH_TOOL_SERVERS } from "../stats/WorkbenchToolStatsRepository.ts";
import { sqlList } from "./history-fields.ts";

export type CommandAuditSelection = { threadIds: readonly string[] } | { projectId: string };

type Bindings = Record<string, string | number | null>;

const MAX_BUCKETS = 5000;

function selectionSql(selection: CommandAuditSelection, bindings: Bindings) {
  if ("projectId" in selection) {
    bindings.project = selection.projectId;
    return "th.project_id = @project";
  }
  if (!selection.threadIds.length) return "0";
  return `th.id IN (${selection.threadIds.map((threadId, index) => {
    bindings[`thread${index}`] = threadId;
    return `@thread${index}`;
  }).join(",")})`;
}

export default class WorkbenchCommandAuditRepository {
  constructor(private readonly database: Database.Database) {
    const patterns = new Map<string, RegExp>();
    database.function("wb_command_matches", { deterministic: true }, (pattern: string, command: string) => {
      let regex = patterns.get(pattern);
      if (!regex) patterns.set(pattern, regex = compileShellPattern(pattern));
      return regex.test(command) ? 1 : 0;
    });
  }

  read(selection: CommandAuditSelection, query: RemoteCommandAuditQuery): RemoteCommandAuditResult {
    return this.database.transaction(() => {
      const bindings: Bindings = { until: query.until, since: query.since, pattern: query.pattern };
      const scope = selectionSql(selection, bindings);
      const commands = `WITH commands AS (
        SELECT i.id, i.thread_id AS threadId, substr(th.title, 1, 300) AS title, i.created_at AS createdAt,
          COALESCE(p.command, json_extract(c.arguments_json, '$.command')) AS command,
          COALESCE(p.duration_ms, t.duration_ms) AS durationMs,
          COALESCE(p.state, t.state) AS state
        FROM thread_items i
        JOIN workbench_threads th ON th.id = i.thread_id
        LEFT JOIN thread_operation_process_sources p ON p.item_id = i.id
        LEFT JOIN thread_operation_tool_sources t ON t.item_id = i.id AND t.tool_name = 'shell'
        LEFT JOIN thread_operation_callable_tool_sources c ON c.item_id = i.id AND c.tool_name = 'shell'
          AND c.callable_kind = 'mcp' AND c.server_name IN (${sqlList(WORKBENCH_TOOL_SERVERS)})
        WHERE i.type = 'operation' AND (p.item_id IS NOT NULL OR c.item_id IS NOT NULL) AND ${scope}
          AND i.created_at <= @until AND (@since IS NULL OR i.created_at >= @since)
      ), finished AS (
        SELECT * FROM commands WHERE durationMs IS NOT NULL AND typeof(command) = 'text'
          AND (@pattern IS NULL OR wb_command_matches(@pattern, command))
      )`;
      const expiredTurns = (this.database.prepare(`SELECT COUNT(*) AS count FROM thread_turn_payload_retention r
        JOIN thread_turns tr ON tr.id = r.turn_id JOIN workbench_threads th ON th.id = tr.thread_id WHERE ${scope}`)
        .get(bindings) as { count: number }).count;
      if (query.view === "longest") {
        const rows = this.database.prepare(`${commands} SELECT threadId, title, substr(command, 1, 4000) AS command, durationMs, createdAt, state FROM finished
          ORDER BY durationMs DESC, id DESC LIMIT @limit OFFSET @offset`)
          .all({ ...bindings, limit: query.limit, offset: query.offset }) as RemoteCommandAuditResult["rows"];
        return { rows, buckets: [], expiredTurns };
      }
      const buckets = this.database.prepare(`${commands}
        SELECT ((createdAt + CAST(@zone AS INTEGER)) / CAST(@bucket AS INTEGER)) * CAST(@bucket AS INTEGER) - CAST(@zone AS INTEGER) AS start,
          COUNT(*) AS count, SUM(durationMs) AS sumMs,
          MIN(durationMs) AS minMs, MAX(durationMs) AS maxMs
        FROM finished GROUP BY start ORDER BY start DESC LIMIT ${MAX_BUCKETS}`)
        .all({ ...bindings, zone: query.zoneOffsetMs, bucket: query.bucketMs }) as RemoteCommandAuditResult["buckets"];
      return { rows: [], buckets, expiredTurns };
    })();
  }
}
