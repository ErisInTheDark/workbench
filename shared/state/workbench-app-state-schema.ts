/*
 * Exports:
 * - appStateClientTables: current app-state tables admitted to the browser wire boundary.
 * - appStateTables: complete typed table inventory for app-owned preferences and recoverable drafts.
 * - appStateTableInventory: current tables keyed by SQLite name for checked statement compilation.
 * - appStateSchema: versioned app-state schema installed by the repository.
 * - AppStateRows: inferred selected row types for app-state tables.
 */
import appStateReleases from "./workbench-app-state-releases.ts";
import { workbenchNetworkHistory, workbenchNetworkTables } from "./workbench-network-state-schema.ts";
import {
  blob,
  booleanInteger,
  check,
  defineTable,
  enumText,
  evolveTable,
  foreignKey,
  integer,
  literal,
  primaryKey,
  sql,
  text,
  unique,
  type SelectRow,
  type TableDefinition,
} from "../database/schema/schema-definition.ts";
import {
  addColumns,
  createTable,
  copyDistinctValues,
  deleteRows,
  defineSubsystemHistory,
  defineTableHistory,
  defineWorkbenchDatabaseSchema,
  rebuildTable,
  retireTableHistory,
  sqlData,
  tableVersion,
} from "../database/schema/schema-history.ts";

function initialHistory<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({ migration: createTable(table), schemaVersion: appStateReleases.initialAppState.version, table })],
  });
}

function revisionColumns() {
  return {
    deleted: booleanInteger().notNull().default(0),
    revision: integer().notNull().nonNegative(),
  };
}

function registrationForeignKey() {
  return text().notNull().references("daemon_registrations", "id", { onDelete: "CASCADE" });
}

const appStateMetadataHistory = initialHistory(defineTable("app_state_metadata", {
  id: enumText("singleton").primaryKey(),
  oldest_available_revision: integer().notNull().default(0).nonNegative(),
  revision: integer().notNull().default(0).nonNegative(),
}));

const localDaemonRegistrations = defineTable("daemon_registrations", {
  id: text().primaryKey(),
  kind: enumText("local").notNull(),
  created_at: integer().notNull().nonNegative(),
  revision: integer().notNull().nonNegative(),
}, (table) => ({
  constraints: [unique([table.kind])],
}));
const durableDaemonRegistrations = defineTable("daemon_registrations", {
  id: text().primaryKey(),
  kind: enumText("local", "remote").notNull(),
  durable_daemon_id: text(),
  created_at: integer().notNull().nonNegative(),
  revision: integer().notNull().nonNegative(),
}, table => ({ constraints: [unique([table.durable_daemon_id])] }));
const daemonRegistrationsHistory = defineTableHistory({
  current: durableDaemonRegistrations,
  versions: [
    ...initialHistory(localDaemonRegistrations).versions,
    tableVersion({
      schemaVersion: appStateReleases.durableDaemonRegistrations.version,
      table: durableDaemonRegistrations,
      migration: rebuildTable({ from: localDaemonRegistrations, to: durableDaemonRegistrations }),
    }),
  ],
});

const lastLaunchTargetHistory = initialHistory(defineTable("last_launch_target", {
  id: enumText("singleton").primaryKey(),
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`${table.deleted} = ${literal(0)} OR ${table.project_id} = ${literal("")}`),
  ],
})));

const lastProjectSelections = defineTable("last_project_selections", {
  id: enumText("singleton").primaryKey(),
  mode: enumText("explicit", "unfiltered"),
  ...revisionColumns(),
}, table => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.mode} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.mode} IS NOT NULL)
    `),
    unique([table.id, table.mode, table.deleted]),
  ],
}));
const lastProjectSelectionsHistory = defineTableHistory({
  current: lastProjectSelections,
  versions: [tableVersion({
    migration: createTable(lastProjectSelections),
    schemaVersion: appStateReleases.lastProjectSelection.version,
    table: lastProjectSelections,
  })],
});

const lastProjectSelectionProjects = defineTable("last_project_selection_projects", {
  owner_id: enumText("singleton").notNull().default("singleton"),
  owner_mode: enumText("explicit").notNull().default("explicit"),
  owner_deleted: booleanInteger().notNull().default(0),
  position: integer().notNull().nonNegative(),
  logical_project_id: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.owner_id, table.position]),
    unique([table.owner_id, table.logical_project_id]),
    foreignKey([table.owner_id, table.owner_mode, table.owner_deleted], {
      columns: ["id", "mode", "deleted"],
      onDelete: "CASCADE",
      table: "last_project_selections",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
  ],
}));
const lastProjectSelectionProjectsHistory = defineTableHistory({
  current: lastProjectSelectionProjects,
  versions: [tableVersion({
    migration: createTable(lastProjectSelectionProjects),
    schemaVersion: appStateReleases.lastProjectSelection.version,
    table: lastProjectSelectionProjects,
  })],
});

const globalPreferencesV1 = defineTable("global_preferences", {
  key: enumText(
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "harness",
    "showUnopenableFiles",
    "theme",
    "threadCodeBlockWrap",
    "threadLiveActivityOpen",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV2 = defineTable("global_preferences", {
  key: enumText(
    "appPort",
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "harness",
    "showUnopenableFiles",
    "theme",
    "threadCodeBlockWrap",
    "threadLiveActivityOpen",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV3 = defineTable("global_preferences", {
  key: enumText(
    "appPort",
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "harness",
    "selectedProjectPinPlacement",
    "showUnopenableFiles",
    "theme",
    "threadCodeBlockWrap",
    "threadLiveActivityOpen",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV4 = defineTable("global_preferences", {
  key: enumText(
    "appPort",
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "harness",
    "projectStatusCountsExpanded",
    "projectsOpen",
    "projectTimeGroupCount",
    "reloadNecessaryOpen",
    "selectedProjectPinPlacement",
    "showUnopenableFiles",
    "sidebarCollapsed",
    "theme",
    "threadCodeBlockWrap",
    "threadLiveActivityOpen",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV5 = defineTable("global_preferences", {
  key: enumText(
    "appPort",
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "harness",
    "projectStatusCountsExpanded",
    "projectsOpen",
    "projectTimeGroupCount",
    "reactDevelopmentMode",
    "reloadNecessaryOpen",
    "selectedProjectPinPlacement",
    "showUnopenableFiles",
    "sidebarCollapsed",
    "theme",
    "threadCodeBlockWrap",
    "threadLiveActivityOpen",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV6 = defineTable("global_preferences", {
  key: enumText(
    "appPort",
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "harness",
    "projectStatusCountsExpanded",
    "projectsOpen",
    "projectTimeGroupCount",
    "reactDevelopmentMode",
    "reloadNecessaryOpen",
    "selectedProjectPinPlacement",
    "showUnopenableFiles",
    "sidebarCollapsed",
    "theme",
    "threadCodeBlockWrap",
    "threadLiveActivityOpen",
    "transcriptProjectionMode",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV7 = defineTable("global_preferences", {
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "selectedProjectPinPlacement", "showUnopenableFiles",
    "sidebarCollapsed", "theme", "threadCodeBlockWrap", "threadLiveActivityOpen", "transcriptProjectionMode",
    "voiceInputEnabled",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadLiveActivityOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV8 = defineTable("global_preferences", {
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "selectedProjectPinPlacement", "showUnopenableFiles",
    "sidebarCollapsed", "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadLiveActivityOpen",
    "transcriptProjectionMode", "voiceInputEnabled",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadLiveActivityOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV9 = defineTable("global_preferences", {
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadLiveActivityOpen",
    "transcriptProjectionMode", "voiceInputEnabled",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadLiveActivityOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV10 = defineTable("global_preferences", {
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen",
    "transcriptProjectionMode", "voiceInputEnabled",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV11 = defineTable("global_preferences", {
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled",
  ).primaryKey(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const globalPreferencesV12 = defineTable("global_preferences", {
  ...globalPreferencesV11.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
  ).primaryKey(),
}, table => ({
  constraints: [check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
    ))
  `)],
}));

