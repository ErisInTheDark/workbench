/*
 * Exports:
 * - defineThreadQuestionnaireSchema: preserve questionnaire source facts, including what a permission request asks about, outside transcript materialisation.
 */
import {
  booleanInteger, check, defineTable, enumText, foreignKey, index, integer, literal,
  primaryKey, sql, text, unique, type TableDefinition,
} from "workbench-shared/database/schema/schema-definition";
import {
  createTable, defineSubsystemHistory, defineTableHistory, tableVersion,
} from "workbench-shared/database/schema/schema-history";
import { foldedIntoPermissions, permissionSubjectCopies } from "workbench-shared/workbench/database/schema/interaction-schema";
import releases from "workbench-shared/workbench/database/schema/releases";

export function defineThreadQuestionnaireSchema(schemaVersion: number) {
  function install<Table extends TableDefinition>(table: Table) {
    return defineTableHistory({
      current: table,
      versions: [tableVersion({ schemaVersion, table, migration: createTable(table) })],
    });
  }

  const questionnaires = install(defineTable("workbench_thread_questionnaires", {
    id: text().primaryKey(),
    thread_id: text().notNull().references("workbench_thread_states", "thread_id", { onDelete: "CASCADE" }),
    state: enumText("pending", "answered").notNull(),
    turn_id: text(),
    item_id: text(),
    request_key: text().notNull(),
    request_id: text().notNull(),
    title: text().notNull(),
    summary: text().notNull(),
    submit_label: text().notNull(),
    insert_after_item_id: text(),
    insert_after_item_index: integer().nonNegative(),
    resolved_at: integer().nonNegative(),
    history_index: integer().nonNegative(),
  }, (table) => ({
    constraints: [
      unique([table.id, table.state]),
      unique([table.thread_id, table.history_index]),
      foreignKey([table.turn_id, table.thread_id], {
        table: "thread_turns", columns: ["id", "thread_id"],
      }),
      foreignKey([table.item_id, table.thread_id], {
        table: "workbench_transcript_item_identities", columns: ["id", "thread_id"],
      }),
      foreignKey([table.insert_after_item_id, table.thread_id], {
        table: "workbench_transcript_item_identities", columns: ["id", "thread_id"],
      }),
      check(sql`(${table.state} = ${literal("pending")} AND ${table.insert_after_item_id} IS NULL AND ${table.insert_after_item_index} IS NULL AND ${table.resolved_at} IS NULL AND ${table.history_index} IS NULL) OR (${table.state} = ${literal("answered")} AND ${table.turn_id} IS NOT NULL AND ${table.resolved_at} IS NOT NULL AND ${table.history_index} IS NOT NULL)`),
    ],
    indexes: [index("workbench_thread_questionnaires_pending_idx", [table.thread_id], {
      unique: true, where: sql`${table.state} = ${literal("pending")}`,
    })],
  })));

  const questions = install(defineTable("workbench_thread_questionnaire_questions", {
    questionnaire_id: text().notNull().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    question_index: integer().notNull().nonNegative(),
    question_id: text().notNull(),
    header: text().notNull(),
    question: text().notNull(),
    allow_other: booleanInteger().notNull(),
    is_secret: booleanInteger().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.questionnaire_id, table.question_index]),
      unique([table.questionnaire_id, table.question_id]),
    ],
  })));

  const options = install(defineTable("workbench_thread_questionnaire_options", {
    questionnaire_id: text().notNull(),
    question_index: integer().notNull().nonNegative(),
    option_index: integer().notNull().nonNegative(),
    label: text().notNull(),
    description: text().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.questionnaire_id, table.question_index, table.option_index]),
      foreignKey([table.questionnaire_id, table.question_index], {
        table: "workbench_thread_questionnaire_questions", columns: ["questionnaire_id", "question_index"], onDelete: "CASCADE",
      }),
    ],
  })));

  const answerGroups = install(defineTable("workbench_thread_questionnaire_answer_groups", {
    questionnaire_id: text().notNull(),
    questionnaire_state: enumText("answered").notNull(),
    question_id: text().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.questionnaire_id, table.question_id]),
      foreignKey([table.questionnaire_id, table.questionnaire_state], {
        table: "workbench_thread_questionnaires", columns: ["id", "state"], onDelete: "CASCADE",
      }),
    ],
  })));

  const answers = install(defineTable("workbench_thread_questionnaire_answers", {
    questionnaire_id: text().notNull(),
    question_id: text().notNull(),
    answer_index: integer().notNull().nonNegative(),
    answer: text().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.questionnaire_id, table.question_id, table.answer_index]),
      foreignKey([table.questionnaire_id, table.question_id], {
        table: "workbench_thread_questionnaire_answer_groups", columns: ["questionnaire_id", "question_id"], onDelete: "CASCADE",
      }),
    ],
  })));

  /** The MCP server tool an enable request is about; absent for ordinary questionnaires. */
  const mcpToolTable = defineTable("workbench_thread_questionnaire_mcp_tools", {
    questionnaire_id: text().primaryKey().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    server: text().notNull(),
    tool: text().notNull(),
    title: text(),
    description: text().notNull(),
  });
  const mcpTools = defineTableHistory({
    current: mcpToolTable,
    versions: [tableVersion({ schemaVersion: releases.questionnaireMcpTools.version, table: mcpToolTable, migration: createTable(mcpToolTable) })],
  });

  /** The server link a sign-in request asks the user to open; the one-time link is kept only while pending. */
  const mcpAuthorizationTable = defineTable("workbench_thread_questionnaire_mcp_authorizations", {
    questionnaire_id: text().primaryKey().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    server: text().notNull(),
    host: text().notNull(),
    url: text(),
  });
  const mcpAuthorizations = defineTableHistory({
    current: mcpAuthorizationTable,
    versions: [tableVersion({
      schemaVersion: releases.mcpAuthorizations.version, table: mcpAuthorizationTable, migration: createTable(mcpAuthorizationTable),
    })],
  });

  /** The server URL a connect request asks the user to approve for the agent's turn. */
  const mcpConnectionTable = defineTable("workbench_thread_questionnaire_mcp_connections", {
    questionnaire_id: text().primaryKey().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    server: text().notNull(),
    url: text().notNull(),
  });
  const mcpConnections = defineTableHistory({
    current: mcpConnectionTable,
    versions: [tableVersion({
      schemaVersion: releases.mcpProjectServers.version, table: mcpConnectionTable, migration: createTable(mcpConnectionTable),
    })],
  });

  /** The cli server command line a register request asks the user to add for good, and which threads would see it. */
  const mcpRegistrationTable = defineTable("workbench_thread_questionnaire_mcp_registrations", {
    questionnaire_id: text().primaryKey().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    server: text().notNull(),
    command_line: text().notNull(),
    scope: enumText("project", "global").notNull(),
  });
  const mcpRegistrations = defineTableHistory({
    current: mcpRegistrationTable,
    versions: [tableVersion({
      schemaVersion: releases.mcpServerRegistrations.version, table: mcpRegistrationTable, migration: createTable(mcpRegistrationTable),
    })],
  });

  /** The remote thread, folder or feedback source a network prompt asks to reach, as a `NetworkTarget` JSON conformed on read. */
  const networkAccessTable = defineTable("workbench_thread_questionnaire_network_access", {
    questionnaire_id: text().primaryKey().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    target: text().notNull(),
  });
  const networkAccess = defineTableHistory({
    current: networkAccessTable,
    versions: [tableVersion({
      schemaVersion: releases.crossDaemonNetworking.version, table: networkAccessTable, migration: createTable(networkAccessTable),
    })],
  });

  /** What a permission questionnaire asks about, as a `WorkbenchPermissionSubject` JSON conformed on read. */
  const permissionTable = defineTable("workbench_thread_questionnaire_permissions", {
    questionnaire_id: text().primaryKey().references("workbench_thread_questionnaires", "id", { onDelete: "CASCADE" }),
    subject: text().notNull(),
  });
  const permissions = defineTableHistory({
    current: permissionTable,
    versions: [tableVersion({ schemaVersion: releases.mcpEvents.version, table: permissionTable, migration: createTable(permissionTable) })],
  });
  const copies = permissionSubjectCopies("workbench_thread_questionnaire", "questionnaire_id", { authorizationUrl: true });

  return {
    tables: {
      questionnaires: questionnaires.current, questions: questions.current, options: options.current,
      answerGroups: answerGroups.current, answers: answers.current, permissions: permissions.current,
    },
    // The permission table exists before each kind's table copies into it.
    history: defineSubsystemHistory([
      questionnaires, questions, options, answerGroups, answers, permissions,
      foldedIntoPermissions(mcpTools, copies.mcpTools), foldedIntoPermissions(mcpAuthorizations, copies.mcpAuthorizations),
      foldedIntoPermissions(mcpConnections, copies.mcpConnections), foldedIntoPermissions(mcpRegistrations, copies.mcpRegistrations),
      foldedIntoPermissions(networkAccess, copies.networkAccess),
    ]),
  };
}
