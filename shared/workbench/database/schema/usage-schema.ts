/*
 * Exports:
 * - threadTurnUsage: observed model context and cumulative turn counters.
 * - threadContextUsage: latest reported context measurement, independent of cumulative accounting.
 * - threadUsageModelAttributions: inferred model attribution.
 * - accountRateLimitAccounts: provider accounts quota samples belong to, by fingerprint.
 * - accountRateLimitSamples: dated account quota samples.
 * - accountRateLimitWindows: quota windows belonging to samples.
 * - gitClaimSessions: claim lifetimes.
 * - gitClaimThreadFileDays: daily claim activity.
 * - threadToolDailyAggregates: permanent compact call and failure totals for expired tool payloads.
 * - threadTurnWork: ended turns whose work is recorded, with the user messages and steers they received.
 * - threadTurnModeWork: wait-excluded work time per workflow mode a recorded turn passed through.
 * - threadTurnModeEdits: files a recorded turn edited, per mode work segment.
 * - threadTurnModelResponses: request, first-output and completion times and token usage per model response.
 * - usageTables: current usage table registry.
 * - UsageSchemaRows: usage row types.
 * - usageSchemaHistory: additive and conversion steps.
 */
import databaseReleases from "./releases.ts";
import { ownProjectReferences } from "./project-schema.ts";
import { workbenchHarnesses } from "./core-schema.ts";
import {
  booleanInteger,
  check,
  defineTable,
  evolveTable,
  enumText,
  index,
  integer,
  literal,
  primaryKey,
  sql,
  text,
  unique,
  type SelectRow,
  type TableDefinition,
} from "../../../database/schema/schema-definition.ts";
import {
  addColumns,
  createTable,
  copyDistinctValues,
  defineSubsystemHistory,
  defineTableHistory,
  rebuildTable,
  retireTableHistory,
  sqlData,
  tableVersion,
  type TableHistory,
} from "../../../database/schema/schema-history.ts";

function initialHistory<Table extends TableDefinition>(table: Table, schemaVersion: number = databaseReleases.usage.version) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({ migration: createTable(table), schemaVersion, table })],
  });
}

/** The registered final version a later migration must start from; a history's `current` is a published copy. */
function finalTable<Table extends TableDefinition>(history: TableHistory<Table>) {
  return history.versions.at(-1)!.table as Table;
}

const threadTurnUsageV1 = defineTable("thread_turn_usage", {
  turn_id: text().primaryKey().references("thread_turns", "id", { onDelete: "CASCADE" }),
  model: text(),
  service_tier: text(),
  input_tokens: integer().nonNegative(),
  cached_input_tokens: integer().nonNegative(),
  cache_write_input_tokens: integer().nonNegative(),
  output_tokens: integer().nonNegative(),
  reasoning_output_tokens: integer().nonNegative(),
  total_tokens: integer().nonNegative(),
  context_observed_at: integer(),
  usage_observed_at: integer(),
}, (table) => ({
  constraints: [
    check(sql`${table.service_tier} IS NULL OR ${table.service_tier} IN (${literal("fast")}, ${literal("priority")}, ${literal("standard")})`),
  ],
}));
const threadTurnUsageV2 = defineTable("thread_turn_usage", {
  turn_id: text().primaryKey().references("thread_turns", "id", { onDelete: "CASCADE" }),
  model: text(),
  service_tier: text(),
  cumulative_input_tokens: integer().nonNegative(),
  cumulative_cached_input_tokens: integer().nonNegative(),
  cumulative_cache_write_input_tokens: integer().nonNegative(),
  cumulative_output_tokens: integer().nonNegative(),
  cumulative_reasoning_output_tokens: integer().nonNegative(),
  cumulative_total_tokens: integer().nonNegative(),
  usage_data_version: integer().nonNegative(),
  context_observed_at: integer(),
  usage_observed_at: integer(),
}, (table) => ({
  constraints: [
    check(sql`${table.service_tier} IS NULL OR ${table.service_tier} IN (${literal("fast")}, ${literal("priority")}, ${literal("standard")})`),
    check(sql`(${table.usage_data_version} IS NULL AND ${table.cumulative_input_tokens} IS NULL
      AND ${table.cumulative_cached_input_tokens} IS NULL AND ${table.cumulative_cache_write_input_tokens} IS NULL
      AND ${table.cumulative_output_tokens} IS NULL AND ${table.cumulative_reasoning_output_tokens} IS NULL
      AND ${table.cumulative_total_tokens} IS NULL AND ${table.usage_observed_at} IS NULL)
      OR (${table.usage_data_version} IS NOT NULL AND ${table.cumulative_input_tokens} IS NOT NULL
      AND ${table.cumulative_cached_input_tokens} IS NOT NULL AND ${table.cumulative_cache_write_input_tokens} IS NOT NULL
      AND ${table.cumulative_output_tokens} IS NOT NULL AND ${table.cumulative_reasoning_output_tokens} IS NOT NULL
      AND ${table.cumulative_total_tokens} IS NOT NULL AND ${table.usage_observed_at} IS NOT NULL)`),
  ],
}));
const threadTurnUsageV3 = evolveTable(threadTurnUsageV2, {
  add: { model_is_mixed: booleanInteger().notNull().default(0) },
});
const threadTurnUsageHistory = defineTableHistory({
  current: threadTurnUsageV3,
  versions: [
    tableVersion({ migration: createTable(threadTurnUsageV1), schemaVersion: databaseReleases.usage.version, table: threadTurnUsageV1 }),
    tableVersion({
      migration: rebuildTable({
        from: threadTurnUsageV1,
        map: ({ expression }) => ({ usage_observed_at: expression.integer`NULL` }),
        to: threadTurnUsageV2,
      }),
      schemaVersion: databaseReleases.usageImportDetails.version,
      table: threadTurnUsageV2,
    }),
    tableVersion({
      migration: addColumns({ from: threadTurnUsageV2, to: threadTurnUsageV3, columns: ["model_is_mixed"] }),
      schemaVersion: databaseReleases.mixedModelUsage.version,
      table: threadTurnUsageV3,
    }),
  ],
});
export const threadTurnUsage = threadTurnUsageHistory.current;