const globalPreferencesV13 = defineTable("global_preferences", {
  ...globalPreferencesV12.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith",
  ).primaryKey(),
}, table => ({
  constraints: [check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
    ))
  `)],
}));

const globalPreferencesV14 = defineTable("global_preferences", {
  ...globalPreferencesV13.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName",
  ).primaryKey(),
}, table => ({
  constraints: [check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
    ))
  `)],
}));

/** `markTags` rows hold no scalar: they own their list, kept in `global_mark_tags`. */
const globalPreferencesV15 = defineTable("global_preferences", {
  ...globalPreferencesV14.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    ))
  `)],
}));

const globalPreferencesV16 = defineTable("global_preferences", {
  ...globalPreferencesV15.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
    ))
  `)],
}));

const globalPreferencesV17 = defineTable("global_preferences", {
  ...globalPreferencesV16.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
    ))
  `)],
}));

const globalPreferencesV18 = defineTable("global_preferences", {
  ...globalPreferencesV17.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
    ))
  `)],
}));

const globalPreferencesV19 = defineTable("global_preferences", {
  ...globalPreferencesV18.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
    ))
  `)],
}));

const globalPreferencesV20 = defineTable("global_preferences", {
  ...globalPreferencesV19.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
    ))
  `)],
}));

const globalPreferencesV21 = defineTable("global_preferences", {
  ...globalPreferencesV20.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("userAway")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
    ))
  `)],
}));

/** `threadDetailsHidden` rows hold no scalar: they own their list, kept in `global_thread_hidden_details`. */
const globalPreferencesV22 = defineTable("global_preferences", {
  ...globalPreferencesV21.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway", "threadDetailsHidden",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("userAway")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} IN (${literal("markTags")}, ${literal("threadDetailsHidden")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
    ))
  `)],
}));

const globalPreferencesV23 = defineTable("global_preferences", {
  ...globalPreferencesV22.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway", "threadDetailsHidden", "agentNames",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("userAway")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} IN (${literal("markTags")}, ${literal("threadDetailsHidden")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
      OR (${table.key} = ${literal("agentNames")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("prominent")}, ${literal("tooltips")}))
    ))
  `)],
}));

const globalPreferencesV24 = defineTable("global_preferences", {
  ...globalPreferencesV23.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway", "threadDetailsHidden", "agentNames", "sidebarFolderHeader",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("userAway")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} IN (${literal("markTags")}, ${literal("threadDetailsHidden")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
      OR (${table.key} = ${literal("agentNames")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("prominent")}, ${literal("tooltips")}))
      OR (${table.key} = ${literal("sidebarFolderHeader")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("row")}, ${literal("heading")}))
    ))
  `)],
}));

const globalPreferencesV25 = defineTable("global_preferences", {
  ...globalPreferencesV24.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway", "threadDetailsHidden", "agentNames", "sidebarFolderHeader", "confirmHolds",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("userAway")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} IN (${literal("markTags")}, ${literal("threadDetailsHidden")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
      OR (${table.key} = ${literal("agentNames")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("prominent")}, ${literal("tooltips")}))
      OR (${table.key} = ${literal("sidebarFolderHeader")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("row")}, ${literal("heading")}))
      OR (${table.key} = ${literal("confirmHolds")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("normal")}, ${literal("short")}, ${literal("modifier")}))
    ))
  `)],
}));

const globalPreferencesV26 = defineTable("global_preferences", {
  ...globalPreferencesV25.columns,
  key: enumText(
    "appPort", "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "harness", "projectStatusCountsExpanded", "projectsOpen", "projectTimeGroupCount",
    "reactDevelopmentMode", "reloadNecessaryOpen", "showUnopenableFiles", "sidebarCollapsed",
    "theme", "threadCodeBlockWrap", "threadCodeDetails", "threadGitArcProposalsOpen", "threadVisOpen",
    "transcriptProjectionMode", "voiceInputEnabled", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags", "threadAnimationStyle",
    "threadAnimationPerParagraph", "threadModeDenials", "threadUnknownToolCalls", "composerLimitsDetailed",
    "statsPricing", "statsRange", "userAway", "threadDetailsHidden", "agentNames", "sidebarFolderHeader", "confirmHolds",
    "font",
  ).primaryKey(),
}, table => ({
  constraints: [unique([table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND (
      (${table.key} IN (${literal("composerLimitsDetailed")}, ${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("projectStatusCountsExpanded")}, ${literal("projectsOpen")}, ${literal("reactDevelopmentMode")}, ${literal("reloadNecessaryOpen")}, ${literal("showUnopenableFiles")}, ${literal("sidebarCollapsed")}, ${literal("threadAnimationPerParagraph")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}, ${literal("threadGitArcProposalsOpen")}, ${literal("threadModeDenials")}, ${literal("threadUnknownToolCalls")}, ${literal("threadVisOpen")}, ${literal("userAway")}, ${literal("voiceInputEnabled")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("appPort")}, ${literal("editorFontSize")}, ${literal("projectTimeGroupCount")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("harness")}, ${literal("theme")}, ${literal("transcriptProjectionMode")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} IN (${literal("markTags")}, ${literal("threadDetailsHidden")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("threadAnimationStyle")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("soft")}, ${literal("calm")}, ${literal("ink")}, ${literal("pop")}, ${literal("glide")}, ${literal("glow")}, ${literal("typewriter")}))
      OR (${table.key} = ${literal("statsPricing")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("api")}, ${literal("subscription")}))
      OR (${table.key} = ${literal("statsRange")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("7d")}, ${literal("14d")}, ${literal("30d")}, ${literal("90d")}, ${literal("365d")}))
      OR (${table.key} = ${literal("agentNames")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("prominent")}, ${literal("tooltips")}))
      OR (${table.key} = ${literal("sidebarFolderHeader")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("row")}, ${literal("heading")}))
      OR (${table.key} = ${literal("confirmHolds")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("normal")}, ${literal("short")}, ${literal("modifier")}))
      OR (${table.key} = ${literal("font")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("theme")}, ${literal("sans")}, ${literal("serif")}, ${literal("cute")}))
    ))
  `)],
}));

