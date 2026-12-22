/*
 * Exports:
 * - defineSidebarLayoutSchema: declare layout ownership and same-section relationships; the folders layouts once held
 *   are retired.
 */
import { ownProjectReferences } from "workbench-shared/workbench/database/schema/project-schema";
import {
  booleanInteger, check, defineTable, enumText, foreignKey, integer, primaryKey,
  sql, text, unique, type TableDefinition,
} from "workbench-shared/database/schema/schema-definition";
import {
  createTable, defineSubsystemHistory, defineTableHistory, deleteRows, rebuildTable, retireTableHistory, tableVersion,
} from "workbench-shared/database/schema/schema-history";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";

export function defineSidebarLayoutSchema(schemaVersion: number) {
  function install<Table extends TableDefinition>(table: Table) {
    return defineTableHistory({
      current: table,
      versions: [tableVersion({ schemaVersion, table, migration: createTable(table) })],
    });
  }

  const layouts = install(defineTable("workbench_sidebar_layouts", {
    id: text().primaryKey(),
    owner_kind: enumText("project", "pinned", "home").notNull(),
    revision: integer().notNull().nonNegative(),
  }, (table) => ({ constraints: [unique([table.id, table.owner_kind])] })));

  const projectLayouts = install(defineTable("workbench_sidebar_project_layouts", {
    layout_id: text().primaryKey(),
    owner_kind: enumText("project").notNull(),
    project_id: text().notNull(),
  }, (table) => ({
    constraints: [
      unique([table.project_id]),
      foreignKey([table.layout_id, table.owner_kind], {
        table: "workbench_sidebar_layouts", columns: ["id", "owner_kind"], onDelete: "CASCADE",
      }),
    ],
  })));

  const globalLayouts = install(defineTable("workbench_sidebar_global_layouts", {
    layout_id: text().primaryKey(),
    owner_kind: enumText("pinned", "home").notNull(),
  }, (table) => ({
    constraints: [
      unique([table.owner_kind]),
      foreignKey([table.layout_id, table.owner_kind], {
        table: "workbench_sidebar_layouts", columns: ["id", "owner_kind"], onDelete: "CASCADE",
      }),
    ],
  })));

  const folders = install(defineTable("workbench_sidebar_folders", {
    id: text().primaryKey(),
    folder_id: text().notNull(),
    layout_id: text().notNull(),
    owner_kind: enumText("project", "pinned").notNull(),
    section: enumText("pinned", "snoozed", "settled").notNull(),
    title: text().notNull(),
    folder_index: integer().notNull().nonNegative(),
  }, (table) => ({
    constraints: [
      unique([table.layout_id, table.folder_id]),
      unique([table.layout_id, table.folder_index]),
      foreignKey([table.layout_id, table.owner_kind], {
        table: "workbench_sidebar_layouts", columns: ["id", "owner_kind"], onDelete: "CASCADE",
      }),
    ],
  })));

  const itemColumns = (kinds: readonly [string, ...string[]]) => defineTable("workbench_sidebar_layout_items", {
    id: text().primaryKey(),
    layout_id: text().notNull().references("workbench_sidebar_layouts", "id", { onDelete: "CASCADE" }),
    section: enumText("pinned", "snoozed", "settled").notNull(),
    item_kind: enumText(...kinds).notNull(),
    positioned: booleanInteger().notNull(),
  }, (table) => ({
    constraints: [
      unique([table.id, table.item_kind]),
      unique([table.id, table.layout_id, table.section]),
      unique([table.id, table.item_kind, table.layout_id, table.section]),
    ],
  }));
  const itemsV1 = itemColumns(["thread", "draft", "folder"]);
  // Folders are the app's now: its home folders replaced the folders daemons kept in their layouts.
  const itemsV2 = itemColumns(["thread", "draft"]);
  const items = defineTableHistory({
    current: itemsV2,
    versions: [
      tableVersion({ schemaVersion, table: itemsV1, migration: createTable(itemsV1) }),
      tableVersion({
        schemaVersion: databaseReleases.retiredSidebarFolders.version, table: itemsV2,
        migration: [deleteRows(itemsV1.name, sql`item_kind = 'folder'`), rebuildTable({ from: itemsV1, to: itemsV2 })],
      }),
    ],
  });

  const threads = install(defineTable("workbench_sidebar_layout_threads", {
    item_id: text().primaryKey(),
    item_kind: enumText("thread").notNull(),
    thread_id: text().notNull().references("workbench_threads", "id"),
  }, (table) => ({
    constraints: [foreignKey([table.item_id, table.item_kind], {
      table: "workbench_sidebar_layout_items", columns: ["id", "item_kind"], onDelete: "CASCADE",
    })],
  })));

  const drafts = install(defineTable("workbench_sidebar_layout_drafts", {
    item_id: text().primaryKey(),
    item_kind: enumText("draft").notNull(),
    draft_id: text().notNull().references("workbench_thread_drafts", "id", { onDelete: "CASCADE" }),
  }, (table) => ({
    constraints: [foreignKey([table.item_id, table.item_kind], {
      table: "workbench_sidebar_layout_items", columns: ["id", "item_kind"], onDelete: "CASCADE",
    })],
  })));

  const layoutFolders = install(defineTable("workbench_sidebar_layout_folders", {
    item_id: text().primaryKey(),
    item_kind: enumText("folder").notNull(),
    folder_id: text().notNull().references("workbench_sidebar_folders", "id", { onDelete: "CASCADE" }),
  }, (table) => ({
    constraints: [foreignKey([table.item_id, table.item_kind], {
      table: "workbench_sidebar_layout_items", columns: ["id", "item_kind"], onDelete: "CASCADE",
    })],
  })));

  const relations = install(defineTable("workbench_sidebar_layout_relations", {
    item_id: text().notNull(),
    related_item_id: text().notNull(),
    layout_id: text().notNull(),
    section: enumText("pinned", "snoozed", "settled").notNull(),
    relation_kind: enumText("above", "below").notNull(),
    relation_index: integer().notNull().nonNegative(),
  }, (table) => ({
    constraints: [
      primaryKey([table.item_id, table.relation_kind, table.relation_index]),
      check(sql`${table.item_id} <> ${table.related_item_id}`),
      foreignKey([table.item_id, table.layout_id, table.section], {
        table: "workbench_sidebar_layout_items", columns: ["id", "layout_id", "section"], onDelete: "CASCADE",
      }),
      foreignKey([table.related_item_id, table.layout_id, table.section], {
        table: "workbench_sidebar_layout_items", columns: ["id", "layout_id", "section"], onDelete: "CASCADE",
      }),
    ],
  })));

  const members = install(defineTable("workbench_sidebar_folder_members", {
    folder_item_id: text().notNull(),
    folder_item_kind: enumText("folder").notNull(),
    member_item_id: text().notNull(),
    member_item_kind: enumText("thread", "draft").notNull(),
    layout_id: text().notNull(),
    section: enumText("pinned", "snoozed", "settled").notNull(),
    member_index: integer().notNull().nonNegative(),
  }, (table) => ({
    constraints: [
      primaryKey([table.folder_item_id, table.member_index]),
      unique([table.layout_id, table.member_item_id]),
      foreignKey([table.folder_item_id, table.folder_item_kind, table.layout_id, table.section], {
        table: "workbench_sidebar_layout_items", columns: ["id", "item_kind", "layout_id", "section"], onDelete: "CASCADE",
      }),
      foreignKey([table.member_item_id, table.member_item_kind, table.layout_id, table.section], {
        table: "workbench_sidebar_layout_items", columns: ["id", "item_kind", "layout_id", "section"], onDelete: "CASCADE",
      }),
    ],
  })));

  const pinnedImports = install(defineTable("workbench_sidebar_pinned_imports", {
    project_id: text().primaryKey(),
    layout_id: text().notNull(),
    owner_kind: enumText("pinned").notNull(),
  }, (table) => ({
    constraints: [foreignKey([table.layout_id, table.owner_kind], {
      table: "workbench_sidebar_layouts", columns: ["id", "owner_kind"], onDelete: "CASCADE",
    })],
  })));

  const retired = databaseReleases.retiredSidebarFolders.version;
  return {
    tables: {
      layouts: layouts.current, projectLayouts: projectLayouts.current, globalLayouts: globalLayouts.current,
      items: items.current, threads: threads.current, drafts: drafts.current, relations: relations.current,
    },
    history: defineSubsystemHistory([
      layouts, ownProjectReferences(projectLayouts), globalLayouts, retireTableHistory(folders, retired), items, threads,
      drafts, retireTableHistory(layoutFolders, retired), relations, retireTableHistory(members, retired),
      // Only the retired app-presentation pin import read these; pins are app-owned now.
      retireTableHistory(ownProjectReferences(pinnedImports), databaseReleases.appOwnedPins.version),
    ]),
  };
}
