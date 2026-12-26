/*
 * Exports:
 * - localCapabilities: local server capability singleton.
 * - webSearchExcludedProviders: web search providers the user turned off; any other provider is in rotation.
 * - localCapabilitySchemaHistory: capability storage history.
 */
import { booleanInteger, defineTable, enumText, evolveTable, text } from "workbench-shared/database/schema/schema-definition";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, tableVersion,
} from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const tableV1 = defineTable("workbench_local_capabilities", {
  id: enumText("global").primaryKey(),
  browse_raw_commands_enabled: booleanInteger().notNull(),
});
const tableV2 = evolveTable(tableV1, { add: { web_search_provider: text() } });
const table = evolveTable(tableV2, { drop: ["web_search_provider"] });
const history = defineTableHistory({
  current: table,
  versions: [
    tableVersion({ schemaVersion: releases.externalCatalogues.version, table: tableV1, migration: createTable(tableV1) }),
    tableVersion({
      schemaVersion: releases.webSearchProvider.version,
      table: tableV2,
      migration: addColumns({ from: tableV1, to: tableV2, columns: ["web_search_provider"] }),
    }),
    tableVersion({
      schemaVersion: releases.webSearchExcludedProviders.version, table, migration: rebuildTable({ from: tableV2, to: table }),
    }),
  ],
});
const excluded = defineTable("workbench_web_search_excluded_providers", {
  provider_id: text().primaryKey(),
});
const excludedHistory = defineTableHistory({
  current: excluded,
  versions: [
    tableVersion({ schemaVersion: releases.webSearchExcludedProviders.version, table: excluded, migration: createTable(excluded) }),
  ],
});
export const localCapabilities = history.current;
export const webSearchExcludedProviders = excludedHistory.current;
export const localCapabilitySchemaHistory = defineSubsystemHistory([history, excludedHistory]);
