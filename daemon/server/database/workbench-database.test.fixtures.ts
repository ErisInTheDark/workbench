/*
 * Exports:
 * - WorkbenchDatabasePort: the controller's statement-level reads and writes, as narrowed stores take them.
 * - memoryWorkbenchDatabase: an in-memory SQLite stand-in for that port over the given tables, typed as the real controller's methods.
 */
import Database from "better-sqlite3";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable, type CurrentTableDefinition } from "workbench-shared/database/schema/schema-definition";
import type WorkbenchDatabaseController from "./WorkbenchDatabaseController";

export type WorkbenchDatabasePort = Pick<WorkbenchDatabaseController, "query" | "executeTransaction">;

export function memoryWorkbenchDatabase(definitions: readonly CurrentTableDefinition[]): WorkbenchDatabasePort {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  const tables = Object.fromEntries(definitions.map(table => [table.name, table] as const));
  for (const table of definitions) database.exec(renderCreateTable(table));
  return {
    query: async <Row extends WorkbenchDatabaseRow>(statement: Parameters<WorkbenchDatabasePort["query"]>[0]) => {
      const compiled = compileWorkbenchDatabaseStatement(tables, statement);
      return database.prepare(compiled.sql).all(...compiled.parameters) as Row[];
    },
    executeTransaction: async statements => database.transaction(() => {
      let changes = 0;
      for (const statement of statements) {
        const compiled = compileWorkbenchDatabaseStatement(tables, statement);
        changes += database.prepare(compiled.sql).run(...compiled.parameters).changes;
      }
      return { changes };
    })(),
  };
}
