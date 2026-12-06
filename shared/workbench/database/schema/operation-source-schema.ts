/*
 * Exports:
 * - threadItemOperations: operation source roots.
 * - threadOperationProcessSources: process operation evidence.
 * - threadProcessCommandActions: ordered process command actions.
 * - threadOperationToolSources: tool operation evidence.
 * - threadOperationCallableToolSources: callable arguments, grouping and provider metadata.
 * - threadCallableDynamicContent: ordered dynamic tool output.
 * - threadCallableMcpResults: MCP result owners.
 * - threadCallableMcpResultContent: ordered MCP output; its history carries the stored tool-text bound for every tool table.
 * - threadCallableResultSpills: how much of a spilled result the model received, and where the whole text was saved.
 * - threadOperationCollaborationToolSources: collaboration tool evidence.
 * - threadCollaborationReceivers: ordered collaboration recipients.
 * - threadCollaborationAgentStates: collaboration agent states.
 * - operationSourceTables: current operation table inventory.
 * - OperationSourceSchemaRows: selected operation row types.
 * - operationSourceSchemaHistory: versioned operation table histories.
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
import { addColumns, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, sqlData, tableVersion } from "../../../database/schema/schema-history.ts";

function initialHistory<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    versions: [tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table, migration: createTable(table) })],
    current: table,
  });
}

const threadItemOperationsV1 = defineTable("thread_item_operations", {
  item_id: integer().primaryKey(),
  item_type: enumText("operation").notNull().default("operation"),
  source_kind: enumText("process", "tool").notNull(),
  source_revision: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [
    unique([table.item_id, table.source_revision]),
    unique([table.item_id, table.item_type, table.source_kind, table.source_revision]),
    foreignKey([table.item_id, table.item_type], {
      table: "thread_items",
      columns: ["id", "type"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadItemOperationsHistory = initialHistory(threadItemOperationsV1);
export const threadItemOperations = threadItemOperationsHistory.current;

const threadOperationProcessSourcesV1 = defineTable("thread_operation_process_sources", {
  item_id: integer().primaryKey(),
  item_type: enumText("operation").notNull().default("operation"),
  source_kind: enumText("process").notNull().default("process"),
  source_revision: integer().notNull(),
  state: enumText("queued", "inProgress", "completed", "failed", "declined", "timedOut").notNull(),
  command: text().notNull(),
  cwd: text().notNull(),
  process_id: text(),
  plugin_id: text(),
  script_path: text(),
  output_text: text(),
  exit_code: integer(),
  duration_ms: integer().nonNegative(),
  error_text: text(),
}, (table) => ({
  constraints: [foreignKey([table.item_id, table.item_type, table.source_kind, table.source_revision], {
    table: "thread_item_operations",
    columns: ["item_id", "item_type", "source_kind", "source_revision"],
    onDelete: "CASCADE",
  })],
}));
const threadOperationProcessSourcesHistory = initialHistory(threadOperationProcessSourcesV1);
export const threadOperationProcessSources = threadOperationProcessSourcesHistory.current;

const threadProcessCommandActionsV1 = defineTable("thread_process_command_actions", {
  item_id: integer().notNull().references("thread_operation_process_sources", "item_id", { onDelete: "CASCADE" }),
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
const threadProcessCommandActionsHistory = initialHistory(threadProcessCommandActionsV1);
export const threadProcessCommandActions = threadProcessCommandActionsHistory.current;

const threadOperationToolSourcesV1 = defineTable("thread_operation_tool_sources", {
  item_id: integer().primaryKey(),
  item_type: enumText("operation").notNull().default("operation"),
  source_kind: enumText("tool").notNull().default("tool"),
  source_revision: integer().notNull(),
  tool_kind: enumText("callable", "collaboration").notNull(),
  state: enumText("inProgress", "completed", "failed").notNull(),
  tool_name: text().notNull(),
  duration_ms: integer().nonNegative(),
}, (table) => ({
  constraints: [
    unique([table.item_id, table.tool_kind, table.source_revision, table.state, table.tool_name]),
    foreignKey([table.item_id, table.item_type, table.source_kind, table.source_revision], {
      table: "thread_item_operations",
      columns: ["item_id", "item_type", "source_kind", "source_revision"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadOperationToolSourcesV2 = evolveTable(threadOperationToolSourcesV1, {
  drop: ["state"],
  add: { state: enumText("inProgress", "completed", "failed", "interrupted").notNull() },
});
const threadOperationToolSourcesHistory = defineTableHistory({
  current: threadOperationToolSourcesV2,
  versions: [
    tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table: threadOperationToolSourcesV1, migration: createTable(threadOperationToolSourcesV1) }),
    tableVersion({
      schemaVersion: databaseReleases.callableTools.version,
      table: threadOperationToolSourcesV2,
      migration: rebuildTable({ from: threadOperationToolSourcesV1, to: threadOperationToolSourcesV2 }),
    }),
  ],
});
export const threadOperationToolSources = threadOperationToolSourcesHistory.current;

const threadOperationCallableToolSourcesV1 = defineTable("thread_operation_callable_tool_sources", {
  item_id: integer().primaryKey(),
  tool_kind: enumText("callable").notNull().default("callable"),
  source_revision: integer().notNull(),
  state: enumText("inProgress", "completed", "failed").notNull(),
  tool_name: text().notNull(),
  callable_kind: enumText("mcp", "dynamic").notNull(),
  namespace: text(),
  server_name: text(),
  arguments_json: jsonText().notNull(),
  app_connector_id: text(),
  app_link_id: text(),
  app_resource_uri: text(),
  app_name: text(),
  app_action_name: text(),
  legacy_resource_uri: text(),
  plugin_id: text(),
  read_only_hint: booleanInteger(),
  success: booleanInteger(),
  error_text: text(),
}, (table) => ({
  constraints: [
    unique([table.item_id, table.source_revision, table.callable_kind]),
    check(sql`
      (${table.callable_kind} = ${literal("mcp")} AND ${table.namespace} IS NULL AND ${table.server_name} IS NOT NULL AND ${table.success} IS NULL)
      OR (${table.callable_kind} = ${literal("dynamic")} AND ${table.server_name} IS NULL AND ${table.app_connector_id} IS NULL AND ${table.app_link_id} IS NULL
        AND ${table.app_resource_uri} IS NULL AND ${table.app_name} IS NULL AND ${table.app_action_name} IS NULL
        AND ${table.legacy_resource_uri} IS NULL AND ${table.read_only_hint} IS NULL)
    `),
    foreignKey([table.item_id, table.tool_kind, table.source_revision, table.state, table.tool_name], {
      table: "thread_operation_tool_sources",
      columns: ["item_id", "tool_kind", "source_revision", "state", "tool_name"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadOperationCallableToolSourcesV2 = evolveTable(threadOperationCallableToolSourcesV1, {
  add: { tool_call_group_id: text(), provider_metadata_json: jsonText() },
});
const threadOperationCallableToolSourcesHistory = defineTableHistory({
  current: threadOperationCallableToolSourcesV2,
  versions: [
    tableVersion({
      schemaVersion: databaseReleases.initialTranscript.version,
      table: threadOperationCallableToolSourcesV1,
      migration: createTable(threadOperationCallableToolSourcesV1),
    }),
    tableVersion({
      schemaVersion: databaseReleases.callableToolEvidence.version,
      table: threadOperationCallableToolSourcesV2,
      migration: addColumns({
        from: threadOperationCallableToolSourcesV1, to: threadOperationCallableToolSourcesV2,
        columns: ["tool_call_group_id", "provider_metadata_json"],
      }),
    }),
  ],
});
export const threadOperationCallableToolSources = threadOperationCallableToolSourcesHistory.current;

const threadCallableDynamicContentV1 = defineTable("thread_callable_dynamic_content", {
  item_id: integer().notNull(),
  content_index: integer().notNull(),
  source_revision: integer().notNull(),
  callable_kind: enumText("dynamic").notNull().default("dynamic"),
  content_kind: enumText("inputText", "inputImage", "inputAudio").notNull(),
  text: text(),
  url: text(),
}, (table) => ({
  constraints: [
    primaryKey([table.item_id, table.content_index]),
    check(sql`
      (${table.content_kind} = ${literal("inputText")} AND ${table.text} IS NOT NULL AND ${table.url} IS NULL)
      OR (${table.content_kind} IN (${literal("inputImage")}, ${literal("inputAudio")}) AND ${table.text} IS NULL AND ${table.url} IS NOT NULL)
    `),
    foreignKey([table.item_id, table.source_revision, table.callable_kind], {
      table: "thread_operation_callable_tool_sources",
      columns: ["item_id", "source_revision", "callable_kind"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadCallableDynamicContentHistory = initialHistory(threadCallableDynamicContentV1);
export const threadCallableDynamicContent = threadCallableDynamicContentHistory.current;

const threadCallableMcpResultsV1 = defineTable("thread_callable_mcp_results", {
  item_id: integer().primaryKey(),
  source_revision: integer().notNull(),
  callable_kind: enumText("mcp").notNull().default("mcp"),
  structured_content_json: jsonText(),
  meta_json: jsonText(),
}, (table) => ({
  constraints: [
    unique([table.item_id, table.source_revision]),
    foreignKey([table.item_id, table.source_revision, table.callable_kind], {
      table: "thread_operation_callable_tool_sources",
      columns: ["item_id", "source_revision", "callable_kind"],
      onDelete: "CASCADE",
    }),
  ],
}));
const threadCallableMcpResultsHistory = initialHistory(threadCallableMcpResultsV1);
export const threadCallableMcpResults = threadCallableMcpResultsHistory.current;

const threadCallableMcpResultContentV1 = defineTable("thread_callable_mcp_result_content", {
  item_id: integer().notNull(),
  source_revision: integer().notNull(),
  content_index: integer().notNull(),
  content_kind: enumText("text", "opaque").notNull(),
  text: text(),
  opaque_json: jsonText(),
}, (table) => ({
  constraints: [
    primaryKey([table.item_id, table.source_revision, table.content_index]),
    check(sql`
      (${table.content_kind} = ${literal("text")} AND ${table.text} IS NOT NULL AND ${table.opaque_json} IS NULL)
      OR (${table.content_kind} = ${literal("opaque")} AND ${table.text} IS NULL AND ${table.opaque_json} IS NOT NULL)
    `),
    foreignKey([table.item_id, table.source_revision], {
      table: "thread_callable_mcp_results",
      columns: ["item_id", "source_revision"],
      onDelete: "CASCADE",
    }),
  ],
}));
/**
 * Settlement bounds each tool text to its first and last 512 KiB around an omission marker; this applies the same bound,
 * character for character, to rows stored before it existed. Data only, so it rides on one owning table's history.
 */
