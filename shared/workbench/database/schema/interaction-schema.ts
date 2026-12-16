/*
 * Keywords: database, interaction, questions, approvals, history.
 * threadItemWebSearches: current web-search item augmentation table. Keywords: database, schema, web-search.
 * threadWebSearchQueries: current ordered web-search query table. Keywords: database, schema, web-search.
 * threadWebSearchResults: current ordered opaque web-search result table. Keywords: database, schema, web-search.
 * threadItemInteractions: current settled interaction owner table, with the personal agent that answered for the user. Keywords: database, schema, interaction.
 * threadInteractionQuestions: current ordered interaction question table, reaction questions marked. Keywords: database, schema, questionnaire.
 * reactionQuestionBackfill: migration statement marking a store's reaction questions from their option set.
 * threadInteractionOptions: current ordered interaction option table. Keywords: database, schema, questionnaire.
 * threadInteractionAnswers: current ordered settled answer table. Keywords: database, schema, questionnaire.
 * threadApprovalCommandContexts: current approval command context table. Keywords: database, schema, approval.
 * threadApprovalCommandActions: current ordered approval command action table. Keywords: database, schema, approval.
 * permissionSubjectCopies: migration statements copying one store's per-kind permission tables into its permission subject table.
 * foldedIntoPermissions: a per-kind permission table's history ending in that copy and its retirement.
 * threadInteractionPermissions: what an answered permission request (MCP tool, sign-in, connect, register, subscribe or network) was about.
 * interactionTables: current interaction table inventory. Keywords: database, schema, interaction.
 * InteractionSchemaRows: selected row types for current interaction tables. Keywords: database, schema, types.
 * interactionSchemaHistory: private interaction table histories. Keywords: database, schema, history.
 */
import databaseReleases from "./releases.ts";
import {
  booleanInteger,
  check,
  defineTable,
  enumText,
  evolveTable,
  foreignKey,
  integer,
  jsonText,
  literal,
  primaryKey,
  sql,
  text,
  unique,
  type SelectRow,
  type TableDefinition,
} from "../../../database/schema/schema-definition.ts";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, retireTableHistory, sqlData, tableVersion, type TableHistory,
} from "../../../database/schema/schema-history.ts";

function initialHistory<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    versions: [tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table, migration: createTable(table) })],
    current: table,
  });
}

const threadItemWebSearchesV1 = defineTable("thread_item_web_searches", {
  item_id: integer().primaryKey(),
  item_type: enumText("webSearch").notNull().default("webSearch"),
  state: enumText("inProgress", "completed", "failed").notNull(),
  query: text().notNull(),
  action_kind: enumText("none", "search", "openPage", "findInPage", "other").notNull(),
  action_query: text(),
  url: text(),
  pattern: text(),
  error_text: text(),
}, (table) => ({
  constraints: [foreignKey([table.item_id, table.item_type], {
    table: "thread_items",
    columns: ["id", "type"],
    onDelete: "CASCADE",
  })],
}));
const threadItemWebSearchesHistory = initialHistory(threadItemWebSearchesV1);
export const threadItemWebSearches = threadItemWebSearchesHistory.current;

const threadWebSearchQueriesV1 = defineTable("thread_web_search_queries", {
  item_id: integer().notNull().references("thread_item_web_searches", "item_id", { onDelete: "CASCADE" }),
  query_index: integer().notNull(),
  query: text().notNull(),
}, (table) => ({
  constraints: [primaryKey([table.item_id, table.query_index])],
}));
const threadWebSearchQueriesHistory = initialHistory(threadWebSearchQueriesV1);
export const threadWebSearchQueries = threadWebSearchQueriesHistory.current;

const threadWebSearchResultsV1 = defineTable("thread_web_search_results", {
  item_id: integer().notNull().references("thread_item_web_searches", "item_id", { onDelete: "CASCADE" }),
  result_index: integer().notNull(),
  opaque_json: jsonText().notNull(),
}, (table) => ({
  constraints: [primaryKey([table.item_id, table.result_index])],
}));
const threadWebSearchResultsHistory = initialHistory(threadWebSearchResultsV1);
export const threadWebSearchResults = threadWebSearchResultsHistory.current;