const threadContextUsageV1 = defineTable("thread_context_usage", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  state: enumText("reported", "unavailable").notNull(),
  model_context_window: integer().nonNegative(),
  last_input_tokens: integer().nonNegative(),
  last_cached_input_tokens: integer().nonNegative(),
  last_cache_write_input_tokens: integer().nonNegative(),
  last_output_tokens: integer().nonNegative(),
  last_reasoning_output_tokens: integer().nonNegative(),
  last_total_tokens: integer().nonNegative(),
  total_input_tokens: integer().nonNegative(),
  total_cached_input_tokens: integer().nonNegative(),
  total_cache_write_input_tokens: integer().nonNegative(),
  total_output_tokens: integer().nonNegative(),
  total_reasoning_output_tokens: integer().nonNegative(),
  total_tokens: integer().nonNegative(),
}, (table) => ({
  constraints: [
    check(sql`${table.model_context_window} IS NULL OR ${table.model_context_window} > 0`),
    check(sql`(${table.state} = ${literal("unavailable")}
      AND ${table.model_context_window} IS NULL AND ${table.last_input_tokens} IS NULL
      AND ${table.last_cached_input_tokens} IS NULL AND ${table.last_cache_write_input_tokens} IS NULL
      AND ${table.last_output_tokens} IS NULL AND ${table.last_reasoning_output_tokens} IS NULL
      AND ${table.last_total_tokens} IS NULL AND ${table.total_input_tokens} IS NULL
      AND ${table.total_cached_input_tokens} IS NULL AND ${table.total_cache_write_input_tokens} IS NULL
      AND ${table.total_output_tokens} IS NULL AND ${table.total_reasoning_output_tokens} IS NULL
      AND ${table.total_tokens} IS NULL)
      OR (${table.state} = ${literal("reported")} AND ${table.last_input_tokens} IS NOT NULL
      AND ${table.last_cached_input_tokens} IS NOT NULL AND ${table.last_cache_write_input_tokens} IS NOT NULL
      AND ${table.last_output_tokens} IS NOT NULL AND ${table.last_reasoning_output_tokens} IS NOT NULL
      AND ${table.last_total_tokens} IS NOT NULL AND ${table.total_input_tokens} IS NOT NULL
      AND ${table.total_cached_input_tokens} IS NOT NULL AND ${table.total_cache_write_input_tokens} IS NOT NULL
      AND ${table.total_output_tokens} IS NOT NULL AND ${table.total_reasoning_output_tokens} IS NOT NULL
      AND ${table.total_tokens} IS NOT NULL)`),
  ],
}));
const threadContextUsageHistory = initialHistory(threadContextUsageV1, databaseReleases.threadContextUsage.version);
export const threadContextUsage = threadContextUsageHistory.current;

const threadUsageModelAttributionsV1 = defineTable("thread_usage_model_attributions", {
  turn_id: text().primaryKey().references("thread_turn_usage", "turn_id", { onDelete: "CASCADE" }),
  model: text().notNull(),
  source: enumText("thread", "project", "provider").notNull(),
  policy_version: integer().notNull().nonNegative(),
  updated_at: integer().notNull().nonNegative(),
});
const threadUsageModelAttributionsHistory = initialHistory(threadUsageModelAttributionsV1, databaseReleases.usageAttribution.version);
export const threadUsageModelAttributions = threadUsageModelAttributionsHistory.current;