const KEPT_EDGE_CHARS = 512 * 1024;
const boundedToolText = (table: string, column: string) => `
  UPDATE ${table} SET ${column} = substr(${column}, 1, ${KEPT_EDGE_CHARS})
    || char(10) || '[Workbench omitted ' || printf('%,d', length(${column}) - ${2 * KEPT_EDGE_CHARS})
    || ' characters to keep the thread responsive]' || char(10) || substr(${column}, -${KEPT_EDGE_CHARS})
  WHERE length(${column}) > ${2 * KEPT_EDGE_CHARS} AND ${column} NOT LIKE 'data:%'`;
const threadCallableMcpResultContentHistory = defineTableHistory({
  current: threadCallableMcpResultContentV1,
  versions: [
    ...initialHistory(threadCallableMcpResultContentV1).versions,
    tableVersion({
      schemaVersion: databaseReleases.boundedStoredToolText.version,
      table: threadCallableMcpResultContentV1,
      migration: sqlData([
        boundedToolText("thread_callable_mcp_result_content", "text"),
        boundedToolText("thread_callable_dynamic_content", "text"),
        boundedToolText("thread_item_tool_outputs", "body_text"),
        boundedToolText("thread_tool_output_parts", "text"),
        boundedToolText("thread_operation_process_sources", "output_text"),
      ]),
    }),
  ],
});
export const threadCallableMcpResultContent = threadCallableMcpResultContentHistory.current;

