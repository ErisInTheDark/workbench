/*
 * Exports:
 * - openCodeProviders: each OpenCode provider Workbench's config layer touches: `extend` adds to or overrides a provider defined
 *   elsewhere, `custom` registers one, `erased` hides one.
 * - openCodeProviderEndpoints: a provider's API style and base URL; required for `custom`, an override for `extend`.
 * - openCodeProviderModels: models Workbench adds or overrides (`set`), or hides (`erased`).
 * - openCodeListingMarks: per native folder, the newest session `time.updated` the last finished session listing saw.
 * - openCodeProviderSchemaHistory: OpenCode provider storage history.
 */
import { defineTable, enumText, evolveTable, integer, primaryKey, text } from "workbench-shared/database/schema/schema-definition";
import { addColumns, createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const providers = defineTable("opencode_providers", {
  provider_id: text().primaryKey(),
  kind: enumText("extend", "custom", "erased").notNull(),
  /** Display name override; null keeps the name defined elsewhere, or the id. */
  name: text(),
  created_at: integer().notNull().nonNegative(),
});

const endpoints = defineTable("opencode_provider_endpoints", {
  provider_id: text().primaryKey().references(providers.name, "provider_id", { onDelete: "CASCADE" }),
  api_style: enumText("openai-chat", "openai-responses", "anthropic").notNull(),
  base_url: text().notNull(),
});

const modelsV1 = defineTable("opencode_provider_models", {
  provider_id: text().notNull().references(providers.name, "provider_id", { onDelete: "CASCADE" }),
  model_id: text().notNull(),
  state: enumText("set", "erased").notNull(),
  name: text(),
}, table => ({ constraints: [primaryKey([table.provider_id, table.model_id])] }));
const models = evolveTable(modelsV1, { add: { context_window_tokens: integer().nonNegative() } });

const listingMarks = defineTable("opencode_listing_marks", {
  location_key: text().primaryKey(),
  newest_updated_at: integer().notNull().nonNegative(),
});

const created = <Table extends typeof providers | typeof endpoints | typeof listingMarks>(
  table: Table, schemaVersion: number = releases.openCodeProviderConfig.version,
) => defineTableHistory({
  current: table,
  versions: [tableVersion({ schemaVersion, table, migration: createTable(table) })],
});
const providerHistory = created(providers);
const endpointHistory = created(endpoints);
const listingMarkHistory = created(listingMarks, releases.openCodeListingMarks.version);
const modelHistory = defineTableHistory({
  current: models,
  versions: [
    tableVersion({ schemaVersion: releases.openCodeProviderConfig.version, table: modelsV1, migration: createTable(modelsV1) }),
    tableVersion({
      schemaVersion: releases.openCodeModelContextWindow.version,
      table: models,
      migration: addColumns({ from: modelsV1, to: models, columns: ["context_window_tokens"] }),
    }),
  ],
});

export const openCodeProviders = providerHistory.current;
export const openCodeProviderEndpoints = endpointHistory.current;
export const openCodeProviderModels = modelHistory.current;
export const openCodeListingMarks = listingMarkHistory.current;
export const openCodeProviderSchemaHistory = defineSubsystemHistory([providerHistory, endpointHistory, modelHistory, listingMarkHistory]);
