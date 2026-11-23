/*
 * Exports:
 * - localCapabilities: local server capability singleton, including the chosen web search provider (null picks one at random).
 * - localCapabilitySchemaHistory: capability storage history.
 */
import { booleanInteger, defineTable, enumText, evolveTable, text } from "workbench-shared/database/schema/schema-definition";
import { addColumns, createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const tableV1 = defineTable("workbench_local_capabilities", {
  id: enumText("global").primaryKey(),
  browse_raw_commands_enabled: booleanInteger().notNull(),
});
const table = evolveTable(tableV1, { add: { web_search_provider: text() } });
const history = defineTableHistory({
  current: table,
  versions: [
    tableVersion({ schemaVersion: releases.externalCatalogues.version, table: tableV1, migration: createTable(tableV1) }),
    tableVersion({
      schemaVersion: releases.webSearchProvider.version,
      table,
      migration: addColumns({ from: tableV1, to: table, columns: ["web_search_provider"] }),
    }),
  ],
});
export const localCapabilities = history.current;
export const localCapabilitySchemaHistory = defineSubsystemHistory([history]);
