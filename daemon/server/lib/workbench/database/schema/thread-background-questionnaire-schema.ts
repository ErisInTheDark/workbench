/*
 * Exports:
 * - threadBackgroundQuestionnaireSchemaHistory: questionnaires an agent asked without waiting, numbered within their thread, with
 *   their questions and options.
 */
import {
  booleanInteger, defineTable, foreignKey, integer, primaryKey, text,
} from "workbench-shared/database/schema/schema-definition";
import { createTable, defineSubsystemHistory, defineTableHistory, tableVersion } from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const questionnaires = defineTable("workbench_thread_background_questionnaires", {
  thread_id: text().notNull().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  id: integer().notNull().nonNegative(),
  request_key: text().notNull().unique(),
  asked_after_item_id: text(),
  created_at: integer().notNull().nonNegative(),
  /** The agent waits on it, so it is also the thread's pending questionnaire. */
  waiting: booleanInteger().notNull(),
  /** A fresh native session has not been told about it yet. */
  retell: booleanInteger().notNull(),
}, table => ({
  constraints: [primaryKey([table.thread_id, table.id])],
}));

const questions = defineTable("workbench_thread_background_questionnaire_questions", {
  thread_id: text().notNull(),
  questionnaire_id: integer().notNull().nonNegative(),
  position: integer().notNull().nonNegative(),
  question_id: text().notNull(),
  header: text().notNull(),
  question: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.thread_id, table.questionnaire_id, table.position]),
    foreignKey([table.thread_id, table.questionnaire_id], {
      table: "workbench_thread_background_questionnaires", columns: ["thread_id", "id"], onDelete: "CASCADE",
    }),
  ],
}));

const options = defineTable("workbench_thread_background_questionnaire_options", {
  thread_id: text().notNull(),
  questionnaire_id: integer().notNull().nonNegative(),
  question_position: integer().notNull().nonNegative(),
  position: integer().notNull().nonNegative(),
  label: text().notNull(),
  description: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.thread_id, table.questionnaire_id, table.question_position, table.position]),
    foreignKey([table.thread_id, table.questionnaire_id, table.question_position], {
      table: "workbench_thread_background_questionnaire_questions", columns: ["thread_id", "questionnaire_id", "position"], onDelete: "CASCADE",
    }),
  ],
}));

const version = releases.threadBackgroundQuestionnaires.version;

export const threadBackgroundQuestionnaireSchemaHistory = defineSubsystemHistory([
  defineTableHistory({ current: questionnaires, versions: [tableVersion({ schemaVersion: version, table: questionnaires, migration: createTable(questionnaires) })] }),
  defineTableHistory({ current: questions, versions: [tableVersion({ schemaVersion: version, table: questions, migration: createTable(questions) })] }),
  defineTableHistory({ current: options, versions: [tableVersion({ schemaVersion: version, table: options, migration: createTable(options) })] }),
]);