const accountRateLimitSamplesV1 = defineTable("account_rate_limit_samples", {
  id: integer().primaryKey({ autoincrement: true }),
  harness_id: text().notNull(),
  limit_id: text().notNull(),
  limit_name: text(),
  observed_at: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [unique([table.harness_id, table.limit_id, table.observed_at])],
  indexes: [index("account_rate_limit_samples_range_idx", [table.observed_at, table.harness_id])],
}));
/** A provider account limits were read for, known only by a one-way fingerprint and an optional private label. */
const accountRateLimitAccountsV1 = defineTable("account_rate_limit_accounts", {
  id: integer().primaryKey({ autoincrement: true }),
  harness_id: text().notNull(),
  fingerprint: text().notNull(),
  label: text(),
}, (table) => ({
  constraints: [unique([table.harness_id, table.fingerprint])],
}));
const accountRateLimitAccountsHistory = initialHistory(accountRateLimitAccountsV1, databaseReleases.rateLimitAccounts.version);
export const accountRateLimitAccounts = accountRateLimitAccountsHistory.current;

/** Samples from before accounts were tracked, or from providers that cannot name one, have no account. */
const accountRateLimitSamplesV2 = defineTable("account_rate_limit_samples", {
  id: integer().primaryKey({ autoincrement: true }),
  harness_id: text().notNull(),
  account_id: integer().references("account_rate_limit_accounts", "id"),
  limit_id: text().notNull(),
  limit_name: text(),
  observed_at: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [unique([table.harness_id, table.account_id, table.limit_id, table.observed_at])],
  indexes: [index("account_rate_limit_samples_range_idx", [table.observed_at, table.harness_id])],
}));
/** `confirmed_at` is the latest read that found the sample unchanged; null means its own observation. */
const accountRateLimitSamplesV3 = defineTable("account_rate_limit_samples", {
  ...accountRateLimitSamplesV2.columns,
  confirmed_at: integer().nonNegative(),
}, (table) => ({
  constraints: [unique([table.harness_id, table.account_id, table.limit_id, table.observed_at])],
  indexes: [index("account_rate_limit_samples_range_idx", [table.observed_at, table.harness_id])],
}));
const accountRateLimitSamplesHistory = defineTableHistory({
  current: accountRateLimitSamplesV3,
  versions: [
    tableVersion({ migration: createTable(accountRateLimitSamplesV1), schemaVersion: databaseReleases.usage.version, table: accountRateLimitSamplesV1 }),
    tableVersion({
      migration: rebuildTable({ from: accountRateLimitSamplesV1, to: accountRateLimitSamplesV2 }),
      schemaVersion: databaseReleases.rateLimitAccounts.version,
      table: accountRateLimitSamplesV2,
    }),
    tableVersion({
      migration: addColumns({ from: accountRateLimitSamplesV2, to: accountRateLimitSamplesV3, columns: ["confirmed_at"] }),
      schemaVersion: databaseReleases.keyedRateLimitWindows.version,
      table: accountRateLimitSamplesV3,
    }),
  ],
});
export const accountRateLimitSamples = accountRateLimitSamplesHistory.current;

const accountRateLimitWindowsV1 = defineTable("account_rate_limit_windows", {
  sample_id: integer().notNull().references("account_rate_limit_samples", "id", { onDelete: "CASCADE" }),
  window_kind: enumText("primary", "secondary").notNull(),
  used_basis_points: integer().notNull().nonNegative(),
  duration_minutes: integer().nonNegative(),
  resets_at: integer().nonNegative(),
}, (table) => ({
  constraints: [
    unique([table.sample_id, table.window_kind]),
    check(sql`${table.used_basis_points} <= ${literal(10_000)}`),
  ],
}));
const accountRateLimitWindowsV2 = defineTable("account_rate_limit_windows", {
  sample_id: integer().notNull().references("account_rate_limit_samples", "id", { onDelete: "CASCADE" }),
  window_kind: enumText("primary", "secondary", "tertiary").notNull(),
  used_basis_points: integer().notNull().nonNegative(),
  duration_minutes: integer().nonNegative(),
  resets_at: integer().nonNegative(),
}, (table) => ({
  constraints: [
    unique([table.sample_id, table.window_kind]),
    check(sql`${table.used_basis_points} <= ${literal(10_000)}`),
  ],
}));
/**
 * Windows are keyed and labelled by their provider; a refilling window returns `refill_basis_points` of its limit every
 * `refill_every_seconds`, and its `resets_at` is the next refill.
 */
