/*
 * Keywords: database, interaction, questions, approvals, history.
 * threadItemWebSearches: current web-search item augmentation table. Keywords: database, schema, web-search.
 * threadWebSearchQueries: current ordered web-search query table. Keywords: database, schema, web-search.
 * threadWebSearchResults: current ordered opaque web-search result table. Keywords: database, schema, web-search.
 * threadInteractionBackgroundAsks: where a background questionnaire was asked and how the user set it aside. Keywords: database, schema, questionnaire.
 * threadItemInteractions: current settled interaction owner table, with the personal agent that answered for the user, and the one
 *   conversion of background answers recorded only as steers into questionnaire items. Keywords: database, schema, interaction.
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

/**
 * A questionnaire the agent asked in the background: the agent message it was asked after (null when the thread had none), and how
 * the user set it aside unanswered (null when answered).
 */
const threadInteractionBackgroundAsksV1 = defineTable("thread_interaction_background_asks", {
  item_id: integer().primaryKey().references("thread_item_interactions", "item_id", { onDelete: "CASCADE" }),
  asked_after_item_id: text(),
  set_aside: enumText("dismissed", "todo"),
});
const threadInteractionBackgroundAsksHistory = defineTableHistory({
  versions: [tableVersion({
    schemaVersion: databaseReleases.backgroundQuestionnaireItems.version,
    table: threadInteractionBackgroundAsksV1,
    migration: createTable(threadInteractionBackgroundAsksV1),
  })],
  current: threadInteractionBackgroundAsksV1,
});
export const threadInteractionBackgroundAsks = threadInteractionBackgroundAsksHistory.current;

/** Reaction labels and ids as of this release; the conversion below is frozen with it. */
const FROZEN_REACTIONS = `SELECT 0 AS option_index, 'perfect' AS id, 'Perfect' AS label UNION ALL SELECT 1, 'up', 'Looks good'
  UNION ALL SELECT 2, 'down', 'Try again' UNION ALL SELECT 3, 'never', 'Absolutely not' UNION ALL SELECT 4, 'confused', 'Huh?'
  UNION ALL SELECT 5, 'defer', 'Defer'`;
const LEGACY = "temp.legacy_background_answers";
const LEGACY_ITEMS = `${LEGACY} AS answer JOIN thread_items AS item ON item.public_id = answer.public_id`;
const QUESTIONNAIRE_TAG = "<wb:questionnaire-response>";
const REACTION_TAG = "<wb:reaction-response>";

/**
 * Background answers were once recorded only as the steers that delivered them: each wrapped answer opening a text part of a
 * stored user message becomes the questionnaire item it answers, right after that message (later items move down), keeping the
 * steer as the agent's copy. Old steers carried only question text, so converted questionnaires have no options beyond the reaction
 * set; reaction asks from before reactions became questions convert as one reaction question.
 */