const globalPreferencesHistory = defineTableHistory({
  versions: [
    tableVersion({ migration: createTable(globalPreferencesV1), schemaVersion: appStateReleases.initialAppState.version, table: globalPreferencesV1 }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV1, to: globalPreferencesV2 }),
      schemaVersion: appStateReleases.globalPreferencesV2.version,
      table: globalPreferencesV2,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV2, to: globalPreferencesV3 }),
      schemaVersion: appStateReleases.projectAndGlobalPreferences.version,
      table: globalPreferencesV3,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV3, to: globalPreferencesV4 }),
      schemaVersion: appStateReleases.globalPreferencesV4.version,
      table: globalPreferencesV4,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV4, to: globalPreferencesV5 }),
      schemaVersion: appStateReleases.globalPreferencesV5.version,
      table: globalPreferencesV5,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV5, to: globalPreferencesV6 }),
      schemaVersion: appStateReleases.globalPreferencesV6.version,
      table: globalPreferencesV6,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV6, to: globalPreferencesV7 }),
      schemaVersion: appStateReleases.voiceInputEnabled.version,
      table: globalPreferencesV7,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV7, to: globalPreferencesV8 }),
      schemaVersion: appStateReleases.threadCodeDetails.version,
      table: globalPreferencesV8,
    }),
    tableVersion({
      migration: [
        deleteRows(globalPreferencesV8.name, sql`key = ${literal("selectedProjectPinPlacement")}`),
        rebuildTable({ from: globalPreferencesV8, to: globalPreferencesV9 }),
      ],
      schemaVersion: appStateReleases.removePinPlacement.version,
      table: globalPreferencesV9,
    }),
    tableVersion({
      migration: [
        deleteRows(globalPreferencesV9.name, sql`key = ${literal("threadLiveActivityOpen")}`),
        rebuildTable({ from: globalPreferencesV9, to: globalPreferencesV10 }),
      ],
      schemaVersion: appStateReleases.threadGitArcProposalsOpen.version,
      table: globalPreferencesV10,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV10, to: globalPreferencesV11 }),
      schemaVersion: appStateReleases.threadVisOpen.version,
      table: globalPreferencesV11,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV11, to: globalPreferencesV12 }),
      schemaVersion: appStateReleases.gitPeerSyncMode.version,
      table: globalPreferencesV12,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV12, to: globalPreferencesV13 }),
      schemaVersion: appStateReleases.fileOpenDestinations.version,
      table: globalPreferencesV13,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV13, to: globalPreferencesV14 }),
      schemaVersion: appStateReleases.userName.version,
      table: globalPreferencesV14,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV14, to: globalPreferencesV15 }),
      schemaVersion: appStateReleases.markTags.version,
      table: globalPreferencesV15,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV15, to: globalPreferencesV16 }),
      schemaVersion: appStateReleases.threadAnimationStyle.version,
      table: globalPreferencesV16,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV16, to: globalPreferencesV17 }),
      schemaVersion: appStateReleases.threadAnimationPerParagraph.version,
      table: globalPreferencesV17,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV17, to: globalPreferencesV18 }),
      schemaVersion: appStateReleases.threadHiddenDetails.version,
      table: globalPreferencesV18,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV18, to: globalPreferencesV19 }),
      schemaVersion: appStateReleases.composerLimitsDetailed.version,
      table: globalPreferencesV19,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV19, to: globalPreferencesV20 }),
      schemaVersion: appStateReleases.statsPreferences.version,
      table: globalPreferencesV20,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV20, to: globalPreferencesV21 }),
      schemaVersion: appStateReleases.userAway.version,
      table: globalPreferencesV21,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV21, to: globalPreferencesV22 }),
      schemaVersion: appStateReleases.threadDetailsHidden.version,
      table: globalPreferencesV22,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV22, to: globalPreferencesV23 }),
      schemaVersion: appStateReleases.agentNames.version,
      table: globalPreferencesV23,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV23, to: globalPreferencesV24 }),
      schemaVersion: appStateReleases.sidebarFolders.version,
      table: globalPreferencesV24,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV24, to: globalPreferencesV25 }),
      schemaVersion: appStateReleases.confirmHolds.version,
      table: globalPreferencesV25,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalPreferencesV25, to: globalPreferencesV26 }),
      schemaVersion: appStateReleases.font.version,
      table: globalPreferencesV26,
    }),
  ],
  current: globalPreferencesV26,
});

/** One row per tag of the live global `markTags` preference, in keybind order. */
const globalMarkTags = defineTable("global_mark_tags", {
  owner_key: enumText("markTags").notNull().default("markTags"),
  owner_deleted: booleanInteger().notNull().default(0),
  position: integer().notNull().nonNegative(),
  name: text().notNull(),
  color: enumText("red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "white").notNull(),
}, table => ({
  constraints: [
    primaryKey([table.owner_key, table.position]),
    unique([table.owner_key, table.name]),
    foreignKey([table.owner_key, table.owner_deleted], {
      columns: ["key", "deleted"],
      onDelete: "CASCADE",
      table: "global_preferences",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
    check(sql`${table.position} < ${literal(10)}`),
    check(sql`length(${table.name}) BETWEEN ${literal(1)} AND ${literal(32)}`),
  ],
}));
const globalMarkTagsHistory = defineTableHistory({
  current: globalMarkTags,
  versions: [tableVersion({
    migration: createTable(globalMarkTags),
    schemaVersion: appStateReleases.markTags.version,
    table: globalMarkTags,
  })],
});

/** One row per detail the live global `threadDetailsHidden` preference hides, by display and status. */
const globalThreadHiddenDetailsV1 = defineTable("global_thread_hidden_details", {
  owner_key: enumText("threadDetailsHidden").notNull().default("threadDetailsHidden"),
  owner_deleted: booleanInteger().notNull().default(0),
  surface: enumText("rows", "subagentTabs").notNull(),
  status: enumText("working", "needsAttention", "finished").notNull(),
  detail: enumText(
    "questionnaires", "draft", "draftFiles", "heldAgentMessages", "todos", "feedback", "proposals", "claims", "stash", "time",
  ).notNull(),
}, table => ({
  constraints: [
    primaryKey([table.owner_key, table.surface, table.status, table.detail]),
    foreignKey([table.owner_key, table.owner_deleted], {
      columns: ["key", "deleted"],
      onDelete: "CASCADE",
      table: "global_preferences",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
  ],
}));
/** Closed sidebar folders became a display of their own. */
const globalThreadHiddenDetails = defineTable("global_thread_hidden_details", {
  owner_key: enumText("threadDetailsHidden").notNull().default("threadDetailsHidden"),
  owner_deleted: booleanInteger().notNull().default(0),
  surface: enumText("rows", "subagentTabs", "folders").notNull(),
  status: enumText("working", "needsAttention", "finished").notNull(),
  detail: enumText(
    "questionnaires", "draft", "draftFiles", "heldAgentMessages", "todos", "feedback", "proposals", "claims", "stash", "time",
  ).notNull(),
}, table => ({
  constraints: [
    primaryKey([table.owner_key, table.surface, table.status, table.detail]),
    foreignKey([table.owner_key, table.owner_deleted], {
      columns: ["key", "deleted"],
      onDelete: "CASCADE",
      table: "global_preferences",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
  ],
}));
const globalThreadHiddenDetailsHistory = defineTableHistory({
  current: globalThreadHiddenDetails,
  versions: [
    tableVersion({
      migration: createTable(globalThreadHiddenDetailsV1),
      schemaVersion: appStateReleases.threadDetailsHidden.version,
      table: globalThreadHiddenDetailsV1,
    }),
    tableVersion({
      migration: rebuildTable({ from: globalThreadHiddenDetailsV1, to: globalThreadHiddenDetails }),
      schemaVersion: appStateReleases.sidebarFolders.version,
      table: globalThreadHiddenDetails,
    }),
    // Its own release: a list the user already wrote predates folders, so it starts them on the fresh-install defaults.
    tableVersion({
      migration: sqlData([`INSERT OR IGNORE INTO global_thread_hidden_details (owner_key, owner_deleted, surface, status, detail)
          SELECT 'threadDetailsHidden', 0, 'folders', defaults.status, defaults.detail
          FROM global_preferences, (
            SELECT 'working' AS status, 'stash' AS detail UNION ALL SELECT 'working', 'draft' UNION ALL SELECT 'working', 'todos'
            UNION ALL SELECT 'needsAttention', 'draft' UNION ALL SELECT 'needsAttention', 'todos' UNION ALL SELECT 'needsAttention', 'stash'
            UNION ALL SELECT 'finished', 'feedback' UNION ALL SELECT 'finished', 'stash'
          ) AS defaults
          WHERE global_preferences.key = 'threadDetailsHidden' AND global_preferences.deleted = 0`]),
      schemaVersion: appStateReleases.sidebarFolderDetails.version,
      table: globalThreadHiddenDetails,
    }),
  ],
});

const projectPreferencesV1 = defineTable("project_preferences", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  key: enumText(
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "showUnopenableFiles",
    "theme",
    "threadCodeBlockWrap",
  ).notNull(),
  enabled: booleanInteger(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const projectPreferencesV2 = defineTable("project_preferences", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  key: enumText(
    "composerSpellCheck",
    "editorFontFamily",
    "editorFontSize",
    "editorSpellCheck",
    "fileOpenBehavior",
    "selectedProjectPinPlacement",
    "showUnopenableFiles",
    "theme",
    "threadCodeBlockWrap",
  ).notNull(),
  enabled: booleanInteger(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const projectPreferencesV3 = defineTable("project_preferences", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "selectedProjectPinPlacement", "showUnopenableFiles", "theme",
    "threadCodeBlockWrap", "threadCodeDetails",
  ).notNull(),
  enabled: booleanInteger(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const projectPreferencesV4 = defineTable("project_preferences", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails",
  ).notNull(),
  enabled: booleanInteger(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));

const projectPreferencesV5 = defineTable("project_preferences", {
  ...projectPreferencesV4.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.daemon_registration_id, table.project_id, table.key]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
    ))
  `)],
}));

const projectPreferencesV6 = defineTable("project_preferences", {
  ...projectPreferencesV5.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.daemon_registration_id, table.project_id, table.key]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
    ))
  `)],
}));

const projectPreferencesV7 = defineTable("project_preferences", {
  ...projectPreferencesV6.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.daemon_registration_id, table.project_id, table.key]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
    ))
  `)],
}));

const projectPreferencesHistory = defineTableHistory({
  versions: [
    tableVersion({ migration: createTable(projectPreferencesV1), schemaVersion: appStateReleases.initialAppState.version, table: projectPreferencesV1 }),
    tableVersion({
      migration: rebuildTable({ from: projectPreferencesV1, to: projectPreferencesV2 }),
      schemaVersion: appStateReleases.projectAndGlobalPreferences.version,
      table: projectPreferencesV2,
    }),
    tableVersion({
      migration: rebuildTable({ from: projectPreferencesV2, to: projectPreferencesV3 }),
      schemaVersion: appStateReleases.threadCodeDetails.version,
      table: projectPreferencesV3,
    }),
    tableVersion({
      migration: [
        deleteRows(projectPreferencesV3.name, sql`key = ${literal("selectedProjectPinPlacement")}`),
        rebuildTable({ from: projectPreferencesV3, to: projectPreferencesV4 }),
      ],
      schemaVersion: appStateReleases.removePinPlacement.version,
      table: projectPreferencesV4,
    }),
    tableVersion({
      migration: rebuildTable({ from: projectPreferencesV4, to: projectPreferencesV5 }),
      schemaVersion: appStateReleases.gitPeerSyncMode.version,
      table: projectPreferencesV5,
    }),
    tableVersion({
      migration: rebuildTable({ from: projectPreferencesV5, to: projectPreferencesV6 }),
      schemaVersion: appStateReleases.fileOpenDestinations.version,
      table: projectPreferencesV6,
    }),
    tableVersion({
      migration: rebuildTable({ from: projectPreferencesV6, to: projectPreferencesV7 }),
      schemaVersion: appStateReleases.userName.version,
      table: projectPreferencesV7,
    }),
  ],
  current: projectPreferencesV7,
});

const logicalProjectPreferences = defineTable("logical_project_preferences", {
  logical_project_id: text().notNull(),
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "selectedProjectPinPlacement", "showUnopenableFiles", "theme",
    "threadCodeBlockWrap", "threadCodeDetails",
  ).notNull(),
  enabled: booleanInteger(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    primaryKey([table.logical_project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("selectedProjectPinPlacement")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));
const logicalProjectPreferencesV2 = defineTable("logical_project_preferences", {
  logical_project_id: text().notNull(),
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails",
  ).notNull(),
  enabled: booleanInteger(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  text_value: text(),
  ...revisionColumns(),
}, table => ({
  constraints: [
    primaryKey([table.logical_project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
        (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
        OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
        OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      ))
    `),
  ],
}));
const logicalProjectPreferencesV3 = defineTable("logical_project_preferences", {
  ...logicalProjectPreferencesV2.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.logical_project_id, table.key]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
    ))
  `)],
}));
const logicalProjectPreferencesV4 = defineTable("logical_project_preferences", {
  ...logicalProjectPreferencesV3.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.logical_project_id, table.key]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
    ))
  `)],
}));

