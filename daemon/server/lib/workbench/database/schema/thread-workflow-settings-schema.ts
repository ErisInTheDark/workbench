/*
 * Exports:
 * - threadWorkflowSettingsSchemaHistory: threads whose process documents and tool guards are stored (one without a row still
 *   converts from its transcript), their process documents and guards in listed order, and the tool ids each guard checks.
 */
import { defineTable, foreignKey, integer, primaryKey, text } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const settings = defineTable("workbench_thread_workflow_settings", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  updated_at: integer().notNull().nonNegative(),
});

const documents = defineTable("workbench_thread_process_documents", {
  thread_id: text().notNull().references("workbench_thread_workflow_settings", "thread_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  path: text().notNull(),
}, table => ({
  constraints: [primaryKey([table.thread_id, table.position])],
}));

const guards = defineTable("workbench_thread_tool_guards", {
  thread_id: text().notNull().references("workbench_thread_workflow_settings", "thread_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  command: text().notNull(),
}, table => ({
  constraints: [primaryKey([table.thread_id, table.position])],
}));

const guardTools = defineTable("workbench_thread_tool_guard_tools", {
  thread_id: text().notNull(),
  guard_position: integer().notNull().nonNegative(),
  position: integer().notNull().nonNegative(),
  tool: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.thread_id, table.guard_position, table.position]),
    foreignKey([table.thread_id, table.guard_position], {
      table: "workbench_thread_tool_guards", columns: ["thread_id", "position"], onDelete: "CASCADE",
    }),
  ],
}));

const version = releases.threadWorkflowSettings.version;

export const threadWorkflowSettingsSchemaHistory = defineSubsystemHistory([
  defineTableHistory({ current: settings, versions: [tableVersion({ schemaVersion: version, table: settings, migration: createTable(settings) })] }),
  defineTableHistory({ current: documents, versions: [tableVersion({ schemaVersion: version, table: documents, migration: createTable(documents) })] }),
  defineTableHistory({ current: guards, versions: [tableVersion({ schemaVersion: version, table: guards, migration: createTable(guards) })] }),
  defineTableHistory({ current: guardTools, versions: [tableVersion({ schemaVersion: version, table: guardTools, migration: createTable(guardTools) })] }),
]);