const backgroundAnswerSteerConversion = [
  `CREATE TEMP TABLE legacy_background_answers AS
    WITH parts AS (
      SELECT item.id AS steer_id, item.public_id AS steer_public_id, item.thread_id, item.turn_id, item.item_position, item.created_at,
        part.part_index, message.client_id, part.text,
        CASE
          WHEN substr(part.text, 1, ${QUESTIONNAIRE_TAG.length + 1}) = '${QUESTIONNAIRE_TAG}' || char(10) THEN 'questionnaire'
          WHEN substr(part.text, 1, ${REACTION_TAG.length + 1}) = '${REACTION_TAG}' || char(10) THEN 'reaction'
        END AS kind
      FROM thread_user_message_parts AS part
      JOIN thread_item_user_messages AS message ON message.item_id = part.item_id
      JOIN thread_items AS item ON item.id = part.item_id
      WHERE part.part_type = 'text'
    ), bodies AS (
      SELECT *, CASE kind
        WHEN 'questionnaire' THEN substr(text, ${QUESTIONNAIRE_TAG.length + 2},
          instr(text, char(10) || '</${QUESTIONNAIRE_TAG.slice(1)}') - ${QUESTIONNAIRE_TAG.length + 2})
        ELSE substr(text, ${REACTION_TAG.length + 2}, instr(text, char(10) || '</${REACTION_TAG.slice(1)}') - ${REACTION_TAG.length + 2})
      END AS body
      FROM parts
      WHERE kind IS NOT NULL
        AND instr(text, char(10) || '</' || CASE kind WHEN 'questionnaire' THEN '${QUESTIONNAIRE_TAG.slice(1)}' ELSE '${REACTION_TAG.slice(1)}' END) > 0
    )
    SELECT steer_id, thread_id, turn_id, item_position, created_at, kind, body,
      coalesce(client_id, steer_public_id) || CASE WHEN part_index = 0 THEN '' ELSE ':' || part_index END AS request_key,
      lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
        || substr('89ab', 1 + abs(random()) % 4, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) AS public_id,
      row_number() OVER (PARTITION BY steer_id ORDER BY part_index) AS ordinal
    FROM bodies
    WHERE json_valid(body) AND (
      (kind = 'questionnaire' AND json_type(body, '$.questionnaire') IN ('integer', 'real')
        AND json_type(body, '$.questions') = 'object' AND json_type(body, '$.answers') = 'object')
      OR (kind = 'reaction' AND json_type(body, '$.reactionAsk') IN ('integer', 'real') AND json_type(body, '$.question') = 'text'
        AND json_type(body, '$.reactions') = 'array')
    )`,
  `UPDATE thread_items SET item_position = item_position + 1000000000 WHERE turn_id IN (SELECT turn_id FROM ${LEGACY})`,
  `UPDATE thread_items SET item_position = item_position - 1000000000 + (
    SELECT count(*) FROM ${LEGACY} AS answer
    WHERE answer.turn_id = thread_items.turn_id AND answer.item_position < thread_items.item_position - 1000000000
  ) WHERE item_position >= 1000000000`,
  `INSERT INTO workbench_transcript_item_identities (id, thread_id) SELECT public_id, thread_id FROM ${LEGACY}`,
  `INSERT OR IGNORE INTO workbench_transcript_item_source_aliases (turn_id, source_kind, thread_id, item_identity_id, reference)
    SELECT turn_id, 'stable', thread_id, public_id, 'workbench-questionnaire:' || thread_id || ':' || turn_id || ':' || request_key
    FROM ${LEGACY}`,
  `INSERT INTO thread_items (public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
    SELECT public_id, thread_id, turn_id, item_position + ordinal + (
      SELECT count(*) FROM ${LEGACY} AS earlier WHERE earlier.turn_id = answer.turn_id AND earlier.item_position < answer.item_position
    ), 'questionnaire', created_at, created_at
    FROM ${LEGACY} AS answer`,
  `INSERT INTO thread_item_interactions (
      item_id, item_type, thread_id, request_key, request_id, title, summary, submit_label, state, error_text, resolved_at
    )
    SELECT item.id, 'questionnaire', answer.thread_id, answer.request_key, answer.request_key,
      CASE
        WHEN answer.kind = 'reaction' THEN trim(json_extract(answer.body, '$.question'))
        WHEN (SELECT count(*) FROM json_each(answer.body, '$.questions')) = 1
          THEN coalesce((SELECT trim(value) FROM json_each(answer.body, '$.questions') WHERE type = 'text'), 'Questionnaire')
        ELSE 'Questionnaire'
      END,
      '', 'Submit', CASE WHEN json_type(answer.body, '$.setAside') = 'text' THEN 'cancelled' ELSE 'answered' END, NULL, answer.created_at
    FROM ${LEGACY_ITEMS}`,
  `INSERT INTO thread_interaction_questions (item_id, question_index, question_id, header, question, allow_other, is_secret, reaction)
    SELECT item.id, row_number() OVER (PARTITION BY item.id ORDER BY question.id) - 1, question.key, '', question.value, 1, 0,
      EXISTS (SELECT 1 FROM json_each(answer.body, '$.reactions') AS reaction WHERE reaction.key = question.key)
    FROM ${LEGACY_ITEMS}, json_each(answer.body, '$.questions') AS question
    WHERE answer.kind = 'questionnaire' AND question.type = 'text'
    UNION ALL
    SELECT item.id, 0, 'reaction', '', json_extract(answer.body, '$.question'), 1, 0, 1
    FROM ${LEGACY_ITEMS} WHERE answer.kind = 'reaction'`,
  `INSERT INTO thread_interaction_options (item_id, question_index, option_index, label, description)
    SELECT question.item_id, question.question_index, reaction.option_index, reaction.id, reaction.label
    FROM ${LEGACY_ITEMS} JOIN thread_interaction_questions AS question ON question.item_id = item.id
    CROSS JOIN (${FROZEN_REACTIONS}) AS reaction
    WHERE question.reaction = 1`,
  `INSERT INTO thread_interaction_answers (item_id, question_id, answer_index, answer)
    SELECT item.id, entry.key, value.key, value.value
    FROM ${LEGACY_ITEMS}, json_each(answer.body, '$.answers') AS entry, json_each(entry.value, '$.answers') AS value
    WHERE answer.kind = 'questionnaire' AND value.type = 'text'
      AND EXISTS (SELECT 1 FROM thread_interaction_questions AS question WHERE question.item_id = item.id AND question.question_id = entry.key)
    UNION ALL
    SELECT item.id, 'reaction', pick.key, reaction.id
    FROM ${LEGACY_ITEMS}, json_each(answer.body, '$.reactions') AS pick
    JOIN (${FROZEN_REACTIONS}) AS reaction ON reaction.label = json_extract(pick.value, '$.reaction')
    WHERE answer.kind = 'reaction'
    UNION ALL
    SELECT item.id, 'reaction', json_array_length(answer.body, '$.reactions'), json_extract(answer.body, '$.note')
    FROM ${LEGACY_ITEMS}
    WHERE answer.kind = 'reaction' AND json_type(answer.body, '$.note') = 'text' AND trim(json_extract(answer.body, '$.note')) <> ''`,
  `INSERT INTO thread_interaction_background_asks (item_id, asked_after_item_id, set_aside)
    SELECT item.id,
      CASE WHEN json_type(answer.body, '$.askedAfterItemId') = 'text' AND json_extract(answer.body, '$.askedAfterItemId') <> ''
        THEN json_extract(answer.body, '$.askedAfterItemId') END,
      CASE WHEN json_extract(answer.body, '$.setAside') IN ('dismissed', 'todo') THEN json_extract(answer.body, '$.setAside') END
    FROM ${LEGACY_ITEMS}`,
  `DROP TABLE ${LEGACY}`,
];

const threadItemInteractionsHistory = defineTableHistory({
  versions: [
    tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table: threadItemInteractionsV1, migration: createTable(threadItemInteractionsV1) }),
    tableVersion({
      schemaVersion: databaseReleases.threadGrants.version, table: threadItemInteractionsV2,
      migration: addColumns({ from: threadItemInteractionsV1, to: threadItemInteractionsV2, columns: ["delegate_thread_id", "delegate_title"] }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.backgroundQuestionnaireItems.version, table: threadItemInteractionsV2,
      migration: sqlData(backgroundAnswerSteerConversion),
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
  threadInteractionBackgroundAsks,
});

export type InteractionSchemaRows = {
  [Name in keyof typeof interactionTables]: SelectRow<(typeof interactionTables)[Name]>;
};

export const interactionSchemaHistory = defineSubsystemHistory([
  threadItemWebSearchesHistory,
  threadWebSearchQueriesHistory,
  threadWebSearchResultsHistory,
  // Exists before the interactions' conversion of background answer steers fills it.
  threadInteractionBackgroundAsksHistory,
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