const accountRateLimitWindowsV3 = defineTable("account_rate_limit_windows", {
  sample_id: integer().notNull().references("account_rate_limit_samples", "id", { onDelete: "CASCADE" }),
  window_key: text().notNull(),
  label: text().notNull(),
  used_basis_points: integer().notNull().nonNegative(),
  duration_minutes: integer().nonNegative(),
  resets_at: integer().nonNegative(),
  refill_basis_points: integer().nonNegative(),
  refill_every_seconds: integer().nonNegative(),
}, (table) => ({
  constraints: [
    unique([table.sample_id, table.window_key]),
    check(sql`${table.used_basis_points} <= ${literal(10_000)}`),
    check(sql`(${table.refill_basis_points} IS NULL) = (${table.refill_every_seconds} IS NULL)`),
  ],
}));
/**
 * `models` names the models that spend a window, null when every model does. A window inside a wider one names it by
 * `within_key`, and its whole allowance is `within_basis_points` of that window's.
 */
const accountRateLimitWindowsV4 = evolveTable(accountRateLimitWindowsV3, {
  add: { models: text(), within_key: text(), within_basis_points: integer().nonNegative() },
});
const accountRateLimitWindowsHistory = defineTableHistory({
  current: accountRateLimitWindowsV4,
  versions: [
    tableVersion({ migration: createTable(accountRateLimitWindowsV1), schemaVersion: databaseReleases.usage.version, table: accountRateLimitWindowsV1 }),
    tableVersion({
      migration: rebuildTable({ from: accountRateLimitWindowsV1, to: accountRateLimitWindowsV2 }),
      schemaVersion: databaseReleases.tertiaryRateLimits.version,
      table: accountRateLimitWindowsV2,
    }),
    tableVersion({
      migration: rebuildTable({
        from: accountRateLimitWindowsV2,
        to: accountRateLimitWindowsV3,
        // Slots become the standard window their length names; others keep their slot's name.
        map: ({ from, expression }) => ({
          window_key: expression.text`CASE ${from.duration_minutes} WHEN 300 THEN '5h' WHEN 10080 THEN 'weekly'
            WHEN 43200 THEN 'monthly' ELSE ${from.window_kind} END`,
          label: expression.text`CASE ${from.duration_minutes} WHEN 300 THEN '5h' WHEN 10080 THEN 'Weekly'
            WHEN 43200 THEN 'Monthly' ELSE upper(substr(${from.window_kind}, 1, 1)) || substr(${from.window_kind}, 2) END`,
        }),
      }),
      schemaVersion: databaseReleases.keyedRateLimitWindows.version,
      table: accountRateLimitWindowsV3,
    }),
    tableVersion({
      migration: addColumns({
        from: accountRateLimitWindowsV3, to: accountRateLimitWindowsV4, columns: ["models", "within_key", "within_basis_points"],
      }),
      schemaVersion: databaseReleases.modelRateLimitWindows.version,
      table: accountRateLimitWindowsV4,
    }),
  ],
});
export const accountRateLimitWindows = accountRateLimitWindowsHistory.current;

const gitClaimSessionsV1 = defineTable("git_claim_sessions", {
  id: integer().primaryKey({ autoincrement: true }),
  project_id: text().notNull(),
  root_id: text().notNull(),
  harness_id: text().notNull(),
  thread_id: text().notNull(),
  claimed_path: text().notNull(),
  claimed_at: integer().notNull().nonNegative(),
  released_at: integer().nonNegative(),
}, (table) => ({
  constraints: [check(sql`${table.released_at} IS NULL OR ${table.released_at} >= ${table.claimed_at}`)],
  indexes: [
    index("git_claim_sessions_range_idx", [table.project_id, table.claimed_at, table.released_at]),
    index("git_claim_sessions_open_idx", [
      table.project_id, table.root_id, table.harness_id, table.thread_id, table.claimed_path,
    ], { unique: true, where: sql`${table.released_at} IS NULL` }),
  ],
}));
const gitClaimSessionsOwned = ownProjectReferences(initialHistory(gitClaimSessionsV1));
const gitClaimSessionsOwnedTable = finalTable(gitClaimSessionsOwned);
const gitClaimSessionsV2 = evolveTable(gitClaimSessionsOwnedTable, {
  drop: ["harness_id"],
  extras: table => ({
    constraints: [check(sql`${table.released_at} IS NULL OR ${table.released_at} >= ${table.claimed_at}`)],
    indexes: [
      index("git_claim_sessions_range_idx", [table.project_id, table.claimed_at, table.released_at]),
      index("git_claim_sessions_open_idx", [
        table.project_id, table.root_id, table.thread_id, table.claimed_path,
      ], { unique: true, where: sql`${table.released_at} IS NULL` }),
    ],
  }),
});

/**
 * Claims stored before owners were keyed by thread id alone may name a provider-native thread; each becomes its one
 * canonical owner where identity admits exactly one, and rows that then repeat collapse, keeping the earliest.
 */
