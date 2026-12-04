/*
 * Exports:
 * - threadMoments: the key places of a thread: user messages, steers, questionnaire answers the user typed and plans on their
 *   item, and a turn's completed or stopped ending on its turn.
 * - threadMomentBackfills: threads whose history from before moments existed is still being read for them; a row goes
 *   once its thread is done.
 * - momentTables/MomentSchemaRows: current moment table inventory and selected row types.
 * - momentSchemaHistory: moment table histories.
 */
import databaseReleases from "./releases.ts";
import {
  check, defineTable, enumText, foreignKey, index, integer, literal, sql, text, type SelectRow,
} from "../../../database/schema/schema-definition.ts";
import { createTable, defineSubsystemHistory, defineTableHistory, sqlData, tableVersion } from "../../../database/schema/schema-history.ts";
import { THREAD_MOMENT_KINDS } from "../../thread/thread-moments.ts";

const threadMomentsV1 = defineTable("thread_moments", {
  id: integer().primaryKey({ autoincrement: true }),
  thread_id: text().notNull(),
  turn_id: text().notNull(),
  kind: enumText(...THREAD_MOMENT_KINDS).notNull(),
  item_id: integer(),
  /** Which of its message's plans a plan moment is. */
  plan_index: integer().nonNegative(),
  summary: text().notNull(),
}, (table) => ({
  constraints: [
    foreignKey([table.turn_id, table.thread_id], { table: "thread_turns", columns: ["id", "thread_id"], onDelete: "CASCADE" }),
    foreignKey([table.item_id, table.thread_id, table.turn_id], {
      table: "thread_items", columns: ["id", "thread_id", "turn_id"], onDelete: "CASCADE",
    }),
    check(sql`
      ((${table.kind} = ${literal("userMessage")} OR ${table.kind} = ${literal("userSteer")} OR ${table.kind} = ${literal("questionnaireAnswer")})
        AND ${table.item_id} IS NOT NULL AND ${table.plan_index} IS NULL)
      OR (${table.kind} = ${literal("plan")} AND ${table.item_id} IS NOT NULL AND ${table.plan_index} IS NOT NULL)
      OR ((${table.kind} = ${literal("completed")} OR ${table.kind} = ${literal("stopped")})
        AND ${table.item_id} IS NULL AND ${table.plan_index} IS NULL)
    `),
  ],
  indexes: [
    index("thread_moments_thread_idx", [table.thread_id]),
    index("thread_moments_item_idx", [table.item_id, table.plan_index], { unique: true, where: sql`${table.plan_index} IS NOT NULL` }),
    index("thread_moments_message_idx", [table.item_id], {
      unique: true, where: sql`${table.item_id} IS NOT NULL AND ${table.plan_index} IS NULL`,
    }),
    index("thread_moments_turn_end_idx", [table.turn_id], { unique: true, where: sql`${table.item_id} IS NULL` }),
  ],
}));
const threadMomentsHistory = defineTableHistory({
  versions: [tableVersion({ schemaVersion: databaseReleases.threadMoments.version, table: threadMomentsV1, migration: createTable(threadMomentsV1) })],
  current: threadMomentsV1,
});
export const threadMoments = threadMomentsHistory.current;

const threadMomentBackfillsV1 = defineTable("thread_moment_backfills", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  /** Items up to this id were read. */
  after_item_id: integer().notNull(),
  /** The newest item that existed when moments began; later ones record theirs as they settle. */
  until_item_id: integer().notNull(),
  /** Turns below this index ended before moments began, so their endings are read from turn state. */
  turn_limit: integer().notNull(),
});
const threadMomentBackfillsHistory = defineTableHistory({
  versions: [
    tableVersion({
      schemaVersion: databaseReleases.threadMoments.version, table: threadMomentBackfillsV1, migration: createTable(threadMomentBackfillsV1),
    }),
    tableVersion({
      schemaVersion: databaseReleases.threadMomentBackfillSeed.version,
      table: threadMomentBackfillsV1,
      migration: sqlData([`
        INSERT INTO thread_moment_backfills (thread_id, after_item_id, until_item_id, turn_limit)
        SELECT thread.id, 0, COALESCE((SELECT MAX(id) FROM thread_items), 0),
          COALESCE((SELECT MAX(turn.turn_index) + 1 FROM thread_turns turn WHERE turn.thread_id = thread.id), 0)
        FROM workbench_threads thread
        WHERE EXISTS (SELECT 1 FROM thread_turns turn WHERE turn.thread_id = thread.id)
      `]),
    }),
    // Questionnaire moments widened from typed-only answers to any answer with typed words: stored items are read again.
    tableVersion({
      schemaVersion: databaseReleases.threadMomentTypedAnswers.version,
      table: threadMomentBackfillsV1,
      migration: sqlData([`
        INSERT INTO thread_moment_backfills (thread_id, after_item_id, until_item_id, turn_limit)
        SELECT DISTINCT thread_id, 0, (SELECT MAX(id) FROM thread_items), 0 FROM thread_items WHERE type = 'questionnaire'
        ON CONFLICT (thread_id) DO UPDATE SET after_item_id = 0
      `]),
    }),
  ],
  current: threadMomentBackfillsV1,
});
export const threadMomentBackfills = threadMomentBackfillsHistory.current;

export const momentTables = Object.freeze({ threadMoments, threadMomentBackfills });

export type MomentSchemaRows = {
  [Name in keyof typeof momentTables]: SelectRow<(typeof momentTables)[Name]>;
};

export const momentSchemaHistory = defineSubsystemHistory([threadMomentsHistory, threadMomentBackfillsHistory]);
