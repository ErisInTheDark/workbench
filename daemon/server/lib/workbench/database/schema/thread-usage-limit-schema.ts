/*
 * Exports:
 * - threadUsageLimits: the provider each thread last hit a usage limit on and its stated reset time, independent of auto resume.
 * - threadUsageLimitSchemaHistory: thread usage-limit fact schema.
 */
import { defineTable, integer, text } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const limits = defineTable("workbench_thread_usage_limits", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  harness: text().notNull(),
  limited_until: integer().notNull().nonNegative(),
});

const limitsHistory = defineTableHistory({
  current: limits,
  versions: [tableVersion({ schemaVersion: releases.threadUsageLimit.version, table: limits, migration: createTable(limits) })],
});

export const threadUsageLimits = limitsHistory.current;
export const threadUsageLimitSchemaHistory = defineSubsystemHistory([limitsHistory]);