/**
 * What the model received of a result Workbench spilled: the stored result stays whole, so readers learn the delivered size
 * here. Keyed by item, not result revision, so rewriting the result never loses it; a null path means the save failed.
 */
const threadCallableResultSpillsV1 = defineTable("thread_callable_result_spills", {
  item_id: integer().primaryKey().references("thread_items", "id", { onDelete: "CASCADE" }),
  saved_path: text(),
  delivered_chars: integer().notNull().nonNegative(),
});
const threadCallableResultSpillsHistory = defineTableHistory({
  current: threadCallableResultSpillsV1,
  versions: [tableVersion({
    schemaVersion: databaseReleases.contextAccounting.version, table: threadCallableResultSpillsV1,
    migration: createTable(threadCallableResultSpillsV1),
  })],
});
export const threadCallableResultSpills = threadCallableResultSpillsHistory.current;

const threadOperationCollaborationToolSourcesV1 = defineTable("thread_operation_collaboration_tool_sources", {
  item_id: integer().primaryKey(),
  tool_kind: enumText("collaboration").notNull().default("collaboration"),
  source_revision: integer().notNull(),
  state: enumText("inProgress", "completed", "failed").notNull(),
  tool_name: enumText("spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent").notNull(),
  sender_thread_id: text().notNull(),
  prompt: text(),
  model: text(),
  reasoning_effort: text(),
}, (table) => ({
  constraints: [foreignKey([table.item_id, table.tool_kind, table.source_revision, table.state, table.tool_name], {
    table: "thread_operation_tool_sources",
    columns: ["item_id", "tool_kind", "source_revision", "state", "tool_name"],
    onDelete: "CASCADE",
  })],
}));
const threadOperationCollaborationToolSourcesV2 = evolveTable(threadOperationCollaborationToolSourcesV1, {
  drop: ["state", "tool_name"],
  add: {
    state: enumText("inProgress", "completed", "failed", "interrupted").notNull(),
    tool_name: enumText("spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent", "sendMessage", "followupTask", "interruptAgent", "listAgents").notNull(),
  },
});
const threadOperationCollaborationToolSourcesHistory = defineTableHistory({
  current: threadOperationCollaborationToolSourcesV2,
  versions: [
    tableVersion({ schemaVersion: databaseReleases.initialTranscript.version, table: threadOperationCollaborationToolSourcesV1, migration: createTable(threadOperationCollaborationToolSourcesV1) }),
    tableVersion({
      schemaVersion: databaseReleases.callableTools.version,
      table: threadOperationCollaborationToolSourcesV2,
      migration: rebuildTable({ from: threadOperationCollaborationToolSourcesV1, to: threadOperationCollaborationToolSourcesV2 }),
    }),
  ],
});
export const threadOperationCollaborationToolSources = threadOperationCollaborationToolSourcesHistory.current;

