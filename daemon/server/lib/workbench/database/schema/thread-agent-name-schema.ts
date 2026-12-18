/*
 * Exports:
 * - threadAgentNameSchemaHistory: every local thread's permanent agent name, self-chosen by a top-level agent or given to a
 *   subagent by its parent; seeded from the subagent rows that held names before.
 */
import { defineTable, integer, text } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, sqlData, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const names = defineTable("workbench_thread_agent_names", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  name: text().notNull(),
  named_at: integer().notNull().nonNegative(),
});

export const threadAgentNameSchemaHistory = defineSubsystemHistory([defineTableHistory({
  current: names,
  versions: [
    tableVersion({ schemaVersion: releases.threadAgentNames.version, table: names, migration: createTable(names) }),
    // Its own release: the copied columns drop in the next one.
    tableVersion({
      schemaVersion: releases.threadAgentNameCopies.version, table: names,
      migration: sqlData([
        `INSERT OR IGNORE INTO workbench_thread_agent_names (thread_id, name, named_at)
          SELECT thread_id, name, created_at FROM workbench_subagent_thread_states`,
        `INSERT OR IGNORE INTO workbench_thread_agent_names (thread_id, name, named_at)
          SELECT thread_id, name, created_at FROM workbench_remote_subagent_thread_states`,
        `INSERT OR IGNORE INTO workbench_thread_agent_names (thread_id, name, named_at)
          SELECT active.thread_id, metadata.name, relationship.created_at
          FROM workbench_active_subagent_relationships active
          JOIN workbench_subagent_relationships relationship ON relationship.id = active.relationship_id
          JOIN workbench_subagent_relationship_metadata metadata ON metadata.relationship_id = relationship.id`,
      ]),
    }),
  ],
})]);