const logicalProjectPreferencesV5 = defineTable("logical_project_preferences", {
  ...logicalProjectPreferencesV4.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.logical_project_id, table.key]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
    ))
  `)],
}));

/** `markTags` overrides hold no scalar: they own their list, kept in `logical_project_mark_tags`. */
const logicalProjectPreferencesV6 = defineTable("logical_project_preferences", {
  ...logicalProjectPreferencesV5.columns,
  key: enumText(
    "composerSpellCheck", "editorFontFamily", "editorFontSize", "editorSpellCheck",
    "fileOpenBehavior", "showUnopenableFiles", "theme", "threadCodeBlockWrap", "threadCodeDetails", "gitPeerSyncMode",
    "openMarkdownFilesWith", "openSvgFilesWith", "openOtherFilesWith", "userName", "markTags",
  ).notNull(),
}, table => ({
  constraints: [primaryKey([table.logical_project_id, table.key]), unique([table.logical_project_id, table.key, table.deleted]), check(sql`
    (${table.deleted} = ${literal(1)} AND ${table.enabled} IS NULL AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    OR (${table.deleted} = ${literal(0)} AND ${table.enabled} IS NOT NULL AND (
      (${table.key} IN (${literal("composerSpellCheck")}, ${literal("editorSpellCheck")}, ${literal("showUnopenableFiles")}, ${literal("threadCodeBlockWrap")}, ${literal("threadCodeDetails")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
      OR (${table.key} = ${literal("editorFontSize")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL AND ${table.text_value} IS NULL)
      OR (${table.key} IN (${literal("editorFontFamily")}, ${literal("fileOpenBehavior")}, ${literal("theme")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NOT NULL)
      OR (${table.key} = ${literal("gitPeerSyncMode")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("merge")}, ${literal("rebase")}))
      OR (${table.key} IN (${literal("openMarkdownFilesWith")}, ${literal("openSvgFilesWith")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("workbench")}, ${literal("vscode")}))
      OR (${table.key} = ${literal("openOtherFilesWith")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND ${table.text_value} IN (${literal("vscode")}, ${literal("none")}))
      OR (${table.key} = ${literal("userName")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL
        AND ${table.text_value} IS NOT NULL AND length(${table.text_value}) <= ${literal(40)})
      OR (${table.key} = ${literal("markTags")} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL AND ${table.text_value} IS NULL)
    ))
  `)],
}));

const logicalProjectPreferencesHistory = defineTableHistory({
  versions: [
    tableVersion({
      schemaVersion: appStateReleases.logicalProjectPreferences.version,
      table: logicalProjectPreferences,
      migration: createTable(logicalProjectPreferences),
    }),
    tableVersion({
      migration: [
        deleteRows(logicalProjectPreferences.name, sql`key = ${literal("selectedProjectPinPlacement")}`),
        rebuildTable({ from: logicalProjectPreferences, to: logicalProjectPreferencesV2 }),
      ],
      schemaVersion: appStateReleases.removePinPlacement.version,
      table: logicalProjectPreferencesV2,
    }),
    tableVersion({
      migration: rebuildTable({ from: logicalProjectPreferencesV2, to: logicalProjectPreferencesV3 }),
      schemaVersion: appStateReleases.gitPeerSyncMode.version,
      table: logicalProjectPreferencesV3,
    }),
    tableVersion({
      migration: rebuildTable({ from: logicalProjectPreferencesV3, to: logicalProjectPreferencesV4 }),
      schemaVersion: appStateReleases.fileOpenDestinations.version,
      table: logicalProjectPreferencesV4,
    }),
    tableVersion({
      migration: rebuildTable({ from: logicalProjectPreferencesV4, to: logicalProjectPreferencesV5 }),
      schemaVersion: appStateReleases.userName.version,
      table: logicalProjectPreferencesV5,
    }),
    tableVersion({
      migration: rebuildTable({ from: logicalProjectPreferencesV5, to: logicalProjectPreferencesV6 }),
      schemaVersion: appStateReleases.markTags.version,
      table: logicalProjectPreferencesV6,
    }),
  ],
  current: logicalProjectPreferencesV6,
});

/** One row per tag of a live logical-project `markTags` override, in keybind order. */
const logicalProjectMarkTags = defineTable("logical_project_mark_tags", {
  logical_project_id: text().notNull(),
  owner_key: enumText("markTags").notNull().default("markTags"),
  owner_deleted: booleanInteger().notNull().default(0),
  position: integer().notNull().nonNegative(),
  name: text().notNull(),
  color: enumText("red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "white").notNull(),
}, table => ({
  constraints: [
    primaryKey([table.logical_project_id, table.owner_key, table.position]),
    unique([table.logical_project_id, table.owner_key, table.name]),
    foreignKey([table.logical_project_id, table.owner_key, table.owner_deleted], {
      columns: ["logical_project_id", "key", "deleted"],
      onDelete: "CASCADE",
      table: "logical_project_preferences",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
    check(sql`${table.position} < ${literal(10)}`),
    check(sql`length(${table.name}) BETWEEN ${literal(1)} AND ${literal(32)}`),
  ],
}));
const logicalProjectMarkTagsHistory = defineTableHistory({
  current: logicalProjectMarkTags,
  versions: [tableVersion({
    migration: createTable(logicalProjectMarkTags),
    schemaVersion: appStateReleases.markTags.version,
    table: logicalProjectMarkTags,
  })],
});

const projectSidebarPreferencesHistory = initialHistory(defineTable("project_sidebar_preferences", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  key: enumText(
    "browseSessionsOpen",
    "explorerOpen",
    "pinnedStatusCountsExpanded",
    "pinnedThreadsOpen",
    "projectStatusCountsExpanded",
    "projectsOpen",
    "projectTimeGroupCount",
    "reloadNecessaryOpen",
    "settledThreadItemLimit",
    "settledThreadsOpen",
    "sidebarCollapsed",
    "threadsOpen",
  ).notNull(),
  boolean_value: booleanInteger(),
  integer_value: integer(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND (
        (${table.key} IN (${literal("projectTimeGroupCount")}, ${literal("settledThreadItemLimit")}) AND ${table.boolean_value} IS NULL AND ${table.integer_value} IS NOT NULL)
        OR (${table.key} NOT IN (${literal("projectTimeGroupCount")}, ${literal("settledThreadItemLimit")}) AND ${table.boolean_value} IS NOT NULL AND ${table.integer_value} IS NULL)
      ))
    `),
  ],
})));

const projectSidebarFoldersHistory = initialHistory(defineTable("project_sidebar_folders", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  scope: enumText("pinned", "thread").notNull(),
  folder_id: text().notNull(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [primaryKey([table.daemon_registration_id, table.project_id, table.scope, table.folder_id])],
})));

const projectExpandedDirectoriesHistory = initialHistory(defineTable("project_expanded_directories", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  path: text().notNull(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [primaryKey([table.daemon_registration_id, table.project_id, table.path])],
})));