const threadCollaborationReceiversV1 = defineTable("thread_collaboration_receivers", {
  item_id: integer().notNull().references("thread_operation_collaboration_tool_sources", "item_id", { onDelete: "CASCADE" }),
  receiver_index: integer().notNull(),
  receiver_thread_id: text().notNull(),
}, (table) => ({
  constraints: [primaryKey([table.item_id, table.receiver_index])],
}));
const threadCollaborationReceiversHistory = initialHistory(threadCollaborationReceiversV1);
export const threadCollaborationReceivers = threadCollaborationReceiversHistory.current;

const threadCollaborationAgentStatesV1 = defineTable("thread_collaboration_agent_states", {
  item_id: integer().notNull().references("thread_operation_collaboration_tool_sources", "item_id", { onDelete: "CASCADE" }),
  agent_thread_id: text().notNull(),
  status: enumText("pendingInit", "running", "interrupted", "completed", "errored", "shutdown", "notFound").notNull(),
  message: text(),
}, (table) => ({
  constraints: [primaryKey([table.item_id, table.agent_thread_id])],
}));
const threadCollaborationAgentStatesHistory = initialHistory(threadCollaborationAgentStatesV1);
export const threadCollaborationAgentStates = threadCollaborationAgentStatesHistory.current;

export const operationSourceTables = Object.freeze({
  threadItemOperations,
  threadOperationProcessSources,
  threadProcessCommandActions,
  threadOperationToolSources,
  threadOperationCallableToolSources,
  threadCallableDynamicContent,
  threadCallableMcpResults,
  threadCallableMcpResultContent,
  threadCallableResultSpills,
  threadOperationCollaborationToolSources,
  threadCollaborationReceivers,
  threadCollaborationAgentStates,
});

export type OperationSourceSchemaRows = {
  [Name in keyof typeof operationSourceTables]: SelectRow<(typeof operationSourceTables)[Name]>;
};

export const operationSourceSchemaHistory = defineSubsystemHistory([
  threadItemOperationsHistory,
  threadOperationProcessSourcesHistory,
  threadProcessCommandActionsHistory,
  threadOperationToolSourcesHistory,
  threadOperationCallableToolSourcesHistory,
  threadCallableDynamicContentHistory,
  threadCallableMcpResultsHistory,
  threadCallableMcpResultContentHistory,
  threadCallableResultSpillsHistory,
  threadOperationCollaborationToolSourcesHistory,
  threadCollaborationReceiversHistory,
  threadCollaborationAgentStatesHistory,
]);