const threadItemInteractionsV1 = defineTable("thread_item_interactions", {
  item_id: integer().primaryKey(),
  item_type: enumText("questionnaire", "approval").notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  request_id: text().notNull(),
  title: text().notNull(),
  summary: text().notNull(),
  submit_label: text().notNull(),
  state: enumText("answered", "cancelled", "failed").notNull(),
  error_text: text(),
  resolved_at: integer().notNull(),
}, (table) => ({
  constraints: [
    foreignKey([table.item_id, table.thread_id, table.item_type], {
      table: "thread_items",
      columns: ["id", "thread_id", "type"],
      onDelete: "CASCADE",
    }),
  ],
}));
/** `delegate_*` name the personal agent thread that answered for the user; null when the user answered. */
const threadItemInteractionsV2 = evolveTable(threadItemInteractionsV1, { add: { delegate_thread_id: text(), delegate_title: text() } });
const threadItemInteractionsHistory = defineTableHistory({
  versions: [
    tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table: threadItemInteractionsV1, migration: createTable(threadItemInteractionsV1) }),
    tableVersion({
      schemaVersion: databaseReleases.threadGrants.version, table: threadItemInteractionsV2,
      migration: addColumns({ from: threadItemInteractionsV1, to: threadItemInteractionsV2, columns: ["delegate_thread_id", "delegate_title"] }),
    }),
  ],
  current: threadItemInteractionsV2,
});
export const threadItemInteractions = threadItemInteractionsHistory.current;

const threadInteractionQuestionsV1 = defineTable("thread_interaction_questions", {
  item_id: integer().notNull().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  question_index: integer().notNull(),
  question_id: text().notNull(),
  header: text().notNull(),
  question: text().notNull(),
  allow_other: booleanInteger().notNull(),
  is_secret: booleanInteger().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.item_id, table.question_index]),
    unique([table.item_id, table.question_id]),
  ],
}));
const threadInteractionQuestionsV2 = evolveTable(threadInteractionQuestionsV1, {
  add: { reaction: booleanInteger().notNull().default(0) },
});

/**
 * Marks a store's existing reaction questions: before the flag was stored, a reaction question was known only by its options, which
 * were always exactly the reaction set at this release, in order.
 */
export function reactionQuestionBackfill(questions: string, options: string, questionnaireColumn: string) {
  return sqlData([`UPDATE ${questions} SET reaction = 1 WHERE (
    SELECT group_concat(label, ',') FROM (
      SELECT label FROM ${options} AS option
      WHERE option.${questionnaireColumn} = ${questions}.${questionnaireColumn} AND option.question_index = ${questions}.question_index
      ORDER BY option.option_index
    )
  ) = 'perfect,up,down,never,confused,defer'`]);
}

const threadInteractionQuestionsHistory = defineTableHistory({
  versions: [
    tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table: threadInteractionQuestionsV1, migration: createTable(threadInteractionQuestionsV1) }),
    tableVersion({
      schemaVersion: databaseReleases.questionnaireAnswersInTranscript.version, table: threadInteractionQuestionsV2,
      migration: [
        addColumns({ from: threadInteractionQuestionsV1, to: threadInteractionQuestionsV2, columns: ["reaction"] }),
        reactionQuestionBackfill("thread_interaction_questions", "thread_interaction_options", "item_id"),
      ],
    }),
  ],
  current: threadInteractionQuestionsV2,
});
export const threadInteractionQuestions = threadInteractionQuestionsHistory.current;

