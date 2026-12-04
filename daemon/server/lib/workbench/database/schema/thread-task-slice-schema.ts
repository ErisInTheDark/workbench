/*
 * Exports:
 * - threadTaskSliceSchemaHistory: tasks a thread sliced up to the user after a provider stop, the paths each holds, and the
 *   composer selection each project's slice cards start on.
 */
import { check, defineTable, enumText, index, integer, primaryKey, sql, text } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";
import { retireAgentSource } from "workbench-shared/workbench/database/schema/agent-source-retirement";

const slices = defineTable("workbench_task_slices", {
  id: text().primaryKey(),
  thread_id: text().notNull().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  title: text().notNull(),
  brief: text().notNull(),
  stop_provider: text(),
  stop_category: text(),
  stop_explanation: text(),
  state: enumText("pending", "completed", "doneByUser", "dropped").notNull(),
  run_thread_id: text(),
  completed_by_thread_id: text(),
  created_at: integer().notNull().nonNegative(),
}, table => ({
  constraints: [
    check(sql`length(${table.title}) BETWEEN 1 AND 200`),
    check(sql`length(${table.brief}) BETWEEN 1 AND 20000`),
    // A stop names its provider whenever it carries anything.
    check(sql`${table.stop_provider} IS NOT NULL OR (${table.stop_category} IS NULL AND ${table.stop_explanation} IS NULL)`),
    // Only a pending slice has a run; only a completed one names the run that completed it.
    check(sql`${table.run_thread_id} IS NULL OR ${table.state} = 'pending'`),
    check(sql`(${table.completed_by_thread_id} IS NOT NULL) = (${table.state} = 'completed')`),
  ],
  indexes: [index("workbench_task_slices_thread_idx", [table.thread_id, table.created_at])],
}));

const claims = defineTable("workbench_task_slice_claims", {
  slice_id: text().notNull().references("workbench_task_slices", "id", { onDelete: "CASCADE" }),
  path: text().notNull(),
  position: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.slice_id, table.path])] }));

// Same columns as the project's new-thread selection, so `profileRow` encodes both.
const profiles = defineTable("workbench_project_task_slice_profiles", {
  project_id: text().primaryKey().references("workbench_projects", "id", { onDelete: "CASCADE" }),
  selection_kind: enumText("custom", "profile").notNull(),
  profile_id: text(),
  harness_id: text().notNull().references("workbench_harnesses", "id"),
  model: text().notNull(),
  reasoning_effort: text(),
  service_tier: enumText("fast"),
  agent_path: text(),
  agent_source: enumText("library", "project"),
  context_window_tokens: integer().nonNegative(),
  approval_mode: enumText("approvals", "skip", "auto"),
}, table => ({
  constraints: [check(sql`(${table.selection_kind} = 'custom' AND ${table.profile_id} IS NULL)
    OR (${table.selection_kind} = 'profile' AND ${table.profile_id} IS NOT NULL)`)],
}));

export const threadTaskSliceSchemaHistory = defineSubsystemHistory([
  retireAgentSource(defineTableHistory({
    current: profiles,
    versions: [tableVersion({ schemaVersion: releases.taskSlices.version, table: profiles, migration: createTable(profiles) })],
  })),
  defineTableHistory({
    current: slices,
    versions: [tableVersion({ schemaVersion: releases.taskSlices.version, table: slices, migration: createTable(slices) })],
  }),
  defineTableHistory({
    current: claims,
    versions: [tableVersion({ schemaVersion: releases.taskSlices.version, table: claims, migration: createTable(claims) })],
  }),
]);
