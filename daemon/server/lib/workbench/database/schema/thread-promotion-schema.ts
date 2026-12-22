/*
 * Exports:
 * - threadPromotionSchemaHistory: the parent each promoted top-level thread was a subagent of, so apps can place it
 *   beside that parent; the parent may live on any daemon.
 */
import { defineTable, text } from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const promotions = defineTable("workbench_thread_promotions", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  parent_thread_id: text().notNull(),
});

export const threadPromotionSchemaHistory = defineSubsystemHistory([defineTableHistory({
  current: promotions,
  versions: [tableVersion({ schemaVersion: releases.threadPromotions.version, table: promotions, migration: createTable(promotions) })],
})]);