const threadInteractionOptionsV1 = defineTable("thread_interaction_options", {
  item_id: integer().notNull(),
  question_index: integer().notNull(),
  option_index: integer().notNull(),
  label: text().notNull(),
  description: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.item_id, table.question_index, table.option_index]),
    foreignKey([table.item_id, table.question_index], {
      table: "thread_interaction_questions",
      columns: ["item_id", "question_index"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadInteractionOptionsHistory = initialHistory(threadInteractionOptionsV1);
export const threadInteractionOptions = threadInteractionOptionsHistory.current;

const threadInteractionAnswersV1 = defineTable("thread_interaction_answers", {
  item_id: integer().notNull().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  question_id: text().notNull(),
  answer_index: integer().notNull(),
  answer: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.item_id, table.question_id, table.answer_index]),
    foreignKey([table.item_id, table.question_id], {
      table: "thread_interaction_questions",
      columns: ["item_id", "question_id"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadInteractionAnswersHistory = initialHistory(threadInteractionAnswersV1);
export const threadInteractionAnswers = threadInteractionAnswersHistory.current;

const threadApprovalCommandContextsV1 = defineTable("thread_approval_command_contexts", {
  item_id: integer().primaryKey(),
  item_type: enumText("approval").notNull().default("approval"),
  command: text().notNull(),
  cwd: text().notNull(),
}, (table) => ({
  constraints: [foreignKey([table.item_id, table.item_type], {
    table: "thread_items",
    columns: ["id", "type"],
    onDelete: "CASCADE",
  })],
}));
const threadApprovalCommandContextsV2 = evolveTable(threadApprovalCommandContextsV1, {
  add: { justification: text(), network_target: text() },
});
const threadApprovalCommandContextsHistory = defineTableHistory({
  versions: [
    tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table: threadApprovalCommandContextsV1, migration: createTable(threadApprovalCommandContextsV1) }),
    tableVersion({
      schemaVersion: databaseReleases.commandApprovals.version,
      table: threadApprovalCommandContextsV2,
      migration: addColumns({ from: threadApprovalCommandContextsV1, to: threadApprovalCommandContextsV2, columns: ["justification", "network_target"] }),
    }),
  ],
  current: threadApprovalCommandContextsV2,
});
export const threadApprovalCommandContexts = threadApprovalCommandContextsHistory.current;

const threadApprovalCommandActionsV1 = defineTable("thread_approval_command_actions", {
  item_id: integer().notNull().references("thread_approval_command_contexts", "item_id", { onDelete: "CASCADE" }),
  action_index: integer().notNull().nonNegative(),
  action_kind: enumText("read", "listFiles", "search", "unknown").notNull(),
  command: text().notNull(),
  name: text(),
  path: text(),
  query: text(),
}, (table) => ({
  constraints: [
    primaryKey([table.item_id, table.action_index]),
    check(sql`
      (${table.action_kind} = ${literal("read")} AND ${table.name} IS NOT NULL AND ${table.path} IS NOT NULL AND ${table.query} IS NULL)
      OR (${table.action_kind} = ${literal("listFiles")} AND ${table.name} IS NULL AND ${table.query} IS NULL)
      OR (${table.action_kind} = ${literal("search")} AND ${table.name} IS NULL)
      OR (${table.action_kind} = ${literal("unknown")} AND ${table.name} IS NULL AND ${table.path} IS NULL AND ${table.query} IS NULL)
    `),
  ],
}));
const threadApprovalCommandActionsHistory = initialHistory(threadApprovalCommandActionsV1);
export const threadApprovalCommandActions = threadApprovalCommandActionsHistory.current;

/** The MCP server tool an answered enable request was about. */
const threadInteractionMcpToolsV1 = defineTable("thread_interaction_mcp_tools", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  server: text().notNull(),
  tool: text().notNull(),
  title: text(),
  description: text().notNull(),
});
const threadInteractionMcpToolsHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.interactionMcpTools.version,
    table: threadInteractionMcpToolsV1,
    migration: createTable(threadInteractionMcpToolsV1),
  })],
  current: threadInteractionMcpToolsV1,
});

/** Where an answered MCP sign-in request pointed; the one-time link itself is never kept. */
const threadInteractionMcpAuthorizationsV1 = defineTable("thread_interaction_mcp_authorizations", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  server: text().notNull(),
  host: text().notNull(),
});
const threadInteractionMcpAuthorizationsHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.mcpAuthorizations.version,
    table: threadInteractionMcpAuthorizationsV1,
    migration: createTable(threadInteractionMcpAuthorizationsV1),
  })],
  current: threadInteractionMcpAuthorizationsV1,
});

/** The server URL an answered MCP connect request named. */
const threadInteractionMcpConnectionsV1 = defineTable("thread_interaction_mcp_connections", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  server: text().notNull(),
  url: text().notNull(),
});
const threadInteractionMcpConnectionsHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.mcpProjectServers.version,
    table: threadInteractionMcpConnectionsV1,
    migration: createTable(threadInteractionMcpConnectionsV1),
  })],
  current: threadInteractionMcpConnectionsV1,
});

/** The cli server command line and scope an answered MCP register request named. */
const threadInteractionMcpRegistrationsV1 = defineTable("thread_interaction_mcp_registrations", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  server: text().notNull(),
  command_line: text().notNull(),
  scope: enumText("project", "global").notNull(),
});
const threadInteractionMcpRegistrationsHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.mcpServerRegistrations.version,
    table: threadInteractionMcpRegistrationsV1,
    migration: createTable(threadInteractionMcpRegistrationsV1),
  })],
  current: threadInteractionMcpRegistrationsV1,
});

/** The remote thread, folder or feedback an answered network prompt named, as a `NetworkTarget` JSON conformed on read. */
const threadInteractionNetworkAccessV1 = defineTable("thread_interaction_network_access", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  target: text().notNull(),
});
const threadInteractionNetworkAccessHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.crossDaemonNetworking.version,
    table: threadInteractionNetworkAccessV1,
    migration: createTable(threadInteractionNetworkAccessV1),
  })],
  current: threadInteractionNetworkAccessV1,
});

