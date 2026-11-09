/*
 * Exports:
 * - subagentShellPolicySchemaHistory: parents' shell policies over their children's commands. The parent's daemon holds
 *   each parent's rules; a child's daemon holds the rules its remote parent last pushed for that child.
 */
import { check, defineTable, integer, primaryKey, sql, text } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const parentRules = defineTable("workbench_subagent_shell_rules", {
  parent_thread_id: text().notNull().references("workbench_subagent_parents", "parent_thread_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  profile_id: text(),
  pattern: text(),
  limit_ms: integer().notNull(),
}, table => ({
  constraints: [primaryKey([table.parent_thread_id, table.position]), check(sql`${table.limit_ms} > 0`)],
}));

// Already resolved for the child's profile and in match order, so the child's daemon needs none of its parent's profiles.
const pushedRules = defineTable("workbench_remote_subagent_shell_rules", {
  thread_id: text().notNull().references("workbench_remote_subagent_thread_states", "thread_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  pattern: text(),
  limit_ms: integer().notNull(),
  label: text().notNull(),
}, table => ({
  constraints: [primaryKey([table.thread_id, table.position]), check(sql`${table.limit_ms} > 0`)],
}));

const install = <Table extends Parameters<typeof createTable>[0]>(table: Table) => defineTableHistory({
  current: table,
  versions: [tableVersion({ schemaVersion: releases.subagentShellPolicy.version, table, migration: createTable(table) })],
});

export const subagentShellPolicySchemaHistory = defineSubsystemHistory([install(parentRules), install(pushedRules)]);