function canonicalClaimOwners(table: "git_claim_sessions" | "git_claim_thread_file_days", duplicateKey: string) {
  const owner = `(SELECT m.thread_id FROM temp.claim_owner_map m WHERE m.native_id = ${table}.thread_id AND m.project_id = ${table}.project_id
    AND (m.harness_id IS NULL OR m.harness_id = ${table}.harness_id) ORDER BY m.harness_id IS NULL LIMIT 1)`;
  const native = `NOT EXISTS (SELECT 1 FROM workbench_threads w WHERE w.id = ${table}.thread_id) AND ${owner} IS NOT NULL`;
  return [
    "DROP TABLE IF EXISTS temp.claim_owner_map",
    `CREATE TEMP TABLE claim_owner_map AS
      SELECT t.harness_id, t.native_thread_id native_id, w.project_id, MIN(t.thread_id) thread_id
      FROM (
        SELECT thread_id, harness_id, native_thread_id FROM thread_turns
        UNION SELECT thread_id, harness_id, native_thread_id FROM workbench_pending_import_threads
      ) t JOIN workbench_threads w ON w.id = t.thread_id
      GROUP BY t.harness_id, t.native_thread_id, w.project_id
      HAVING COUNT(DISTINCT t.thread_id) = 1
      UNION ALL
      SELECT NULL, a.alias, w.project_id, a.thread_id
      FROM workbench_thread_legacy_aliases a JOIN workbench_threads w ON w.id = a.thread_id`,
    `UPDATE OR IGNORE ${table} SET thread_id = ${owner} WHERE ${native}`,
    `DELETE FROM ${table} WHERE ${native}`,
    `DELETE FROM ${table} WHERE rowid NOT IN (SELECT MIN(rowid) FROM ${table} GROUP BY ${duplicateKey})`,
    "DROP TABLE temp.claim_owner_map",
  ];
}

const gitClaimSessionsHistory = defineTableHistory({
  current: gitClaimSessionsV2,
  versions: [
    ...gitClaimSessionsOwned.versions,
    tableVersion({
      schemaVersion: databaseReleases.threadIdentityKeys.version, table: gitClaimSessionsV2,
      migration: [
        sqlData(canonicalClaimOwners("git_claim_sessions",
          "project_id, root_id, thread_id, claimed_path, CASE WHEN released_at IS NULL THEN 0 ELSE id END")),
        rebuildTable({ from: gitClaimSessionsOwnedTable, to: gitClaimSessionsV2 }),
      ],
    }),
  ],
});
export const gitClaimSessions = gitClaimSessionsHistory.current;

const gitClaimThreadFileDaysV1 = defineTable("git_claim_thread_file_days", {
  project_id: text().notNull(),
  root_id: text().notNull(),
  harness_id: enumText("codex", "copilot", "opencode").notNull(),
  thread_id: text().notNull(),
  claimed_path: text().notNull(),
  claimed_day: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [primaryKey([
    table.project_id, table.root_id, table.harness_id, table.thread_id, table.claimed_path, table.claimed_day,
  ])],
  indexes: [index("git_claim_thread_file_days_range_idx", [table.project_id, table.claimed_day, table.claimed_path])],
}));
const gitClaimThreadFileDaysV2 = evolveTable(gitClaimThreadFileDaysV1, {
  drop: ["harness_id"],
  add: { harness_id: text().notNull().references("workbench_harnesses", "id") },
});
const gitClaimThreadFileDaysOwned = ownProjectReferences(defineTableHistory({
  current: gitClaimThreadFileDaysV2,
  versions: [
    ...initialHistory(gitClaimThreadFileDaysV1, databaseReleases.usageAttribution.version).versions,
    tableVersion({
      schemaVersion: databaseReleases.providerReferences.version, table: gitClaimThreadFileDaysV2,
      migration: [
        copyDistinctValues({ from: gitClaimThreadFileDaysV1, sourceColumn: "harness_id", to: workbenchHarnesses, targetColumn: "id" }),
        rebuildTable({ from: gitClaimThreadFileDaysV1, to: gitClaimThreadFileDaysV2 }),
      ],
    }),
  ],
}));
const gitClaimThreadFileDaysOwnedTable = finalTable(gitClaimThreadFileDaysOwned);
const gitClaimThreadFileDaysV3 = evolveTable(gitClaimThreadFileDaysOwnedTable, {
  drop: ["harness_id"],
  extras: table => ({
    constraints: [primaryKey([table.project_id, table.root_id, table.thread_id, table.claimed_path, table.claimed_day])],
    indexes: [index("git_claim_thread_file_days_range_idx", [table.project_id, table.claimed_day, table.claimed_path])],
  }),
});
const gitClaimThreadFileDaysHistory = defineTableHistory({
  current: gitClaimThreadFileDaysV3,
  versions: [
    ...gitClaimThreadFileDaysOwned.versions,
    tableVersion({
      schemaVersion: databaseReleases.threadIdentityKeys.version, table: gitClaimThreadFileDaysV3,
      migration: [
        sqlData(canonicalClaimOwners("git_claim_thread_file_days", "project_id, root_id, thread_id, claimed_path, claimed_day")),
        rebuildTable({ from: gitClaimThreadFileDaysOwnedTable, to: gitClaimThreadFileDaysV3 }),
      ],
    }),
  ],
});
export const gitClaimThreadFileDays = gitClaimThreadFileDaysHistory.current;