/**
 * Statements copying one store's per-kind permission tables (`<prefix>_mcp_tools` and so on, keyed by `key`) into its
 * `<prefix>_permissions` subject JSON; answered history never kept the one-time sign-in link, so only pending stores copy `url`.
 */
export function permissionSubjectCopies(prefix: string, key: string, { authorizationUrl }: { authorizationUrl: boolean }) {
  const into = `INSERT INTO ${prefix}_permissions (${key}, subject)`;
  const authorization = "json_object('kind', 'mcpAuthorization', 'server', server, 'host', host)";
  return {
    mcpTools: `${into} SELECT ${key}, json_object('kind', 'mcpTool', 'server', server, 'tool', tool, 'title', title, 'description', description) FROM ${prefix}_mcp_tools`,
    mcpAuthorizations: authorizationUrl
      ? `${into} SELECT ${key}, CASE WHEN url IS NULL THEN ${authorization} ELSE json_insert(${authorization}, '$.url', url) END FROM ${prefix}_mcp_authorizations`
      : `${into} SELECT ${key}, ${authorization} FROM ${prefix}_mcp_authorizations`,
    mcpConnections: `${into} SELECT ${key}, json_object('kind', 'mcpConnection', 'server', server, 'url', url) FROM ${prefix}_mcp_connections`,
    mcpRegistrations: `${into} SELECT ${key}, json_object('kind', 'mcpRegistration', 'server', server, 'commandLine', command_line, 'scope', scope) FROM ${prefix}_mcp_registrations`,
    networkAccess: `${into} SELECT ${key}, json_object('kind', 'network', 'target', json(target)) FROM ${prefix}_network_access`,
  };
}

/**
 * A per-kind permission table copying its rows into its store's permission table, which must already exist in this release, and
 * retiring in the next.
 */
export function foldedIntoPermissions(history: TableHistory, copy: string) {
  return retireTableHistory(defineTableHistory({
    current: history.current,
    versions: [...history.versions, tableVersion({ schemaVersion: databaseReleases.mcpEvents.version, table: history.current, migration: sqlData([copy]) })],
  }), databaseReleases.mcpEventsRetiredTables.version);
}

/** What an answered permission request was about, as a `WorkbenchPermissionSubject` JSON conformed on read. */
const threadInteractionPermissionsV1 = defineTable("thread_interaction_permissions", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  subject: text().notNull(),
});
const threadInteractionPermissionsHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.mcpEvents.version, table: threadInteractionPermissionsV1, migration: createTable(threadInteractionPermissionsV1),
  })],
  current: threadInteractionPermissionsV1,
});
export const threadInteractionPermissions = threadInteractionPermissionsHistory.current;
const interactionCopies = permissionSubjectCopies("thread_interaction", "item_id", { authorizationUrl: false });

export const interactionTables = Object.freeze({
  threadItemWebSearches,
  threadWebSearchQueries,
  threadWebSearchResults,
  threadItemInteractions,
  threadInteractionQuestions,
  threadInteractionOptions,
  threadInteractionAnswers,
  threadApprovalCommandContexts,
  threadApprovalCommandActions,
  threadInteractionPermissions,
});

export type InteractionSchemaRows = {
  [Name in keyof typeof interactionTables]: SelectRow<(typeof interactionTables)[Name]>;
};

export const interactionSchemaHistory = defineSubsystemHistory([
  threadItemWebSearchesHistory,
  threadWebSearchQueriesHistory,
  threadWebSearchResultsHistory,
  threadItemInteractionsHistory,
  threadInteractionQuestionsHistory,
  threadInteractionOptionsHistory,
  threadInteractionAnswersHistory,
  threadApprovalCommandContextsHistory,
  threadApprovalCommandActionsHistory,
  // Exists before each kind's table copies into it.
  threadInteractionPermissionsHistory,
  foldedIntoPermissions(threadInteractionMcpToolsHistory, interactionCopies.mcpTools),
  foldedIntoPermissions(threadInteractionMcpAuthorizationsHistory, interactionCopies.mcpAuthorizations),
  foldedIntoPermissions(threadInteractionMcpConnectionsHistory, interactionCopies.mcpConnections),
  foldedIntoPermissions(threadInteractionMcpRegistrationsHistory, interactionCopies.mcpRegistrations),
  foldedIntoPermissions(threadInteractionNetworkAccessHistory, interactionCopies.networkAccess),
]);
