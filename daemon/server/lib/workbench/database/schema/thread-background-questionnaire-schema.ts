/*
 * Exports:
 * - threadBackgroundQuestionnaireSchemaHistory: questionnaires an agent asked without waiting, numbered within their thread, with
 *   their questions (reaction questions marked), options, the answer awaiting delivery, and each thread's highest id ever given.
 */
import {
  booleanInteger, defineTable, evolveTable, foreignKey, integer, primaryKey, text,
} from "workbench-shared/database/schema/schema-definition";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, sqlData, tableVersion,
} from "workbench-shared/database/schema/schema-history";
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

const questionnairesWithAnswers = evolveTable(questionnaires, {
  add: {
    reaction: booleanInteger().notNull().default(0),
    answer: text(),
  },
});

/** Reaction answers became steers, so no answer waits in the row. */
const questionnairesWithReactions = evolveTable(questionnairesWithAnswers, { drop: ["answer"] });

/** Reactions became a kind of question, so the questionnaire no longer says it is one. */
const questionnairesWithReactionQuestions = evolveTable(questionnairesWithReactions, { drop: ["reaction"] });

/**
 * Answered, the questionnaire waits until the input carrying its answer reaches the agent; `delegate_*` name the personal agent
 * thread that answered for the user.
 */
const answeredQuestionnaires = evolveTable(questionnairesWithReactionQuestions, {
  add: { answered_at: integer().nonNegative(), delegate_thread_id: text(), delegate_title: text() },
});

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

const reactionQuestions = evolveTable(questions, { add: { reaction: booleanInteger().notNull().default(0) } });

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

/** An answered questionnaire's picked or typed answers, in order per question. */
const answers = defineTable("workbench_thread_background_questionnaire_answers", {
  thread_id: text().notNull(),
  questionnaire_id: integer().notNull().nonNegative(),
  question_id: text().notNull(),
  answer_index: integer().notNull().nonNegative(),
  answer: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.thread_id, table.questionnaire_id, table.question_id, table.answer_index]),
    foreignKey([table.thread_id, table.questionnaire_id], {
      table: "workbench_thread_background_questionnaires", columns: ["thread_id", "id"], onDelete: "CASCADE",
    }),
  ],
}));

/** The highest id a thread has ever given a background questionnaire, so answered or cleared ids are never given again. */
const serials = defineTable("workbench_thread_background_questionnaire_serials", {
  thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
  last_id: integer().notNull().nonNegative(),
});

const version = releases.threadBackgroundQuestionnaires.version;

export const threadBackgroundQuestionnaireSchemaHistory = defineSubsystemHistory([
  defineTableHistory({
    current: answeredQuestionnaires,
    versions: [
      tableVersion({ schemaVersion: version, table: questionnaires, migration: createTable(questionnaires) }),
      tableVersion({
        schemaVersion: releases.threadReactionAsks.version, table: questionnairesWithAnswers,
        migration: addColumns({ from: questionnaires, to: questionnairesWithAnswers, columns: ["reaction", "answer"] }),
      }),
      tableVersion({
        schemaVersion: releases.threadReactionSteers.version, table: questionnairesWithReactions,
        migration: rebuildTable({ from: questionnairesWithAnswers, to: questionnairesWithReactions }),
      }),
      // A release after the questions took the flag over, so the copy below still reads it.
      tableVersion({
        schemaVersion: releases.threadQuestionnaireReactionDrop.version, table: questionnairesWithReactionQuestions,
        migration: rebuildTable({ from: questionnairesWithReactions, to: questionnairesWithReactionQuestions }),
      }),
      tableVersion({
        schemaVersion: releases.backgroundAnswerDelivery.version, table: answeredQuestionnaires,
        migration: addColumns({
          from: questionnairesWithReactionQuestions, to: answeredQuestionnaires, columns: ["answered_at", "delegate_thread_id", "delegate_title"],
        }),
      }),
    ],
  }),
  defineTableHistory({
    current: reactionQuestions,
    versions: [
      tableVersion({ schemaVersion: version, table: questions, migration: createTable(questions) }),
      tableVersion({
        schemaVersion: releases.threadReactionQuestions.version, table: reactionQuestions,
        migration: [
          addColumns({ from: questions, to: reactionQuestions, columns: ["reaction"] }),
          sqlData([`UPDATE workbench_thread_background_questionnaire_questions SET reaction = 1
            WHERE (thread_id, questionnaire_id) IN (SELECT thread_id, id FROM workbench_thread_background_questionnaires WHERE reaction = 1)`]),
        ],
      }),
    ],
  }),
  defineTableHistory({ current: options, versions: [tableVersion({ schemaVersion: version, table: options, migration: createTable(options) })] }),
  defineTableHistory({
    current: answers,
    versions: [tableVersion({ schemaVersion: releases.backgroundAnswerDelivery.version, table: answers, migration: createTable(answers) })],
  }),
  defineTableHistory({
    current: serials,
    versions: [tableVersion({ schemaVersion: releases.threadQuestionnaireSerials.version, table: serials, migration: createTable(serials) })],
  }),
]);