const fileDraftsHistory = initialHistory(defineTable("file_drafts", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  path: text().notNull(),
  baseline_content: text(),
  content: text(),
  expected_mtime_ms: integer(),
  head_content: text(),
  mode: enumText("rich", "plain"),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.path]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.baseline_content} IS NULL AND ${table.content} IS NULL AND ${table.expected_mtime_ms} IS NULL AND ${table.head_content} IS NULL AND ${table.mode} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.baseline_content} IS NOT NULL AND ${table.content} IS NOT NULL AND ${table.mode} IS NOT NULL)
    `),
  ],
})));

/** Optional undo history of one live file draft; its frames replay from the first snapshot. */
const fileDraftHistories = defineTable("file_draft_histories", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  path: text().notNull(),
  current_index: integer().notNull().nonNegative(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.path]),
    foreignKey([table.daemon_registration_id, table.project_id, table.path], {
      columns: ["daemon_registration_id", "project_id", "path"],
      onDelete: "CASCADE",
      table: "file_drafts",
    }),
  ],
}));
const fileDraftHistoriesHistory = defineTableHistory({
  current: fileDraftHistories,
  versions: [tableVersion({
    migration: createTable(fileDraftHistories),
    schemaVersion: appStateReleases.fileDraftHistory.version,
    table: fileDraftHistories,
  })],
});

const fileDraftHistoryFrames = defineTable("file_draft_history_frames", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  path: text().notNull(),
  position: integer().notNull().nonNegative(),
  kind: enumText("snapshot", "patch").notNull(),
  content: text(),
  patch_start: integer().nonNegative(),
  deleted_text: text(),
  inserted_text: text(),
  timestamp: integer().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.path, table.position]),
    foreignKey([table.daemon_registration_id, table.project_id, table.path], {
      columns: ["daemon_registration_id", "project_id", "path"],
      onDelete: "CASCADE",
      table: "file_draft_histories",
    }),
    check(sql`
      (${table.kind} = ${literal("snapshot")} AND ${table.content} IS NOT NULL
        AND ${table.patch_start} IS NULL AND ${table.deleted_text} IS NULL AND ${table.inserted_text} IS NULL)
      OR (${table.kind} = ${literal("patch")} AND ${table.content} IS NULL
        AND ${table.patch_start} IS NOT NULL AND ${table.deleted_text} IS NOT NULL AND ${table.inserted_text} IS NOT NULL)
    `),
  ],
}));
const fileDraftHistoryFramesHistory = defineTableHistory({
  current: fileDraftHistoryFrames,
  versions: [tableVersion({
    migration: createTable(fileDraftHistoryFrames),
    schemaVersion: appStateReleases.fileDraftHistory.version,
    table: fileDraftHistoryFrames,
  })],
});

const composerDraftsHistory = initialHistory(defineTable("composer_drafts", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  text: text(),
  updated_at: integer(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.text} IS NULL AND ${table.updated_at} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.text} IS NOT NULL AND ${table.updated_at} IS NOT NULL)
    `),
    unique([table.daemon_registration_id, table.project_id, table.thread_id, table.deleted]),
  ],
})));

function composerOwnerConstraints(table: {
  daemon_registration_id: Parameters<typeof foreignKey>[0][number];
  owner_deleted: Parameters<typeof foreignKey>[0][number];
  project_id: Parameters<typeof foreignKey>[0][number];
  thread_id: Parameters<typeof foreignKey>[0][number];
}) {
  return [
    foreignKey([table.daemon_registration_id, table.project_id, table.thread_id, table.owner_deleted], {
      columns: ["daemon_registration_id", "project_id", "thread_id", "deleted"],
      onDelete: "CASCADE",
      table: "composer_drafts",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
  ];
}

const composerDraftAttachmentsV1 = defineTable("composer_draft_attachments", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  id: text().notNull(),
  url: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.id]),
    ...composerOwnerConstraints(table),
  ],
}));
const composerDraftAttachments = evolveTable(composerDraftAttachmentsV1, {
  add: { position: integer().notNull().nonNegative().default(0) },
});
/** What a draft attachment is: an image (url holds stored content or a legacy data url), a stored file, or a project file pointer. */
function draftAttachmentKindColumns() {
  return {
    kind: enumText("image", "file", "projectFile").notNull().default("image"),
    media_type: text(),
    file_name: text(),
    file_path: text(),
    bytes: integer().nonNegative(),
  };
}

function draftAttachmentKindCheck(table: {
  kind: Parameters<typeof foreignKey>[0][number];
  url: Parameters<typeof foreignKey>[0][number];
  media_type: Parameters<typeof foreignKey>[0][number];
  file_name: Parameters<typeof foreignKey>[0][number];
  file_path: Parameters<typeof foreignKey>[0][number];
  bytes: Parameters<typeof foreignKey>[0][number];
}) {
  return check(sql`
    (${table.kind} = ${literal("image")} AND ${table.file_name} IS NULL AND ${table.file_path} IS NULL)
    OR (${table.kind} = ${literal("file")} AND ${table.media_type} IS NOT NULL AND ${table.file_name} IS NOT NULL
      AND ${table.bytes} IS NOT NULL AND ${table.file_path} IS NULL)
    OR (${table.kind} = ${literal("projectFile")} AND ${table.url} = ${literal("")} AND ${table.media_type} IS NULL
      AND ${table.file_name} IS NOT NULL AND ${table.file_path} IS NOT NULL AND ${table.bytes} IS NOT NULL)
  `);
}

