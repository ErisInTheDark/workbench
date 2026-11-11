/*
 * Exports:
 * - default WorkbenchHistoryChangeLog: writer-connection TEMP triggers marking every item or retained narrative whose searchable
 *   text changed, drained by the history index's owner before each search.
 */
import type Database from "better-sqlite3";
import { HISTORY_FIELD_TABLES } from "./history-fields.ts";

const MARK = "INSERT INTO history_index_dirty (message_key) VALUES ($1) ON CONFLICT DO NOTHING;";
const MARKING_TRIGGERS: Record<string, string> = Object.fromEntries([
  ...HISTORY_FIELD_TABLES.flatMap(table => [
    [`history_${table}_insert`, `AFTER INSERT ON main.${table} BEGIN #NEW.item_id# END`],
    [`history_${table}_update`, `AFTER UPDATE ON main.${table} BEGIN #OLD.item_id# #NEW.item_id# END`],
    [`history_${table}_delete`, `AFTER DELETE ON main.${table} BEGIN #OLD.item_id# END`],
  ]),
  ["history_retained_insert", "AFTER INSERT ON main.workbench_search_narratives BEGIN #-NEW.id# END"],
  ["history_retained_delete", "AFTER DELETE ON main.workbench_search_narratives BEGIN #-OLD.id# END"],
]);

/**
 * TEMP triggers fire only on the connection that created them, so the log lives on the connection that writes transcripts.
 * Marks commit with the write that made them. Keys are thread item ids for live items and negated
 * `workbench_search_narratives` ids for retained narrative.
 */
export default class WorkbenchHistoryChangeLog {
  private readonly statements;

  constructor(private readonly database: Database.Database) {
    // A newer log on the same connection replaces any earlier one; its marks belong to an index that is rebuilt anyway.
    database.exec(`
      DROP TABLE IF EXISTS temp.history_index_dirty;
      ${Object.keys(MARKING_TRIGGERS).map(name => `DROP TRIGGER IF EXISTS temp.${name};`).join("\n")}
      CREATE TEMP TABLE history_index_dirty (message_key INTEGER PRIMARY KEY);
      ${Object.entries(MARKING_TRIGGERS).map(([name, body]) => `CREATE TEMP TRIGGER ${name} ${body.replaceAll(
        // Not OR IGNORE: an outer upsert's DO UPDATE overrides a trigger's OR policy with ABORT, failing settlement.
        /#([^#]+)#/gu, MARK,
      )};`).join("\n")}
    `);
    this.statements = {
      read: database.prepare("SELECT message_key FROM history_index_dirty").pluck(),
      clear: database.prepare("DELETE FROM history_index_dirty"),
    };
  }

  /** Every key marked since the last drain, removed from the log. */
  drain(): number[] {
    return this.database.transaction(() => {
      const keys = this.statements.read.all() as number[];
      if (keys.length) this.statements.clear.run();
      return keys;
    })();
  }
}