const gitClaimImportsV1 = defineTable("git_claim_imports", {
  project_id: text().notNull(),
  root_id: text().notNull(),
  repository_root: text().notNull(),
  workspace_root: text().notNull(),
  checkpoint_ref: text().notNull(),
  checkpoint_commit: text().notNull(),
  harness_id: enumText("codex", "copilot", "opencode").notNull(),
  thread_id: text().notNull(),
  observed_at: integer().notNull().nonNegative(),
  state: enumText("pending", "processing", "completed", "failed").notNull(),
  run_id: text(),
  attempt_count: integer().notNull().default(0).nonNegative(),
  updated_at: integer().notNull().nonNegative(),
  error_text: text(),
}, (table) => ({
  constraints: [
    primaryKey([table.project_id, table.root_id, table.checkpoint_ref]),
    check(sql`${table.state} = ${literal("processing")} OR ${table.run_id} IS NULL`),
    check(sql`${table.state} != ${literal("processing")} OR ${table.run_id} IS NOT NULL`),
  ],
  indexes: [index("git_claim_imports_queue_idx", [table.state, table.observed_at])],
}));
const gitClaimImportsV2 = evolveTable(gitClaimImportsV1, {
  drop: ["harness_id"],
  add: { harness_id: text().notNull().references("workbench_harnesses", "id") },
});
const gitClaimImportsOwned = ownProjectReferences(defineTableHistory({
  current: gitClaimImportsV2,
  versions: [
    ...initialHistory(gitClaimImportsV1, databaseReleases.usageAttribution.version).versions,
    tableVersion({
      schemaVersion: databaseReleases.providerReferences.version, table: gitClaimImportsV2,
      migration: [
        copyDistinctValues({ from: gitClaimImportsV1, sourceColumn: "harness_id", to: workbenchHarnesses, targetColumn: "id" }),
        rebuildTable({ from: gitClaimImportsV1, to: gitClaimImportsV2 }),
      ],
    }),
  ],
}));
const gitClaimImportsOwnedTable = finalTable(gitClaimImportsOwned);
const gitClaimImportsV3 = evolveTable(gitClaimImportsOwnedTable, {
  drop: ["harness_id"],
  extras: table => ({
    constraints: [
      primaryKey([table.project_id, table.root_id, table.checkpoint_ref]),
      check(sql`${table.state} = ${literal("processing")} OR ${table.run_id} IS NULL`),
      check(sql`${table.state} != ${literal("processing")} OR ${table.run_id} IS NOT NULL`),
    ],
    indexes: [index("git_claim_imports_queue_idx", [table.state, table.observed_at])],
  }),
});
/** Claim history once backfilled from Git checkpoints; live claim snapshots record every claim since. */
const gitClaimImportsHistory = retireTableHistory(defineTableHistory({
  current: gitClaimImportsV3,
  versions: [
    ...gitClaimImportsOwned.versions,
    // Unfinished imports of provider-keyed refs are rediscovered under the thread-keyed refs their repository converts to.
    tableVersion({
      schemaVersion: databaseReleases.threadIdentityKeys.version, table: gitClaimImportsV3,
      migration: [
        sqlData(["DELETE FROM git_claim_imports WHERE state != 'completed' AND checkpoint_ref LIKE 'refs/worktree/agents/%'"]),
        rebuildTable({ from: gitClaimImportsOwnedTable, to: gitClaimImportsV3 }),
      ],
    }),
  ],
}), databaseReleases.retiredHistoryImports.version);