const composerDraftAttachmentsV3 = defineTable("composer_draft_attachments", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  id: text().notNull(),
  url: text().notNull(),
  position: integer().notNull().nonNegative().default(0),
  ...draftAttachmentKindColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.id]),
    ...composerOwnerConstraints(table),
    draftAttachmentKindCheck(table),
  ],
}));
const composerDraftAttachmentsHistory = defineTableHistory({
  current: composerDraftAttachmentsV3,
  versions: [
    tableVersion({ schemaVersion: appStateReleases.initialAppState.version,
      table: composerDraftAttachmentsV1, migration: createTable(composerDraftAttachmentsV1) }),
    tableVersion({ schemaVersion: appStateReleases.attachmentOrder.version,
      table: composerDraftAttachments, migration: addColumns({
        from: composerDraftAttachmentsV1, to: composerDraftAttachments, columns: ["position"],
      }) }),
    tableVersion({ schemaVersion: appStateReleases.draftFileAttachments.version,
      table: composerDraftAttachmentsV3, migration: rebuildTable({ from: composerDraftAttachments, to: composerDraftAttachmentsV3 }) }),
  ],
});

/** Saved attachment content in upload order; chunks precede their attachment row, which completion inserts. */
const composerDraftAttachmentChunks = defineTable("composer_draft_attachment_chunks", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  attachment_id: text().notNull(),
  chunk_index: integer().notNull().nonNegative(),
  content: blob().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.attachment_id, table.chunk_index]),
    ...composerOwnerConstraints(table),
  ],
}));
const composerDraftAttachmentChunksHistory = defineTableHistory({
  current: composerDraftAttachmentChunks,
  versions: [tableVersion({
    migration: createTable(composerDraftAttachmentChunks),
    schemaVersion: appStateReleases.draftFileAttachments.version,
    table: composerDraftAttachmentChunks,
  })],
});

const composerDraftReferences = defineTable("composer_draft_references", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  position: integer().notNull().nonNegative(),
  kind: enumText("feedback", "updateIssue").notNull(),
  body: text().notNull(),
  feedback_id: integer().nonNegative(),
  feedback_daemon_id: text(),
  feedback_category: enumText("bug", "confusion", "opportunity", "waste"),
  feedback_title: text(),
  feedback_author: text(),
  feedback_thread: text(),
  feedback_created_at: integer().nonNegative(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.position]),
    ...composerOwnerConstraints(table),
    check(sql`
      (${table.kind} = ${literal("updateIssue")}
        AND ${table.feedback_id} IS NULL
        AND ${table.feedback_daemon_id} IS NULL
        AND ${table.feedback_category} IS NULL
        AND ${table.feedback_title} IS NULL
        AND ${table.feedback_author} IS NULL
        AND ${table.feedback_thread} IS NULL
        AND ${table.feedback_created_at} IS NULL)
      OR (${table.kind} = ${literal("feedback")}
        AND ${table.feedback_id} IS NOT NULL
        AND ${table.feedback_daemon_id} IS NOT NULL
        AND ${table.feedback_category} IS NOT NULL
        AND ${table.feedback_title} IS NOT NULL
        AND ${table.feedback_author} IS NOT NULL
        AND ${table.feedback_thread} IS NOT NULL
        AND ${table.feedback_created_at} IS NOT NULL)
    `),
  ],
}));
const composerDraftReferencesHistory = defineTableHistory({
  current: composerDraftReferences,
  versions: [tableVersion({
    migration: createTable(composerDraftReferences),
    schemaVersion: appStateReleases.composerDraftReferences.version,
    table: composerDraftReferences,
  })],
});

const composerDraftImageContent = defineTable("composer_draft_image_content", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  attachment_id: text().notNull(),
  media_type: enumText("image/png", "image/jpeg", "image/webp", "image/gif").notNull(),
  content: blob().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.attachment_id]),
    foreignKey([table.daemon_registration_id, table.project_id, table.thread_id, table.attachment_id], {
      columns: ["daemon_registration_id", "project_id", "thread_id", "id"],
      onDelete: "CASCADE",
      table: "composer_draft_attachments",
    }),
  ],
}));
/** An image or file whose content lives in its draft's attachment chunks; any other url is legacy inline image data. */
export const APP_STATE_STORED_ATTACHMENT_URL = "workbench:stored-content";
const LEGACY_STORED_IMAGE_URL = "workbench:stored-image";

/** Moves single-blob image content into chunk 0 and onto the attachment row before the blob table retires. */
function moveImageContentToChunks(input: { content: string; attachments: string; chunks: string; owner: readonly string[]; attachmentKey: string }) {
  const ownerMatch = [...input.owner.map(column => [column, column]), ["attachment_id", input.attachmentKey]]
    .map(([content, attachment]) => `c.${content} = ${input.attachments}.${attachment}`).join(" AND ");
  return sqlData([
    `UPDATE ${input.attachments} SET
      media_type = (SELECT c.media_type FROM ${input.content} c WHERE ${ownerMatch}),
      bytes = (SELECT length(c.content) FROM ${input.content} c WHERE ${ownerMatch}),
      url = '${APP_STATE_STORED_ATTACHMENT_URL}'
      WHERE url = '${LEGACY_STORED_IMAGE_URL}'`,
    `INSERT INTO ${input.chunks} (${input.owner.join(", ")}, owner_deleted, attachment_id, chunk_index, content)
      SELECT ${input.owner.join(", ")}, 0, attachment_id, 0, content FROM ${input.content}`,
  ]);
}

const composerDraftImageContentHistory = retireTableHistory(defineTableHistory({
  current: composerDraftImageContent,
  versions: [
    tableVersion({
      migration: createTable(composerDraftImageContent),
      schemaVersion: appStateReleases.draftImageContent.version,
      table: composerDraftImageContent,
    }),
    tableVersion({
      migration: moveImageContentToChunks({
        content: "composer_draft_image_content", attachments: "composer_draft_attachments",
        chunks: "composer_draft_attachment_chunks", owner: ["daemon_registration_id", "project_id", "thread_id"], attachmentKey: "id",
      }),
      schemaVersion: appStateReleases.draftFileAttachments.version,
      table: composerDraftImageContent,
    }),
  ],
}), appStateReleases.retiredDraftImageContent.version);

const questionnaireDraftsHistory = initialHistory(defineTable("questionnaire_drafts", {
  daemon_registration_id: registrationForeignKey(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  updated_at: integer(),
  ...revisionColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key]),
    check(sql`
      (${table.deleted} = ${literal(1)} AND ${table.updated_at} IS NULL)
      OR (${table.deleted} = ${literal(0)} AND ${table.updated_at} IS NOT NULL)
    `),
    unique([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.deleted]),
  ],
})));

function questionnaireOwnerConstraints(table: {
  daemon_registration_id: Parameters<typeof foreignKey>[0][number];
  owner_deleted: Parameters<typeof foreignKey>[0][number];
  project_id: Parameters<typeof foreignKey>[0][number];
  request_key: Parameters<typeof foreignKey>[0][number];
  thread_id: Parameters<typeof foreignKey>[0][number];
}) {
  return [
    foreignKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.owner_deleted], {
      columns: ["daemon_registration_id", "project_id", "thread_id", "request_key", "deleted"],
      onDelete: "CASCADE",
      table: "questionnaire_drafts",
    }),
    check(sql`${table.owner_deleted} = ${literal(0)}`),
  ];
}

const questionnaireDraftAnswersHistory = initialHistory(defineTable("questionnaire_draft_answers", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  key: text().notNull(),
  answer: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.key]),
    ...questionnaireOwnerConstraints(table),
  ],
})));

const questionnaireDraftSelectionsHistory = initialHistory(defineTable("questionnaire_draft_selections", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  key: text().notNull(),
  value: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.key, table.value]),
    ...questionnaireOwnerConstraints(table),
  ],
})));

