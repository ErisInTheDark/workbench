/*
 * Exports:
 * - itemApprovalOutcomes: per-tool-item approval result bound to stable transcript item identity, with the personal agent that decided.
 * - itemApprovalSchemaHistory: additive approval outcome schema.
 */
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { enumText, defineTable, evolveTable, foreignKey, index, integer, text } from "workbench-shared/database/schema/schema-definition";
import { addColumns, createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import { WORKBENCH_APPROVAL_OUTCOMES } from "workbench-shared/workbench/provider/provider-approval";

// Keyed on item identity, not thread_items rows, so rematerialised transcripts keep their outcomes.
const outcomes = defineTable("workbench_item_approvals", {
  item_id: text().primaryKey(),
  thread_id: text().notNull(),
  turn_id: text().notNull(),
  outcome: enumText(...WORKBENCH_APPROVAL_OUTCOMES).notNull(),
  resolved_at: integer().notNull().nonNegative(),
}, table => ({
  constraints: [
    foreignKey([table.item_id, table.thread_id], {
      table: "workbench_transcript_item_identities", columns: ["id", "thread_id"], onDelete: "CASCADE",
    }),
    foreignKey([table.turn_id, table.thread_id], {
      table: "thread_turns", columns: ["id", "thread_id"], onDelete: "CASCADE",
    }),
  ],
  indexes: [index("workbench_item_approvals_thread_idx", [table.thread_id, table.turn_id])],
}));
/** `delegate_*` name the personal agent thread that decided for the user; null when the user, a policy or a reviewer decided. */
const outcomesV2 = evolveTable(outcomes, { add: { delegate_thread_id: text(), delegate_title: text() } });
const outcomeHistory = defineTableHistory({
  versions: [
    tableVersion({ schemaVersion: databaseReleases.itemApprovals.version, table: outcomes, migration: createTable(outcomes) }),
    tableVersion({
      schemaVersion: databaseReleases.threadGrants.version, table: outcomesV2,
      migration: addColumns({ from: outcomes, to: outcomesV2, columns: ["delegate_thread_id", "delegate_title"] }),
    }),
  ],
  current: outcomesV2,
});
export const itemApprovalOutcomes = outcomeHistory.current;
export const itemApprovalSchemaHistory = defineSubsystemHistory([outcomeHistory]);
