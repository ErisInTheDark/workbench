/*
 * Exports:
 * - defineThreadDomainSchema: declare canonical thread facts and their installation history.
 */
import {
  booleanInteger, check, defineTable, enumText, evolveTable, foreignKey, index, integer, literal,
  primaryKey, sql, text, unique, type TableDefinition,
} from "workbench-shared/database/schema/schema-definition";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, tableVersion, retireTableHistory, sqlData,
  type TableHistory,
} from "workbench-shared/database/schema/schema-history";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { ownProjectReferences } from "workbench-shared/workbench/database/schema/project-schema";
import { retireAgentSource } from "workbench-shared/workbench/database/schema/agent-source-retirement";

export function defineThreadDomainSchema(schemaVersion: number) {
  function install<Table extends TableDefinition>(table: Table) {
    return defineTableHistory({
      current: table,
      versions: [tableVersion({ schemaVersion, table, migration: createTable(table) })],
    });
  }

  function installProfile<Table extends TableDefinition>(table: Table) {
    const current = evolveTable(table, { add: { context_window_tokens: integer().nonNegative() } });
    return defineTableHistory({
      current,
      versions: [
        tableVersion({ schemaVersion, table, migration: createTable(table) }),
        tableVersion({
          schemaVersion: databaseReleases.profileContextWindows.version, table: current,
          migration: addColumns({ from: table, to: current, columns: ["context_window_tokens"] }),
        }),
      ],
    });
  }

  // Null approval mode means approvals on; it sits beside the profile selection, never inside settings.
  function addApprovalMode<Table extends TableDefinition>(history: TableHistory<Table>) {
    const previous = history.versions.at(-1)!.table;
    const current = evolveTable(previous, { add: { approval_mode: enumText("approvals", "skip", "auto") } });
    return defineTableHistory<TableDefinition>({
      current,
      versions: [
        ...history.versions,
        tableVersion({
          schemaVersion: databaseReleases.daemonProjects.version, table: current,
          migration: addColumns({ from: previous, to: current, columns: ["approval_mode"] }),
        }),
      ],
    });
  }

  // A thread's provider is its running binding, read when needed; the stored copy keyed thread facts by provider.
  function dropProviderCopy<Table extends TableDefinition>(history: TableHistory<Table>) {
    const previous = history.versions.at(-1)!.table;
    const current = evolveTable(previous, { drop: ["harness_id"] });
    return defineTableHistory<TableDefinition>({
      current,
      versions: [...history.versions, tableVersion({
        schemaVersion: databaseReleases.threadIdentityKeys.version, table: current,
        migration: rebuildTable({ from: previous, to: current }),
      })],
    });
  }

  // A subagent's name lives with every other thread's agent name now.
  function dropNameCopy<Table extends TableDefinition>(history: TableHistory<Table>) {
    const previous = history.versions.at(-1)!.table;
    const current = evolveTable(previous, { drop: ["name"] });
    return defineTableHistory<TableDefinition>({
      current,
      versions: [...history.versions, tableVersion({
        schemaVersion: databaseReleases.subagentNameOwner.version, table: current,
        migration: rebuildTable({ from: previous, to: current }),
      })],
    });
  }

  function releaseSettledNames(history: typeof relationships) {
    const previous = history.versions.at(-1)!.table;
    const current = evolveTable(previous, {
      extras: table => ({
        constraints: [
          unique([table.id, table.relationship_kind]),
          unique([table.parent_thread_id, table.direct_subagent_index]),
        ],
        indexes: [
          index("workbench_subagent_relationships_project_idx", [table.project_id, table.created_at, table.id]),
          index("workbench_subagent_relationships_name_idx", [table.parent_thread_id, table.name_key]),
          index("workbench_subagent_reservations_name_idx", [table.parent_thread_id, table.name_key], {
            unique: true, where: sql`${table.relationship_kind} = ${literal("reserved")}`,
          }),
        ],
      }),
    });
    return defineTableHistory({
      current,
      versions: [...history.versions, tableVersion({
        schemaVersion: databaseReleases.reusableSubagentNames.version, table: current,
        migration: rebuildTable({ from: previous, to: current }),
      })],
    });
  }

  const states = install(defineTable("workbench_thread_states", {
    thread_id: text().primaryKey().references("workbench_threads", "id", { onDelete: "CASCADE" }),
    thread_kind: enumText("topLevel", "subagent").notNull(),
    harness_id: text().notNull().references("workbench_harnesses", "id"),
    title: text().notNull(),
    activity_at: integer().notNull().nonNegative(),
    provider_observed: booleanInteger().notNull(),
  }, (table) => ({
    constraints: [unique([table.thread_id, table.thread_kind])],
    indexes: [index("workbench_thread_states_activity_idx", [table.activity_at, table.thread_id])],
  })));

  const topLevelV1 = defineTable("workbench_top_level_thread_states", {
    thread_id: text().primaryKey(),
    thread_kind: enumText("topLevel").notNull(),
    archived: booleanInteger().notNull(),
    pinned: booleanInteger().notNull(),
    snoozed: booleanInteger().notNull(),
    order_at: integer().nonNegative(),
  }, (table) => ({
    constraints: [
      foreignKey([table.thread_id, table.thread_kind], {
        table: "workbench_thread_states", columns: ["thread_id", "thread_kind"], onDelete: "CASCADE",
      }),
      check(sql`${table.archived} = ${literal(0)} OR (${table.pinned} = ${literal(0)} AND ${table.snoozed} = ${literal(0)})`),
    ],
    indexes: [index("workbench_top_level_thread_states_visibility_idx", [
      table.archived, table.pinned, table.snoozed, table.thread_id,
    ])],
  }));
  // Snooze moved to app presentation state; existing daemon snoozes are dropped and those threads wake once.
  const topLevelV2 = evolveTable(topLevelV1, {
    drop: ["snoozed"],
    extras: table => ({
      constraints: [
        foreignKey([table.thread_id, table.thread_kind], {
          table: "workbench_thread_states", columns: ["thread_id", "thread_kind"], onDelete: "CASCADE",
        }),
        check(sql`${table.archived} = ${literal(0)} OR ${table.pinned} = ${literal(0)}`),
      ],
      indexes: [index("workbench_top_level_thread_states_visibility_idx", [table.archived, table.pinned, table.thread_id])],
    }),
  });
  // Pins moved to app presentation state too; existing daemon pins are dropped.
  const topLevelV3 = evolveTable(topLevelV2, {
    drop: ["pinned"],
    extras: table => ({
      constraints: [
        foreignKey([table.thread_id, table.thread_kind], {
          table: "workbench_thread_states", columns: ["thread_id", "thread_kind"], onDelete: "CASCADE",
        }),
      ],
      indexes: [index("workbench_top_level_thread_states_visibility_idx", [table.archived, table.thread_id])],
    }),
  });
  const topLevel = defineTableHistory({
    current: topLevelV3,
    versions: [
      tableVersion({ schemaVersion, table: topLevelV1, migration: createTable(topLevelV1) }),
      tableVersion({
        schemaVersion: databaseReleases.appOwnedSnooze.version, table: topLevelV2,
        migration: rebuildTable({ from: topLevelV1, to: topLevelV2 }),
      }),
      tableVersion({
        schemaVersion: databaseReleases.appOwnedPins.version, table: topLevelV3,
        migration: rebuildTable({ from: topLevelV2, to: topLevelV3 }),
      }),
    ],
  });

  const subagents = install(defineTable("workbench_subagent_thread_states", {
    thread_id: text().primaryKey(),
    thread_kind: enumText("subagent").notNull(),
    parent_thread_id: text().notNull().references("workbench_threads", "id"),
    cwd: text().notNull(),
    name: text().notNull(),
    profile_id: text().notNull(),
    profile_name: text().notNull(),
    direct_subagent_index: integer().notNull().nonNegative(),
    created_at: integer().notNull().nonNegative(),
    updated_at: integer().notNull().nonNegative(),
    pinned: booleanInteger().notNull(),
  }, (table) => ({
    constraints: [
      foreignKey([table.thread_id, table.thread_kind], {
        table: "workbench_thread_states", columns: ["thread_id", "thread_kind"], onDelete: "CASCADE",
      }),
      check(sql`${table.thread_id} <> ${table.parent_thread_id}`),
    ],
    indexes: [index("workbench_subagent_thread_states_parent_idx", [
      table.parent_thread_id, table.direct_subagent_index, table.thread_id,
    ])],
  })));

  const retention = install(defineTable("workbench_thread_retention", {
    thread_id: text().primaryKey().references("workbench_thread_states", "thread_id", { onDelete: "CASCADE" }),
    settled_at: integer().nonNegative(),
    git_history_cleaned_at: integer().nonNegative(),
    mcp_generation: text(),
  }, (table) => ({
    indexes: [index("workbench_thread_retention_settled_idx", [table.settled_at, table.thread_id], {
      where: sql`${table.settled_at} IS NOT NULL`,
    })],
  })));

  const snoozeDependenciesV1 = defineTable("workbench_thread_snooze_dependencies", {
    source_thread_id: text().primaryKey().references("workbench_top_level_thread_states", "thread_id", { onDelete: "CASCADE" }),
    target_thread_id: text().notNull().references("workbench_top_level_thread_states", "thread_id"),
  }, (table) => ({
    constraints: [check(sql`${table.source_thread_id} <> ${table.target_thread_id}`)],
    indexes: [index("workbench_thread_snooze_dependencies_target_idx", [table.target_thread_id])],
  }));
  const snoozeDependenciesV2 = defineTable("workbench_thread_snooze_dependencies", {
    source_thread_id: text().notNull().references("workbench_top_level_thread_states", "thread_id", { onDelete: "CASCADE" }),
    target_thread_id: text().notNull().references("workbench_top_level_thread_states", "thread_id"),
  }, (table) => ({
    constraints: [
      primaryKey([table.source_thread_id, table.target_thread_id]),
      check(sql`${table.source_thread_id} <> ${table.target_thread_id}`),
    ],
    indexes: [index("workbench_thread_snooze_dependencies_target_idx", [table.target_thread_id])],
  }));
  const snoozeDependencies = defineTableHistory({
    current: snoozeDependenciesV2,
    versions: [
      tableVersion({ schemaVersion, table: snoozeDependenciesV1, migration: createTable(snoozeDependenciesV1) }),
      tableVersion({
        schemaVersion: databaseReleases.dependentSnoozeTargets.version,
        table: snoozeDependenciesV2,
        migration: rebuildTable({ from: snoozeDependenciesV1, to: snoozeDependenciesV2 }),
      }),
    ],
  });

  const profiles = installProfile(defineTable("workbench_thread_profiles", {
    thread_id: text().primaryKey().references("workbench_thread_states", "thread_id", { onDelete: "CASCADE" }),
    selection_kind: enumText("custom", "profile").notNull(),
    profile_id: text(),
    harness_id: text().notNull().references("workbench_harnesses", "id"),
    model: text().notNull(),
    reasoning_effort: text(),
    service_tier: enumText("fast"),
    agent_path: text(),
    agent_source: enumText("library", "project"),
  }, (table) => ({
    constraints: [check(sql`(${table.selection_kind} = ${literal("custom")} AND ${table.profile_id} IS NULL) OR (${table.selection_kind} = ${literal("profile")} AND ${table.profile_id} IS NOT NULL)`)],
  })));

  const projectProfiles = installProfile(defineTable("workbench_project_thread_profiles", {
    project_id: text().primaryKey(),
    selection_kind: enumText("custom", "profile").notNull(),
    profile_id: text(),
    harness_id: text().notNull().references("workbench_harnesses", "id"),
    model: text().notNull(),
    reasoning_effort: text(),
    service_tier: enumText("fast"),
    agent_path: text(),
    agent_source: enumText("library", "project"),
  }, (table) => ({
    constraints: [check(sql`(${table.selection_kind} = ${literal("custom")} AND ${table.profile_id} IS NULL) OR (${table.selection_kind} = ${literal("profile")} AND ${table.profile_id} IS NOT NULL)`)],
  })));

  const turnProfileTable = defineTable("workbench_turn_profiles", {
    turn_id: text().primaryKey().references("thread_turns", "id", { onDelete: "CASCADE" }),
    source: enumText("captured", "inherited").notNull(),
    selection_kind: enumText("custom", "profile").notNull(),
    profile_id: text(),
    harness_id: text().notNull().references("workbench_harnesses", "id"),
    model: text().notNull(),
    reasoning_effort: text(),
    service_tier: enumText("fast"),
    agent_path: text(),
    agent_source: enumText("library", "project"),
    context_window_tokens: integer().nonNegative(),
    approval_mode: enumText("approvals", "skip", "auto"),
  }, table => ({
    constraints: [check(sql`(${table.selection_kind} = ${literal("custom")} AND ${table.profile_id} IS NULL)
      OR (${table.selection_kind} = ${literal("profile")} AND ${table.profile_id} IS NOT NULL)`)],
  }));
  const profileColumns = [
    "selection_kind", "profile_id", "harness_id", "model", "reasoning_effort", "service_tier",
    "agent_path", "agent_source", "context_window_tokens", "approval_mode",
  ];
  const turnProfiles = defineTableHistory({
    current: turnProfileTable,
    versions: [tableVersion({
      schemaVersion: databaseReleases.turnProfiles.version, table: turnProfileTable,
      migration: createTable(turnProfileTable),
    })],
  });

  const drafts = installProfile(defineTable("workbench_thread_drafts", {
    id: text().primaryKey(),
    draft_id: text().notNull(),
    project_id: text().notNull(),
    harness_id: text().notNull().references("workbench_harnesses", "id"),
    prompt: text().notNull(),
    profile_id: text(),
    agent_path: text(),
    agent_source: enumText("library", "project"),
    model: text().notNull(),
    reasoning_effort: text(),
    service_tier: enumText("fast"),
    pinned: booleanInteger().notNull(),
    snoozed: booleanInteger().notNull(),
    client_updated_at: integer().notNull().nonNegative(),
    created_at: integer().notNull().nonNegative(),
    updated_at: integer().notNull().nonNegative(),
  }, (table) => ({
    constraints: [unique([table.draft_id])],
    indexes: [index("workbench_thread_drafts_project_idx", [table.project_id, table.updated_at, table.id])],
  })));

  const attachments = install(defineTable("workbench_thread_draft_attachments", {
    draft_id: text().notNull().references("workbench_thread_drafts", "id", { onDelete: "CASCADE" }),
    attachment_index: integer().notNull().nonNegative(),
    attachment_id: text().notNull(),
    url: text().notNull(),
  }, (table) => ({ constraints: [primaryKey([table.draft_id, table.attachment_index])] })));

  const parents = install(defineTable("workbench_subagent_parents", {
    parent_thread_id: text().primaryKey().references("workbench_threads", "id"),
    next_direct_subagent_index: integer().notNull().nonNegative(),
  }));

  const relationships = install(defineTable("workbench_subagent_relationships", {
    id: text().primaryKey(),
    parent_thread_id: text().notNull().references("workbench_subagent_parents", "parent_thread_id"),
    relationship_kind: enumText("reserved", "active").notNull(),
    project_id: text().notNull(),
    name_key: text().notNull(),
    direct_subagent_index: integer().notNull().nonNegative(),
    created_at: integer().notNull().nonNegative(),
    updated_at: integer().notNull().nonNegative(),
  }, (table) => ({
    constraints: [
      unique([table.id, table.relationship_kind]),
      unique([table.parent_thread_id, table.name_key]),
      unique([table.parent_thread_id, table.direct_subagent_index]),
    ],
    indexes: [index("workbench_subagent_relationships_project_idx", [table.project_id, table.created_at, table.id])],
  })));

  const relationshipMetadata = install(defineTable("workbench_subagent_relationship_metadata", {
    relationship_id: text().primaryKey().references("workbench_subagent_relationships", "id", { onDelete: "CASCADE" }),
    harness_id: text().notNull().references("workbench_harnesses", "id"),
    cwd: text().notNull(),
    name: text().notNull(),
    title: text().notNull(),
    profile_id: text().notNull(),
    profile_name: text().notNull(),
  }));

  const activeRelationships = install(defineTable("workbench_active_subagent_relationships", {
    relationship_id: text().primaryKey(),
    relationship_kind: enumText("active").notNull(),
    thread_id: text().notNull().references("workbench_threads", "id"),
  }, (table) => ({
    constraints: [
      unique([table.thread_id]),
      foreignKey([table.relationship_id, table.relationship_kind], {
        table: "workbench_subagent_relationships", columns: ["id", "relationship_kind"], onDelete: "CASCADE",
      }),
    ],
  })));

  // A reservation has no thread yet, so its name waits here until activation moves it to the thread's agent name.
  const reservedTable = defineTable("workbench_reserved_subagent_relationships", {
    relationship_id: text().primaryKey(),
    relationship_kind: enumText("reserved").notNull(),
    name: text().notNull(),
  }, (table) => ({
    constraints: [foreignKey([table.relationship_id, table.relationship_kind], {
      table: "workbench_subagent_relationships", columns: ["id", "relationship_kind"], onDelete: "CASCADE",
    })],
  }));
  const reservedRelationships = defineTableHistory({
    current: reservedTable,
    versions: [
      tableVersion({ schemaVersion: databaseReleases.threadAgentNames.version, table: reservedTable, migration: createTable(reservedTable) }),
      tableVersion({
        schemaVersion: databaseReleases.threadAgentNameCopies.version, table: reservedTable,
        migration: sqlData([`INSERT OR IGNORE INTO workbench_reserved_subagent_relationships (relationship_id, relationship_kind, name)
          SELECT relationship.id, 'reserved', metadata.name FROM workbench_subagent_relationships relationship
          JOIN workbench_subagent_relationship_metadata metadata ON metadata.relationship_id = relationship.id
          WHERE relationship.relationship_kind = 'reserved'`]),
      }),
    ],
  });

  const importReceipt = install(defineTable("workbench_thread_state_import", {
    id: integer().primaryKey(),
    completed_at: integer().notNull().nonNegative(),
  }, (table) => ({ constraints: [check(sql`${table.id} = ${literal(1)}`)] })));

  const histories = {
    states, topLevel, subagents, retention, snoozeDependencies, turnProfiles, profiles, projectProfiles,
    drafts, attachments, parents, relationships, relationshipMetadata, activeRelationships, reservedRelationships, importReceipt,
  };
  // Drafts live in app presentation state now; legacy daemon drafts can never belong to a daemon project.
  const profileHistories = new Set<unknown>([profiles, projectProfiles]);
  type FinalHistory = Parameters<typeof defineSubsystemHistory>[0][number];
  const agentHistories = new Set<unknown>([profiles, projectProfiles, turnProfiles, drafts]);
  const finalHistories = new Map(Object.entries(histories).map(([name, history]): [string, FinalHistory] => {
    const [, final] = finalHistory(name, history);
    const retired = agentHistories.has(history) ? retireAgentSource(final as TableHistory) : final;
    return [name, history === turnProfiles ? repairClaudeEfforts(retired as TableHistory) : retired];
  }));
  function repairClaudeEfforts(history: TableHistory) {
    const current = history.versions.at(-1)!.table;
    return defineTableHistory({
      current,
      versions: [...history.versions, tableVersion({
        // Claude turns before this release never received their selected effort; Claude's hooks reported medium.
        schemaVersion: databaseReleases.claudeDefaultEffortRepair.version, table: current,
        migration: sqlData([`UPDATE workbench_turn_profiles SET reasoning_effort = 'medium'
          WHERE harness_id = 'claude' AND reasoning_effort <> 'medium'`]),
      })],
    });
  }
  function finalHistory(name: string, history: (typeof histories)[keyof typeof histories]): [string, FinalHistory] {
    if (history === importReceipt) return [name, retireTableHistory(history, databaseReleases.retireLegacyImportReceipts.version)];
    if (history === snoozeDependencies) return [name, retireTableHistory(history, databaseReleases.appOwnedSnooze.version)];
    if (history === relationships) return [name, releaseSettledNames(ownProjectReferences(relationships))];
    if (history === states) return [name, dropProviderCopy<TableDefinition>(history)];
    if (history === relationshipMetadata) return [name, dropNameCopy(dropProviderCopy<TableDefinition>(history))];
    if (history === subagents) return [name, dropNameCopy<TableDefinition>(history)];
    const owned = "project_id" in history.current.columns ? ownProjectReferences<TableDefinition>(history) : history;
    const configured = profileHistories.has(history) ? addApprovalMode(owned) : owned;
    if (history === profiles) {
      const current = configured.versions.at(-1)!.table;
      return [name, defineTableHistory({
        current,
        versions: [...configured.versions, tableVersion({
          schemaVersion: databaseReleases.turnProfiles.version, table: current,
          migration: sqlData([`INSERT INTO workbench_turn_profiles (turn_id, source, ${profileColumns.join(", ")})
            SELECT t.id, 'inherited', ${profileColumns.map(column => `p.${column}`).join(", ")}
            FROM thread_turns t JOIN workbench_thread_profiles p ON p.thread_id = t.thread_id`]),
        })],
      })];
    }
    return [name, configured];
  }
  return {
    tables: {
      states: finalHistories.get("states")!.current, topLevel: topLevel.current, subagents: finalHistories.get("subagents")!.current,
      retention: retention.current,
      profiles: finalHistories.get("profiles")!.current, projectProfiles: finalHistories.get("projectProfiles")!.current,
      turnProfiles: finalHistories.get("turnProfiles")!.current,
      drafts: finalHistories.get("drafts")!.current, attachments: attachments.current, parents: parents.current,
      relationships: finalHistories.get("relationships")!.current, relationshipMetadata: finalHistories.get("relationshipMetadata")!.current,
      activeRelationships: activeRelationships.current, reservedRelationships: reservedRelationships.current,
    },
    history: defineSubsystemHistory([...finalHistories.values()]),
  };
}