const questionnaireDraftAttachmentsV1 = defineTable("questionnaire_draft_attachments", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  key: text().notNull(),
  url: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.key]),
    ...questionnaireOwnerConstraints(table),
  ],
}));
const questionnaireDraftAttachments = evolveTable(questionnaireDraftAttachmentsV1, {
  add: { position: integer().notNull().nonNegative().default(0) },
});
const questionnaireDraftAttachmentsV3 = defineTable("questionnaire_draft_attachments", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  key: text().notNull(),
  url: text().notNull(),
  position: integer().notNull().nonNegative().default(0),
  ...draftAttachmentKindColumns(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.key]),
    ...questionnaireOwnerConstraints(table),
    draftAttachmentKindCheck(table),
  ],
}));
const questionnaireDraftAttachmentsHistory = defineTableHistory({
  current: questionnaireDraftAttachmentsV3,
  versions: [
    tableVersion({ schemaVersion: appStateReleases.initialAppState.version,
      table: questionnaireDraftAttachmentsV1, migration: createTable(questionnaireDraftAttachmentsV1) }),
    tableVersion({ schemaVersion: appStateReleases.attachmentOrder.version,
      table: questionnaireDraftAttachments, migration: addColumns({
        from: questionnaireDraftAttachmentsV1, to: questionnaireDraftAttachments, columns: ["position"],
      }) }),
    tableVersion({ schemaVersion: appStateReleases.draftFileAttachments.version,
      table: questionnaireDraftAttachmentsV3,
      migration: rebuildTable({ from: questionnaireDraftAttachments, to: questionnaireDraftAttachmentsV3 }) }),
  ],
});

const questionnaireDraftAttachmentChunks = defineTable("questionnaire_draft_attachment_chunks", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  attachment_id: text().notNull(),
  chunk_index: integer().notNull().nonNegative(),
  content: blob().notNull(),
}, table => ({
  constraints: [
    primaryKey([
      table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.attachment_id, table.chunk_index,
    ]),
    ...questionnaireOwnerConstraints(table),
  ],
}));
const questionnaireDraftAttachmentChunksHistory = defineTableHistory({
  current: questionnaireDraftAttachmentChunks,
  versions: [tableVersion({
    migration: createTable(questionnaireDraftAttachmentChunks),
    schemaVersion: appStateReleases.draftFileAttachments.version,
    table: questionnaireDraftAttachmentChunks,
  })],
});

const questionnaireDraftImageContent = defineTable("questionnaire_draft_image_content", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  attachment_id: text().notNull(),
  media_type: enumText("image/png", "image/jpeg", "image/webp", "image/gif").notNull(),
  content: blob().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.attachment_id]),
    foreignKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.attachment_id], {
      columns: ["daemon_registration_id", "project_id", "thread_id", "request_key", "key"],
      onDelete: "CASCADE",
      table: "questionnaire_draft_attachments",
    }),
  ],
}));
const questionnaireDraftImageContentHistory = retireTableHistory(defineTableHistory({
  current: questionnaireDraftImageContent,
  versions: [
    tableVersion({
      migration: createTable(questionnaireDraftImageContent),
      schemaVersion: appStateReleases.draftImageContent.version,
      table: questionnaireDraftImageContent,
    }),
    tableVersion({
      migration: moveImageContentToChunks({
        content: "questionnaire_draft_image_content", attachments: "questionnaire_draft_attachments",
        chunks: "questionnaire_draft_attachment_chunks",
        owner: ["daemon_registration_id", "project_id", "thread_id", "request_key"], attachmentKey: "key",
      }),
      schemaVersion: appStateReleases.draftFileAttachments.version,
      table: questionnaireDraftImageContent,
    }),
  ],
}), appStateReleases.retiredDraftImageContent.version);

/** A status-row questionnaire's draft keeps what it answers, so the app can keep showing it once its daemon forgot it. */
const questionnaireDraftSources = defineTable("questionnaire_draft_sources", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  /** Where it was asked in its thread, for jumping back there. */
  asked_after_item_id: text(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key]),
    ...questionnaireOwnerConstraints(table),
  ],
}));
const questionnaireDraftQuestions = defineTable("questionnaire_draft_questions", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  position: integer().notNull().nonNegative(),
  question_id: text().notNull(),
  header: text().notNull(),
  question: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.position]),
    ...questionnaireOwnerConstraints(table),
  ],
}));
const questionnaireDraftQuestionOptions = defineTable("questionnaire_draft_question_options", {
  daemon_registration_id: text().notNull(),
  project_id: text().notNull(),
  thread_id: text().notNull(),
  request_key: text().notNull(),
  owner_deleted: booleanInteger().notNull().default(0),
  question_position: integer().notNull().nonNegative(),
  position: integer().notNull().nonNegative(),
  label: text().notNull(),
  description: text().notNull(),
}, (table) => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.project_id, table.thread_id, table.request_key, table.question_position, table.position]),
    ...questionnaireOwnerConstraints(table),
  ],
}));
const questionnaireDraftSourcesHistory = defineTableHistory({
  current: questionnaireDraftSources,
  versions: [tableVersion({
    migration: createTable(questionnaireDraftSources), schemaVersion: appStateReleases.questionnaireDraftSources.version, table: questionnaireDraftSources,
  })],
});
const questionnaireDraftQuestionsHistory = defineTableHistory({
  current: questionnaireDraftQuestions,
  versions: [tableVersion({
    migration: createTable(questionnaireDraftQuestions), schemaVersion: appStateReleases.questionnaireDraftSources.version, table: questionnaireDraftQuestions,
  })],
});
const questionnaireDraftQuestionOptionsHistory = defineTableHistory({
  current: questionnaireDraftQuestionOptions,
  versions: [tableVersion({
    migration: createTable(questionnaireDraftQuestionOptions), schemaVersion: appStateReleases.questionnaireDraftSources.version,
    table: questionnaireDraftQuestionOptions,
  })],
});

const modelPreferences = defineTable("model_preferences", {
  harness: enumText("codex", "copilot", "opencode").notNull(),
  model_id: text().notNull(),
  favourite: booleanInteger().notNull(),
  ...revisionColumns(),
}, table => ({
  constraints: [primaryKey([table.harness, table.model_id])],
}));

const workbenchHarnesses = defineTable("workbench_harnesses", { id: text().primaryKey() });
const workbenchHarnessesHistory = defineTableHistory({
  current: workbenchHarnesses,
  versions: [tableVersion({
    schemaVersion: appStateReleases.providerReferences.version,
    table: workbenchHarnesses,
    migration: createTable(workbenchHarnesses),
  })],
});
const providerModelPreferences = evolveTable(modelPreferences, {
  drop: ["harness"],
  add: { harness: text().notNull().references("workbench_harnesses", "id") },
});
const modelPreferencesHistory = defineTableHistory({
  current: providerModelPreferences,
  versions: [tableVersion({
    migration: createTable(modelPreferences),
    schemaVersion: appStateReleases.modelPreferences.version,
    table: modelPreferences,
  }), tableVersion({
    schemaVersion: appStateReleases.providerReferences.version,
    table: providerModelPreferences,
    migration: [
      copyDistinctValues({ from: modelPreferences, sourceColumn: "harness", to: workbenchHarnesses, targetColumn: "id" }),
      rebuildTable({ from: modelPreferences, to: providerModelPreferences }),
    ],
  })],
});

const modelGroupDisclosures = defineTable("model_group_disclosures", {
  group_id: text().primaryKey(),
  open: booleanInteger().notNull(),
  ...revisionColumns(),
});
const modelGroupDisclosuresHistory = defineTableHistory({
  current: modelGroupDisclosures,
  versions: [tableVersion({
    migration: createTable(modelGroupDisclosures),
    schemaVersion: appStateReleases.modelGroupDisclosures.version,
    table: modelGroupDisclosures,
  })],
});

/** Model allowances (quota windows only some models spend) this browser hides from its usage surfaces. */
const hiddenLimitAllowances = defineTable("hidden_limit_allowances", {
  harness: text().notNull().references("workbench_harnesses", "id"),
  models: text().notNull(),
  ...revisionColumns(),
}, table => ({
  constraints: [primaryKey([table.harness, table.models])],
}));
const hiddenLimitAllowancesHistory = defineTableHistory({
  current: hiddenLimitAllowances,
  versions: [tableVersion({
    migration: createTable(hiddenLimitAllowances),
    schemaVersion: appStateReleases.hiddenLimitAllowances.version,
    table: hiddenLimitAllowances,
  })],
});