const threadUsageImportsV1 = defineTable("thread_usage_imports", {
  project_id: text().notNull(),
  harness_id: enumText("codex", "copilot", "opencode").notNull(),
  provider_thread_id: text().notNull(),
  state: enumText("pending", "processing", "completed", "unavailable", "failed").notNull(),
  run_id: text(),
  attempt_count: integer().notNull().default(0).nonNegative(),
  discovered_at: integer().notNull().nonNegative(),
  source_activity_at: integer().notNull().nonNegative(),
  started_at: integer().nonNegative(),
  settled_at: integer().nonNegative(),
  updated_at: integer().notNull().nonNegative(),
  error_text: text(),
}, (table) => ({
  constraints: [
    unique([table.project_id, table.harness_id, table.provider_thread_id]),
    check(sql`${table.state} = ${literal("processing")} OR ${table.run_id} IS NULL`),
    check(sql`${table.state} != ${literal("processing")} OR ${table.run_id} IS NOT NULL`),
  ],
  indexes: [index("thread_usage_imports_queue_idx", [table.state, table.source_activity_at])],
}));
const threadUsageImportsV2 = defineTable("thread_usage_imports", {
  project_id: text().notNull(),
  harness_id: enumText("codex", "copilot", "opencode").notNull(),
  provider_thread_id: text().notNull(),
  state: enumText("pending", "processing", "completed", "unavailable", "failed").notNull(),
  run_id: text(),
  attempt_count: integer().notNull().default(0).nonNegative(),
  discovered_at: integer().notNull().nonNegative(),
  source_activity_at: integer().notNull().nonNegative(),
  started_at: integer().nonNegative(),
  settled_at: integer().nonNegative(),
  updated_at: integer().notNull().nonNegative(),
  error_text: text(),
  completed_data_version: integer().nonNegative(),
}, (table) => ({
  constraints: [
    unique([table.project_id, table.harness_id, table.provider_thread_id]),
    check(sql`${table.state} = ${literal("processing")} OR ${table.run_id} IS NULL`),
    check(sql`${table.state} != ${literal("processing")} OR ${table.run_id} IS NOT NULL`),
  ],
  indexes: [index("thread_usage_imports_queue_idx", [table.state, table.source_activity_at])],
}));
const threadUsageImportsV3 = evolveTable(threadUsageImportsV2, {
  drop: ["harness_id"],
  add: { harness_id: text().notNull().references("workbench_harnesses", "id") },
});
/** Usage once backfilled from provider history; live capture records every turn's usage since. */
const threadUsageImportsHistory = retireTableHistory(ownProjectReferences(defineTableHistory({
  current: threadUsageImportsV3,
  versions: [
    tableVersion({ migration: createTable(threadUsageImportsV1), schemaVersion: databaseReleases.usageImports.version, table: threadUsageImportsV1 }),
    tableVersion({
      migration: addColumns({
        columns: ["completed_data_version"],
        from: threadUsageImportsV1,
        to: threadUsageImportsV2,
      }),
      schemaVersion: databaseReleases.usageImportDetails.version,
      table: threadUsageImportsV2,
    }),
    tableVersion({
      schemaVersion: databaseReleases.providerReferences.version, table: threadUsageImportsV3,
      migration: [
        copyDistinctValues({ from: threadUsageImportsV2, sourceColumn: "harness_id", to: workbenchHarnesses, targetColumn: "id" }),
        rebuildTable({ from: threadUsageImportsV2, to: threadUsageImportsV3 }),
      ],
    }),
  ],
})), databaseReleases.retiredHistoryImports.version);

const threadToolDailyAggregatesV1 = defineTable("thread_tool_daily_aggregates", {
  project_id: text().notNull().references("workbench_projects", "id"),
  thread_id: text().notNull().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  day: integer().notNull().nonNegative(),
  tool_name: text().notNull(),
  call_count: integer().notNull().nonNegative(),
  failure_count: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [primaryKey([table.project_id, table.thread_id, table.day, table.tool_name])],
}));
const threadToolDailyAggregatesHistory = initialHistory(
  threadToolDailyAggregatesV1,
  databaseReleases.boundedPayloadRetention.version,
);
export const threadToolDailyAggregates = threadToolDailyAggregatesHistory.current;

const threadTurnWorkV1 = defineTable("thread_turn_work", {
  turn_id: text().primaryKey().references("thread_turns", "id", { onDelete: "CASCADE" }),
  user_inputs: integer().notNull().nonNegative(),
  recorded_at: integer().notNull().nonNegative(),
});
const threadTurnWorkV2 = evolveTable(threadTurnWorkV1, {
  /** The measurement rule the row was recorded under; readers trust only the current one. */
  add: { work_version: integer().notNull().default(1) },
});
const threadTurnWorkHistory = defineTableHistory({
  current: threadTurnWorkV2,
  versions: [
    tableVersion({ migration: createTable(threadTurnWorkV1), schemaVersion: databaseReleases.turnWork.version, table: threadTurnWorkV1 }),
    tableVersion({
      migration: addColumns({ from: threadTurnWorkV1, to: threadTurnWorkV2, columns: ["work_version"] }),
      schemaVersion: databaseReleases.turnWorkVersion.version,
      table: threadTurnWorkV2,
    }),
  ],
});
export const threadTurnWork = threadTurnWorkHistory.current;

const threadTurnModeWorkV1 = defineTable("thread_turn_mode_work", {
  turn_id: text().notNull().references("thread_turn_work", "turn_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  /** Null until the turn's first mode switch: the mode carried in from earlier turns. */
  mode: text(),
  work_ms: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [primaryKey([table.turn_id, table.position])],
}));
const threadTurnModeWorkHistory = initialHistory(threadTurnModeWorkV1, databaseReleases.turnWork.version);
export const threadTurnModeWork = threadTurnModeWorkHistory.current;

