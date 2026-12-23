/*
 * Exports:
 * - defineThreadGitObservationSchema: preserve absent, null and ordered Git observations.
 */
import {
  booleanInteger, check, ColumnDefinition, defineTable, enumText, evolveTable, foreignKey, integer, literal,
  primaryKey, sql, text, unique, type TableDefinition,
} from "workbench-shared/database/schema/schema-definition";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, retireTableHistory, tableVersion,
} from "workbench-shared/database/schema/schema-history";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";

export function defineThreadGitObservationSchema(schemaVersion: number) {
  function install<Table extends TableDefinition>(table: Table, tableSchemaVersion = schemaVersion) {
    return defineTableHistory({
      current: table,
      versions: [tableVersion({ schemaVersion: tableSchemaVersion, table, migration: createTable(table) })],
    });
  }

  const observations = install(defineTable("workbench_thread_git_observations", {
    id: text().primaryKey(),
    thread_id: text().notNull().references("workbench_thread_states", "thread_id", { onDelete: "CASCADE" }),
    observation_kind: enumText("arc", "plan").notNull(),
    has_value: booleanInteger().notNull(),
  }, (table) => ({
    constraints: [
      unique([table.thread_id, table.observation_kind]),
      unique([table.id, table.observation_kind, table.has_value]),
    ],
  })));

  function defineEntries(phase: ColumnDefinition<string>) {
    return defineTable("workbench_thread_git_entries", {
      id: text().primaryKey(),
      observation_id: text().notNull(),
      observation_kind: enumText("arc", "plan").notNull(),
      has_value: booleanInteger().notNull(),
      entry_kind: enumText("summary", "member").notNull(),
      entry_index: integer().notNull().nonNegative(),
      checkpoint_commit: text().notNull(),
      intent_name: text().notNull(),
      intent_description: text().notNull(),
      updated_at: text().notNull(),
      phase,
      harness: text(),
      thread_id: text(),
      repo_root: text(),
      root_id: text(),
    }, (table) => ({
      constraints: [
        foreignKey([table.observation_id, table.observation_kind, table.has_value], {
          table: "workbench_thread_git_observations", columns: ["id", "observation_kind", "has_value"], onDelete: "CASCADE",
        }),
        unique([table.observation_id, table.entry_kind, table.entry_index]),
        unique([table.id, table.observation_kind]),
        unique([table.id, table.entry_kind]),
        check(sql`${table.has_value} = ${literal(1)}`),
        check(sql`(${table.observation_kind} = ${literal("arc")} AND ${table.phase} IS NOT NULL) OR (${table.observation_kind} = ${literal("plan")} AND ${table.phase} IS NULL)`),
        check(sql`(${table.entry_kind} = ${literal("summary")} AND ${table.entry_index} = ${literal(0)} AND ${table.harness} IS NULL AND ${table.thread_id} IS NULL AND ${table.repo_root} IS NULL AND ${table.root_id} IS NULL) OR (${table.entry_kind} = ${literal("member")} AND ${table.harness} IS NOT NULL AND ${table.thread_id} IS NOT NULL AND ${table.repo_root} IS NOT NULL AND ${table.root_id} IS NOT NULL)`),
      ],
    }));
  }

  const entriesV1 = defineEntries(enumText("active", "resolved"));
  const entriesV2 = defineEntries(enumText("active", "stashed", "resolved"));
  // Arc members are Workbench threads; a member's provider never keyed it.
  const entriesTable = evolveTable(entriesV2, {
    drop: ["harness"],
    extras: (table) => ({
      constraints: [
        foreignKey([table.observation_id, table.observation_kind, table.has_value], {
          table: "workbench_thread_git_observations", columns: ["id", "observation_kind", "has_value"], onDelete: "CASCADE",
        }),
        unique([table.observation_id, table.entry_kind, table.entry_index]),
        unique([table.id, table.observation_kind]),
        unique([table.id, table.entry_kind]),
        check(sql`${table.has_value} = ${literal(1)}`),
        check(sql`(${table.observation_kind} = ${literal("arc")} AND ${table.phase} IS NOT NULL) OR (${table.observation_kind} = ${literal("plan")} AND ${table.phase} IS NULL)`),
        check(sql`(${table.entry_kind} = ${literal("summary")} AND ${table.entry_index} = ${literal(0)} AND ${table.thread_id} IS NULL AND ${table.repo_root} IS NULL AND ${table.root_id} IS NULL) OR (${table.entry_kind} = ${literal("member")} AND ${table.thread_id} IS NOT NULL AND ${table.repo_root} IS NOT NULL AND ${table.root_id} IS NOT NULL)`),
      ],
    }),
  });
  const entries = defineTableHistory({
    current: entriesTable,
    versions: [
      tableVersion({ schemaVersion, table: entriesV1, migration: createTable(entriesV1) }),
      tableVersion({
        schemaVersion: databaseReleases.stashedGitArcObservations.version,
        table: entriesV2,
        migration: rebuildTable({ from: entriesV1, to: entriesV2 }),
      }),
      tableVersion({
        schemaVersion: databaseReleases.threadIdentityKeys.version,
        table: entriesTable,
        migration: rebuildTable({ from: entriesV2, to: entriesTable }),
      }),
    ],
  });

  const paths = install(defineTable("workbench_thread_git_paths", {
    entry_id: text().notNull().references("workbench_thread_git_entries", "id", { onDelete: "CASCADE" }),
    path_index: integer().notNull().nonNegative(),
    path: text().notNull(),
  }, (table) => ({ constraints: [primaryKey([table.entry_id, table.path_index])] })));

  const proposalsV1 = defineTable("workbench_thread_git_proposals", {
    entry_id: text().notNull(),
    observation_kind: enumText("arc").notNull(),
    proposal_index: integer().notNull().nonNegative(),
    proposal_id: text().notNull(),
    root_id: text(),
    status: enumText("committed", "proposed").notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.entry_id, table.proposal_index]),
      foreignKey([table.entry_id, table.observation_kind], {
        table: "workbench_thread_git_entries", columns: ["id", "observation_kind"], onDelete: "CASCADE",
      }),
    ],
  }));
  const proposalsV2 = evolveTable(proposalsV1, {
    add: {
      summary_title: text(),
      summary_description: text(),
      summary_mode: enumText("amend", "commit"),
      summary_committed_sha: text(),
      summary_changes_known: booleanInteger(),
    },
  });
  // Cached totals start null and refill when the arc is next observed from Git.
  const proposalsTable = evolveTable(proposalsV2, {
    drop: ["summary_changes_known"],
    add: {
      summary_files: integer().nonNegative(),
      summary_premise_additions: integer().nonNegative(),
      summary_premise_deletions: integer().nonNegative(),
      summary_test_additions: integer().nonNegative(),
      summary_test_deletions: integer().nonNegative(),
    },
  });
  const proposals = defineTableHistory({
    current: proposalsTable,
    versions: [
      tableVersion({ schemaVersion, table: proposalsV1, migration: createTable(proposalsV1) }),
      tableVersion({
        schemaVersion: databaseReleases.boundedPayloadRetention.version,
        table: proposalsV2,
        migration: addColumns({
          from: proposalsV1,
          to: proposalsV2,
          columns: [
            "summary_title", "summary_description", "summary_mode",
            "summary_committed_sha", "summary_changes_known",
          ],
        }),
      }),
      tableVersion({
        schemaVersion: databaseReleases.proposalChangeTotals.version,
        table: proposalsTable,
        migration: rebuildTable({ from: proposalsV2, to: proposalsTable }),
      }),
    ],
  });

  const proposalChanges = retireTableHistory(install(defineTable("workbench_thread_git_proposal_changes", {
    entry_id: text().notNull(),
    proposal_index: integer().notNull().nonNegative(),
    change_index: integer().notNull().nonNegative(),
    path: text().notNull(),
    kind: enumText("add", "delete", "update").notNull(),
    additions: integer().notNull().nonNegative(),
    deletions: integer().notNull().nonNegative(),
  }, (table) => ({
    constraints: [
      primaryKey([table.entry_id, table.proposal_index, table.change_index]),
      foreignKey([table.entry_id, table.proposal_index], {
        table: "workbench_thread_git_proposals",
        columns: ["entry_id", "proposal_index"],
        onDelete: "CASCADE",
      }),
    ],
  })), databaseReleases.boundedPayloadRetention.version), databaseReleases.proposalChangeTotals.version);

  const memberRoots = install(defineTable("workbench_thread_git_member_roots", {
    entry_id: text().notNull(),
    entry_kind: enumText("member").notNull(),
    root_index: integer().notNull().nonNegative(),
    root_id: text().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.entry_id, table.root_index]),
      foreignKey([table.entry_id, table.entry_kind], {
        table: "workbench_thread_git_entries", columns: ["id", "entry_kind"], onDelete: "CASCADE",
      }),
    ],
  })));

  const stackLayers = install(defineTable("workbench_thread_git_stack_layers", {
    entry_id: text().notNull(),
    observation_kind: enumText("arc").notNull(),
    layer_index: integer().notNull().nonNegative(),
    layer_id: text().notNull(),
    title: text().notNull(),
    sealed_at: text().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.entry_id, table.layer_index]),
      foreignKey([table.entry_id, table.observation_kind], {
        table: "workbench_thread_git_entries", columns: ["id", "observation_kind"], onDelete: "CASCADE",
      }),
    ],
  })), databaseReleases.cachedStackLayers.version);

  const stackLayerProposals = install(defineTable("workbench_thread_git_stack_layer_proposals", {
    entry_id: text().notNull(),
    layer_index: integer().notNull().nonNegative(),
    member_index: integer().notNull().nonNegative(),
    proposal_id: text().notNull(),
  }, (table) => ({
    constraints: [
      primaryKey([table.entry_id, table.layer_index, table.member_index]),
      foreignKey([table.entry_id, table.layer_index], {
        table: "workbench_thread_git_stack_layers", columns: ["entry_id", "layer_index"], onDelete: "CASCADE",
      }),
    ],
  })), databaseReleases.cachedStackLayers.version);

  return {
    tables: {
      observations: observations.current, entries: entries.current, paths: paths.current,
      proposals: proposals.current, memberRoots: memberRoots.current,
      stackLayers: stackLayers.current, stackLayerProposals: stackLayerProposals.current,
    },
    history: defineSubsystemHistory([observations, entries, paths, proposals, proposalChanges, memberRoots, stackLayers, stackLayerProposals]),
  };
}