/** Folders this browser folds into the end of their project's section in folder pickers. */
const foldedProjectFolders = defineTable("folded_project_folders", {
  daemon_id: text().notNull(),
  project_id: text().notNull(),
  ...revisionColumns(),
}, table => ({
  constraints: [primaryKey([table.daemon_id, table.project_id])],
}));
const foldedProjectFoldersHistory = defineTableHistory({
  current: foldedProjectFolders,
  versions: [tableVersion({
    migration: createTable(foldedProjectFolders),
    schemaVersion: appStateReleases.foldedProjectFolders.version,
    table: foldedProjectFolders,
  })],
});

const projectAliases = defineTable("project_aliases", {
  daemon_registration_id: registrationForeignKey(),
  alias: text().notNull(),
  project_id: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_registration_id, table.alias]),
    check(sql`${table.alias} <> ${table.project_id}`),
  ],
}));
const projectAliasesHistory = defineTableHistory({
  current: projectAliases,
  versions: [tableVersion({
    schemaVersion: appStateReleases.projectAliases.version, table: projectAliases, migration: createTable(projectAliases),
  })],
});

const knownDaemons = defineTable("known_daemons", {
  daemon_id: text().primaryKey(),
  peer_node_id: text().notNull(),
  hostname: text().notNull(),
}, table => ({ constraints: [unique([table.peer_node_id])] }));
const knownDaemonsHistory = defineTableHistory({
  current: knownDaemons,
  versions: [tableVersion({
    schemaVersion: appStateReleases.knownDaemons.version, table: knownDaemons, migration: createTable(knownDaemons),
  })],
});

function dockColumns() {
  return {
    /** The dock's tabs and focus exactly as the url writes them after the shell tabs. */
    tabs: text().notNull(),
    open: booleanInteger().notNull(),
    edge: enumText("right", "bottom").notNull(),
    mode: enumText("dock", "theatre", "full").notNull(),
    width: integer().notNull().nonNegative(),
    height: integer().notNull().nonNegative(),
    ...revisionColumns(),
  };
}

/** Each view's dock, so leaving a view and coming back puts its dock back into the url. */
const viewDocks = defineTable("view_docks", {
  /** The dock's owner: `thread:<id>` for a thread, else the shell tab the view is. */
  view: text().primaryKey(),
  ...dockColumns(),
});
const viewDocksHistory = defineTableHistory({
  current: viewDocks,
  versions: [tableVersion({ migration: createTable(viewDocks), schemaVersion: appStateReleases.viewDocks.version, table: viewDocks })],
});
const threadDocks = defineTable("thread_docks", { thread_id: text().primaryKey(), ...dockColumns() });
const threadDocksHistory = retireTableHistory(defineTableHistory({
  current: threadDocks,
  versions: [
    tableVersion({ migration: createTable(threadDocks), schemaVersion: appStateReleases.threadDocks.version, table: threadDocks }),
    tableVersion({
      migration: sqlData([`INSERT INTO view_docks (view, tabs, open, edge, mode, width, height, deleted, revision)
        SELECT 'thread:' || thread_id, tabs, open, edge, mode, width, height, deleted, revision FROM thread_docks`]),
      schemaVersion: appStateReleases.viewDocks.version,
      table: threadDocks,
    }),
  ],
}), appStateReleases.retiredThreadDocks.version);

const histories = [
  ...workbenchNetworkHistory(appStateReleases.privateNetworking.version, appStateReleases.networkModes.version, appStateReleases.networkGroups.version),
  workbenchHarnessesHistory,
  modelPreferencesHistory,
  modelGroupDisclosuresHistory,
  hiddenLimitAllowancesHistory,
  foldedProjectFoldersHistory,
  appStateMetadataHistory,
  daemonRegistrationsHistory,
  projectAliasesHistory,
  knownDaemonsHistory,
  lastLaunchTargetHistory,
  lastProjectSelectionsHistory,
  lastProjectSelectionProjectsHistory,
  globalPreferencesHistory,
  globalMarkTagsHistory,
  globalThreadHiddenDetailsHistory,
  projectPreferencesHistory,
  logicalProjectPreferencesHistory,
  logicalProjectMarkTagsHistory,
  projectSidebarPreferencesHistory,
  projectSidebarFoldersHistory,
  projectExpandedDirectoriesHistory,
  fileDraftsHistory,
  fileDraftHistoriesHistory,
  fileDraftHistoryFramesHistory,
  composerDraftsHistory,
  composerDraftAttachmentsHistory,
  composerDraftReferencesHistory,
  composerDraftAttachmentChunksHistory,
  // Reads the rebuilt attachments and new chunks above in the same release, then retires.
  composerDraftImageContentHistory,
  questionnaireDraftsHistory,
  questionnaireDraftAnswersHistory,
  questionnaireDraftSelectionsHistory,
  questionnaireDraftAttachmentsHistory,
  questionnaireDraftAttachmentChunksHistory,
  questionnaireDraftImageContentHistory,
  questionnaireDraftSourcesHistory,
  questionnaireDraftQuestionsHistory,
  questionnaireDraftQuestionOptionsHistory,
  viewDocksHistory,
  // Copies its rows into the view docks above in the same release, then retires.
  threadDocksHistory,
] as const;

export const appStateClientTables = Object.freeze({
  modelPreferences: modelPreferencesHistory.current,
  modelGroupDisclosures: modelGroupDisclosuresHistory.current,
  hiddenLimitAllowances: hiddenLimitAllowancesHistory.current,
  foldedProjectFolders: foldedProjectFoldersHistory.current,
  composerDraftAttachments: composerDraftAttachmentsHistory.current,
  composerDraftReferences: composerDraftReferencesHistory.current,
  composerDrafts: composerDraftsHistory.current,
  fileDraftHistories: fileDraftHistoriesHistory.current,
  fileDraftHistoryFrames: fileDraftHistoryFramesHistory.current,
  fileDrafts: fileDraftsHistory.current,
  globalMarkTags: globalMarkTagsHistory.current,
  globalPreferences: globalPreferencesHistory.current,
  globalThreadHiddenDetails: globalThreadHiddenDetailsHistory.current,
  lastLaunchTarget: lastLaunchTargetHistory.current,
  lastProjectSelectionProjects: lastProjectSelectionProjectsHistory.current,
  lastProjectSelections: lastProjectSelectionsHistory.current,
  projectExpandedDirectories: projectExpandedDirectoriesHistory.current,
  projectPreferences: projectPreferencesHistory.current,
  logicalProjectMarkTags: logicalProjectMarkTagsHistory.current,
  logicalProjectPreferences: logicalProjectPreferencesHistory.current,
  projectSidebarFolders: projectSidebarFoldersHistory.current,
  projectSidebarPreferences: projectSidebarPreferencesHistory.current,
  questionnaireDraftAnswers: questionnaireDraftAnswersHistory.current,
  questionnaireDraftAttachments: questionnaireDraftAttachmentsHistory.current,
  questionnaireDraftQuestionOptions: questionnaireDraftQuestionOptionsHistory.current,
  questionnaireDraftQuestions: questionnaireDraftQuestionsHistory.current,
  questionnaireDraftSelections: questionnaireDraftSelectionsHistory.current,
  questionnaireDraftSources: questionnaireDraftSourcesHistory.current,
  questionnaireDrafts: questionnaireDraftsHistory.current,
  viewDocks: viewDocksHistory.current,
});

export const appStateTables = Object.freeze({
  ...workbenchNetworkTables,
  composerDraftAttachmentChunks: composerDraftAttachmentChunksHistory.current,
  questionnaireDraftAttachmentChunks: questionnaireDraftAttachmentChunksHistory.current,
  projectAliases: projectAliasesHistory.current,
  knownDaemons: knownDaemonsHistory.current,
  workbenchHarnesses: workbenchHarnessesHistory.current,
  appStateMetadata: appStateMetadataHistory.current,
  daemonRegistrations: daemonRegistrationsHistory.current,
  ...appStateClientTables,
});

export const appStateTableInventory = Object.freeze(Object.fromEntries(
  Object.values(appStateTables).map((table) => [table.name, table]),
));

export const appStateSchema = defineWorkbenchDatabaseSchema({
  subsystems: [defineSubsystemHistory(histories)],
});

export type AppStateRows = {
  [Name in keyof typeof appStateTables]: SelectRow<(typeof appStateTables)[Name]>;
};
