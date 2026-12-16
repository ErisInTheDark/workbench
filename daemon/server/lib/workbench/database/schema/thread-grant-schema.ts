/*
 * Exports:
 * - threadGrants: standing permissions the user's Always answer gave one thread.
 * - threadGrantSchemaHistory: thread grant schema.
 */
import { defineTable, index, integer, text, unique } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

/** `subject` is the `ThreadGrantSubject` JSON, conformed on read; `subject_key` keeps one row per subject, reactivated when re-granted. */
const grants = defineTable("workbench_thread_grants", {
  id: text().primaryKey(),
  thread_id: text().notNull().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  subject_key: text().notNull(),
  subject: text().notNull(),
  granted_at: integer().notNull().nonNegative(),
  revoked_at: integer().nonNegative(),
}, table => ({
  constraints: [unique([table.thread_id, table.subject_key])],
  indexes: [index("workbench_thread_grants_thread_idx", [table.thread_id, table.granted_at])],
}));

const grantHistory = defineTableHistory({
  current: grants,
  versions: [tableVersion({ schemaVersion: releases.threadGrants.version, table: grants, migration: createTable(grants) })],
});

export const threadGrants = grantHistory.current;
export const threadGrantSchemaHistory = defineSubsystemHistory([grantHistory]);
