/*
 * Exports:
 * - retireAgentSource: end a table history at the library-only release without its `agent_source` column, clearing each
 *   project agent path that column marked.
 */
import databaseReleases from "./releases.ts";
import { evolveTable, literal, type ColumnMap, type TableDefinition } from "../../../database/schema/schema-definition.ts";
import { defineTableHistory, rebuildTable, tableVersion, type TableHistory } from "../../../database/schema/schema-history.ts";

export function retireAgentSource<Name extends string, Columns extends ColumnMap>(
  history: TableHistory<TableDefinition<Name, Columns>>,
): TableHistory<TableDefinition<Name, Omit<Columns, "agent_source">>> {
  const previous: TableDefinition = history.versions.at(-1)!.table;
  const current = evolveTable(previous, { drop: ["agent_source"] });
  return defineTableHistory<TableDefinition>({
    current,
    versions: [
      ...history.versions,
      tableVersion({
        schemaVersion: databaseReleases.libraryAgentsOnly.version, table: current,
        migration: rebuildTable({
          from: previous, to: current,
          map: ({ from, expression }) => ({
            agent_path: expression.text`CASE WHEN ${from.agent_source!} = ${literal("project")} THEN NULL ELSE ${from.agent_path!} END`,
          }),
        }),
      }),
    ],
  }) as TableHistory<TableDefinition<Name, Omit<Columns, "agent_source">>>;
}