/** Files a recorded turn edited, by the mode work segment the edit was made in. */
const threadTurnModeEditsV1 = defineTable("thread_turn_mode_edits", {
  turn_id: text().notNull().references("thread_turn_work", "turn_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  path: text().notNull(),
}, (table) => ({
  constraints: [primaryKey([table.turn_id, table.position, table.path])],
}));
const threadTurnModeEditsHistory = initialHistory(threadTurnModeEditsV1, databaseReleases.turnEdits.version);
export const threadTurnModeEdits = threadTurnModeEditsHistory.current;

/** When each model response was requested, first produced output and completed; a null time is unknown, never zero. */
const threadTurnModelResponsesV1 = defineTable("thread_turn_model_responses", {
  turn_id: text().notNull().references("thread_turns", "id", { onDelete: "CASCADE" }),
  model_response: text().notNull(),
  requested_at: integer().nonNegative(),
  first_output_at: integer().nonNegative(),
  completed_at: integer().nonNegative(),
}, (table) => ({
  constraints: [primaryKey([table.turn_id, table.model_response])],
}));
/** The response's own token usage, so each step's context growth is measurable; null when the provider never reported it. */
const threadTurnModelResponsesV2 = evolveTable(threadTurnModelResponsesV1, {
  add: {
    input_tokens: integer().nonNegative(),
    cached_input_tokens: integer().nonNegative(),
    cache_write_input_tokens: integer().nonNegative(),
    output_tokens: integer().nonNegative(),
  },
});
const threadTurnModelResponsesHistory = defineTableHistory({
  current: threadTurnModelResponsesV2,
  versions: [
    ...initialHistory(threadTurnModelResponsesV1, databaseReleases.modelResponseTimings.version).versions,
    tableVersion({
      schemaVersion: databaseReleases.contextAccounting.version, table: threadTurnModelResponsesV2,
      migration: addColumns({
        from: threadTurnModelResponsesV1, to: threadTurnModelResponsesV2,
        columns: ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens"],
      }),
    }),
  ],
});
export const threadTurnModelResponses = threadTurnModelResponsesHistory.current;

const gitProposalSizesV1 = defineTable("git_proposal_sizes", {
  thread_id: text().notNull(),
  root_id: text().notNull(),
  proposal_id: text().notNull(),
  observed_at: integer().notNull().nonNegative(),
  files: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [primaryKey([table.thread_id, table.root_id, table.proposal_id, table.observed_at])],
  indexes: [index("git_proposal_sizes_thread_idx", [table.thread_id, table.observed_at])],
}));
const gitProposalSizesV2 = evolveTable(gitProposalSizesV1, {
  /** The commit the proposal became once accepted, so history imports skip commits already sized. */
  add: { committed_sha: text() },
});
/** Run sizes once came from proposals; turn edits replaced them. */
const gitProposalSizesHistory = retireTableHistory(defineTableHistory({
  current: gitProposalSizesV2,
  versions: [
    ...initialHistory(gitProposalSizesV1, databaseReleases.proposalSizes.version).versions,
    tableVersion({
      schemaVersion: databaseReleases.proposalSizeHistory.version, table: gitProposalSizesV2,
      migration: [
        sqlData(["DELETE FROM git_proposal_sizes"]),
        addColumns({ from: gitProposalSizesV1, to: gitProposalSizesV2, columns: ["committed_sha"] }),
      ],
    }),
  ],
}), databaseReleases.turnEdits.version);

export const usageTables = Object.freeze({
  threadContextUsage,
  accountRateLimitAccounts,
  accountRateLimitSamples,
  accountRateLimitWindows,
  gitClaimSessions,
  gitClaimThreadFileDays,
  threadToolDailyAggregates,
  threadTurnModeEdits,
  threadTurnModeWork,
  threadTurnModelResponses,
  threadTurnWork,
  threadUsageModelAttributions,
  threadTurnUsage,
});
export type UsageSchemaRows = {
  [Name in keyof typeof usageTables]: SelectRow<(typeof usageTables)[Name]>;
};
export const usageSchemaHistory = defineSubsystemHistory([
  threadContextUsageHistory,
  threadTurnUsageHistory,
  threadUsageModelAttributionsHistory,
  accountRateLimitAccountsHistory,
  accountRateLimitSamplesHistory,
  accountRateLimitWindowsHistory,
  gitClaimSessionsHistory,
  gitClaimThreadFileDaysHistory,
  gitClaimImportsHistory,
  threadUsageImportsHistory,
  threadToolDailyAggregatesHistory,
  threadTurnWorkHistory,
  threadTurnModeWorkHistory,
  threadTurnModeEditsHistory,
  threadTurnModelResponsesHistory,
  gitProposalSizesHistory,
]);
