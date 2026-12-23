/*
 * Exports:
 * - presentationTables/PresentationRows: typed app-wide project, draft, folderless layout, hidden-folder, thread-snooze,
 *   thread-pin and home folder storage.
 * - presentationSchema: protected relational history for the shared presentation database.
 */
import {
  blob, booleanInteger, check, defineTable, enumText, evolveTable, foreignKey, integer, literal, primaryKey, sql, text, unique,
  type SelectRow, type TableDefinition,
} from "../database/schema/schema-definition.ts";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, defineWorkbenchDatabaseSchema, rebuildTable,
  retireTableHistory, sqlData, tableVersion,
} from "../database/schema/schema-history.ts";
import releases from "./workbench-presentation-releases.ts";

function initial<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({
      schemaVersion: releases.initialPresentation.version, table, migration: createTable(table),
    })],
  });
}

const metadata = initial(defineTable("presentation_metadata", {
  id: enumText("singleton").primaryKey(),
  revision: integer().notNull().nonNegative(),
}));
const daemons = initial(defineTable("presentation_daemons", {
  id: text().primaryKey(),
  hostname: text().notNull(),
  last_seen_at: integer().notNull().nonNegative(),
}));
const projectTable = defineTable("presentation_projects", {
  id: text().primaryKey(),
  match_key: text().notNull(),
  label: text().notNull(),
}, table => ({ constraints: [unique([table.match_key])] }));
const projects = defineTableHistory({
  current: projectTable,
  versions: [
    tableVersion({ schemaVersion: releases.initialPresentation.version,
      table: projectTable, migration: createTable(projectTable) }),
    tableVersion({ schemaVersion: releases.convergedIdentity.version, table: projectTable,
      migration: sqlData([
        `CREATE TEMP TABLE presentation_project_convergence AS
          WITH keys AS (
            SELECT id AS old_id,
              CASE WHEN substr(match_key, 37, 1) = ':'
                AND (substr(match_key, 38) LIKE 'local://%'
                  OR substr(match_key, 38) LIKE 'workspace://%'
                  OR substr(match_key, 38) LIKE 'remote://%')
                THEN substr(match_key, 38) ELSE match_key END AS canonical_key
            FROM presentation_projects
          )
          SELECT old_id, canonical_key,
            MIN(old_id) OVER (PARTITION BY canonical_key) AS winner_id FROM keys`,
        `CREATE TEMP TABLE presentation_folder_order AS
          SELECT f.id, ROW_NUMBER() OVER (
            PARTITION BY f.scope, c.winner_id ORDER BY f.logical_project_id, f.position, f.id
          ) - 1 AS position
          FROM presentation_folders f
          JOIN presentation_project_convergence c ON c.old_id = f.logical_project_id
          WHERE f.scope = 'project'`,
        `CREATE TEMP TABLE presentation_member_order AS
          SELECT m.id, ROW_NUMBER() OVER (
            PARTITION BY m.scope, c.winner_id ORDER BY m.logical_project_id, m.position, m.id
          ) - 1 AS position
          FROM presentation_layout_members m
          JOIN presentation_project_convergence c ON c.old_id = m.logical_project_id
          WHERE m.scope = 'project'`,
        `UPDATE presentation_locations SET logical_project_id = (
          SELECT winner_id FROM presentation_project_convergence WHERE old_id = logical_project_id
        )`,
        `UPDATE presentation_drafts SET logical_project_id = (
          SELECT winner_id FROM presentation_project_convergence WHERE old_id = logical_project_id
        )`,
        `UPDATE presentation_folders SET logical_project_id = (
          SELECT winner_id FROM presentation_project_convergence WHERE old_id = logical_project_id
        ), position = (SELECT position FROM presentation_folder_order WHERE id = presentation_folders.id)
          WHERE scope = 'project'`,
        `UPDATE presentation_layout_members SET logical_project_id = (
          SELECT winner_id FROM presentation_project_convergence WHERE old_id = logical_project_id
        ), position = (SELECT position FROM presentation_member_order WHERE id = presentation_layout_members.id)
          WHERE scope = 'project'`,
        `UPDATE presentation_import_receipts SET target_id = (
          SELECT winner_id FROM presentation_project_convergence WHERE old_id = target_id
        ) WHERE source_kind = 'layout' AND target_id IN (
          SELECT old_id FROM presentation_project_convergence
        )`,
        `DELETE FROM presentation_projects WHERE id IN (
          SELECT old_id FROM presentation_project_convergence WHERE old_id <> winner_id
        )`,
        `UPDATE presentation_projects SET match_key = (
          SELECT canonical_key FROM presentation_project_convergence WHERE old_id = id
        )`,
        `UPDATE presentation_metadata SET revision = revision + 1 WHERE id = 'singleton'`,
        `DROP TABLE presentation_member_order`,
        `DROP TABLE presentation_folder_order`,
        `DROP TABLE presentation_project_convergence`,
      ]) }),
  ],
});
const locations = initial(defineTable("presentation_locations", {
  daemon_id: text().notNull().references("presentation_daemons", "id"),
  project_id: text().notNull(),
  logical_project_id: text().notNull().references("presentation_projects", "id"),
  identity_key: text().notNull(),
  name: text().notNull(),
  root_path: text().notNull(),
  observed_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.daemon_id, table.project_id])] })));
const defaults = initial(defineTable("presentation_new_thread_defaults", {
  daemon_id: text().notNull(),
  project_id: text().notNull(),
  selection_json: text().notNull(),
  revision: integer().notNull().nonNegative(),
}, table => ({
  constraints: [
    primaryKey([table.daemon_id, table.project_id]),
    foreignKey([table.daemon_id, table.project_id], {
      table: "presentation_locations", columns: ["daemon_id", "project_id"],
    }),
  ],
})));
const initialDraftTable = defineTable("presentation_drafts", {
  id: text().primaryKey(),
  logical_project_id: text().notNull().references("presentation_projects", "id"),
  daemon_id: text().notNull(),
  project_id: text().notNull(),
  prompt: text().notNull(),
  selection_json: text().notNull(),
  phase: enumText("importing", "unsent", "submitting", "accepted", "deleted").notNull(),
  launch_id: text(),
  accepted_thread_id: text(),
  revision: integer().notNull().nonNegative(),
  updated_at: integer().notNull().nonNegative(),
}, table => ({
  constraints: [
    unique([table.launch_id]),
    foreignKey([table.daemon_id, table.project_id], {
      table: "presentation_locations", columns: ["daemon_id", "project_id"],
    }),
  ],
}));
const draftTable = defineTable("presentation_drafts", {
  ...initialDraftTable.columns,
  pinned: booleanInteger().notNull().default(0),
  snoozed: booleanInteger().notNull().default(0),
}, table => ({
  constraints: [
    unique([table.launch_id]),
    foreignKey([table.daemon_id, table.project_id], {
      table: "presentation_locations", columns: ["daemon_id", "project_id"],
    }),
  ],
}));
// A user's rename; unset drafts are named by their prompt.
const titledDraftTable = evolveTable(draftTable, { add: { title: text() } });
const drafts = defineTableHistory({
  current: titledDraftTable,
  versions: [
    tableVersion({ schemaVersion: releases.initialPresentation.version,
      table: initialDraftTable, migration: createTable(initialDraftTable) }),
    tableVersion({ schemaVersion: releases.convergedIdentity.version,
      table: draftTable, migration: addColumns({
        from: initialDraftTable, to: draftTable, columns: ["pinned", "snoozed"],
      }) }),
    tableVersion({ schemaVersion: releases.draftTitles.version,
      table: titledDraftTable, migration: addColumns({
        from: draftTable, to: titledDraftTable, columns: ["title"],
      }) }),
  ],
});
const attachmentTableV1 = defineTable("presentation_draft_attachments", {
  draft_id: text().notNull().references("presentation_drafts", "id"),
  id: text().notNull(),
  media_type: text().notNull(),
  content_length: integer().notNull().nonNegative(),
  content_hash: text().notNull(),
}, table => ({ constraints: [primaryKey([table.draft_id, table.id])] }));
const attachmentTableV2 = evolveTable(attachmentTableV1, {
  add: { position: integer().notNull().nonNegative().default(0) },
});
/** An image or stored file has chunks; a project file is only a pointer (no chunks, empty hash). */
const attachmentTable = defineTable("presentation_draft_attachments", {
  draft_id: text().notNull().references("presentation_drafts", "id"),
  id: text().notNull(),
  media_type: text().notNull(),
  content_length: integer().notNull().nonNegative(),
  content_hash: text().notNull(),
  position: integer().notNull().nonNegative().default(0),
  kind: enumText("image", "file", "projectFile").notNull().default("image"),
  file_name: text(),
  file_path: text(),
}, table => ({ constraints: [
  primaryKey([table.draft_id, table.id]),
  check(sql`
    (${table.kind} = ${literal("image")} AND ${table.file_name} IS NULL AND ${table.file_path} IS NULL)
    OR (${table.kind} = ${literal("file")} AND ${table.file_name} IS NOT NULL AND ${table.file_path} IS NULL)
    OR (${table.kind} = ${literal("projectFile")} AND ${table.file_name} IS NOT NULL AND ${table.file_path} IS NOT NULL)
  `),
] }));
const attachments = defineTableHistory({
  current: attachmentTable,
  versions: [
    tableVersion({ schemaVersion: releases.initialPresentation.version,
      table: attachmentTableV1, migration: createTable(attachmentTableV1) }),
    tableVersion({ schemaVersion: releases.attachmentOrder.version,
      table: attachmentTableV2, migration: addColumns({
        from: attachmentTableV1, to: attachmentTableV2, columns: ["position"],
      }) }),
    tableVersion({ schemaVersion: releases.draftFileAttachments.version,
      table: attachmentTable, migration: rebuildTable({ from: attachmentTableV2, to: attachmentTable }) }),
  ],
});
const attachmentChunks = initial(defineTable("presentation_attachment_chunks", {
  draft_id: text().notNull().references("presentation_drafts", "id"),
  attachment_id: text().notNull(),
  chunk_index: integer().notNull().nonNegative(),
  content: blob().notNull(),
}, table => ({ constraints: [primaryKey([table.draft_id, table.attachment_id, table.chunk_index])] })));
function added<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({ schemaVersion: releases.draftReferences.version, table, migration: createTable(table) })],
  });
}
// Composer references a new-thread draft hands its agent; feedback ones also keep where the report lives.
const references = added(defineTable("presentation_draft_references", {
  draft_id: text().notNull().references("presentation_drafts", "id"),
  position: integer().notNull().nonNegative(),
  kind: enumText("feedback", "updateIssue").notNull(),
  body: text().notNull(),
}, table => ({ constraints: [primaryKey([table.draft_id, table.position])] })));
const feedbackReferences = added(defineTable("presentation_draft_feedback_references", {
  draft_id: text().notNull(),
  position: integer().notNull().nonNegative(),
  daemon_id: text().notNull(),
  feedback_id: integer().notNull().nonNegative(),
  category: enumText("bug", "waste", "confusion", "opportunity").notNull(),
  title: text().notNull(),
  author: text().notNull(),
  thread_label: text().notNull(),
  created_at: integer().notNull().nonNegative(),
}, table => ({
  constraints: [
    primaryKey([table.draft_id, table.position]),
    unique([table.draft_id, table.daemon_id, table.feedback_id]),
    foreignKey([table.draft_id, table.position], {
      table: "presentation_draft_references", columns: ["draft_id", "position"], onDelete: "CASCADE",
    }),
  ],
})));
// Project folders, replaced by home folders: snoozed ones convert, the rest go.
const folders = retireTableHistory(initial(defineTable("presentation_folders", {
  id: text().primaryKey(),
  scope: enumText("project", "home", "pinned").notNull(),
  logical_project_id: text().references("presentation_projects", "id"),
  title: text().notNull(),
  position: integer().notNull().nonNegative(),
  revision: integer().notNull().nonNegative(),
})), releases.retiredProjectFolders.version);
const memberTableV1 = defineTable("presentation_layout_members", {
  id: text().primaryKey(),
  scope: enumText("project", "home", "pinned").notNull(),
  logical_project_id: text().references("presentation_projects", "id"),
  folder_id: text().references("presentation_folders", "id"),
  kind: enumText("draft", "thread").notNull(),
  draft_id: text().references("presentation_drafts", "id"),
  daemon_id: text().references("presentation_daemons", "id"),
  project_id: text(),
  thread_id: text(),
  position: integer().notNull().nonNegative(),
  revision: integer().notNull().nonNegative(),
});
const folderlessMemberTable = evolveTable(memberTableV1, { drop: ["folder_id"] });
// The section a position orders; null rows, saved before sections were stored, order every section.
const memberTable = evolveTable(folderlessMemberTable, { add: { section: enumText("pinned", "snoozed", "settled") } });
const members = defineTableHistory({
  current: memberTable,
  versions: [
    tableVersion({ schemaVersion: releases.initialPresentation.version, table: memberTableV1, migration: createTable(memberTableV1) }),
    tableVersion({
      schemaVersion: releases.folderlessLayouts.version, table: folderlessMemberTable,
      migration: rebuildTable({ from: memberTableV1, to: folderlessMemberTable }),
    }),
    tableVersion({
      schemaVersion: releases.layoutSections.version, table: memberTable,
      migration: addColumns({ from: folderlessMemberTable, to: memberTable, columns: ["section"] }),
    }),
  ],
});
const receipts = initial(defineTable("presentation_import_receipts", {
  daemon_id: text().notNull().references("presentation_daemons", "id"),
  source_kind: enumText("draft", "folder", "layout").notNull(),
  source_id: text().notNull(),
  target_id: text().notNull(),
  source_revision: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.daemon_id, table.source_kind, table.source_id])] })));
const mappings = initial(defineTable("presentation_source_mappings", {
  daemon_id: text().notNull().references("presentation_daemons", "id"),
  source_kind: enumText("draft", "folder", "member").notNull(),
  source_id: text().notNull(),
  target_id: text().notNull(),
  source_revision: integer().nonNegative(),
}, table => ({ constraints: [
  primaryKey([table.daemon_id, table.source_kind, table.source_id]),
  unique([table.source_kind, table.target_id]),
] })));
const importAttachments = initial(defineTable("presentation_import_attachments", {
  daemon_id: text().notNull().references("presentation_daemons", "id"),
  source_id: text().notNull(),
  attachment_id: text().notNull(),
  draft_id: text().notNull().references("presentation_drafts", "id"),
  media_type: text().notNull(),
  content_hash: text().notNull(),
  source_revision: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.daemon_id, table.source_id, table.attachment_id])] })));
// Folders this app hides from a logical project; keyed by target so unregistered observed folders can be hidden too.
const hiddenLocationTable = defineTable("presentation_hidden_locations", {
  logical_project_id: text().notNull().references("presentation_projects", "id"),
  daemon_id: text().notNull(),
  project_id: text().notNull(),
}, table => ({ constraints: [primaryKey([table.logical_project_id, table.daemon_id, table.project_id])] }));
const hiddenLocations = defineTableHistory({
  current: hiddenLocationTable,
  versions: [tableVersion({ schemaVersion: releases.hiddenLocations.version, table: hiddenLocationTable,
    migration: createTable(hiddenLocationTable) })],
});
function snoozeTable<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({ schemaVersion: releases.threadSnoozes.version, table, migration: createTable(table) })],
  });
}
// Keyed by thread UUID alone: snoozes and their targets may live on any daemon.
const threadSnoozes = snoozeTable(defineTable("presentation_thread_snoozes", {
  thread_id: text().primaryKey(),
  basis_lifecycle_kind: enumText("working", "needsAttention", "completed", "stopped").notNull(),
  basis_turn_id: text(),
  basis_questionnaire_key: text(),
}));
const threadSnoozeTargetsV1 = defineTable("presentation_thread_snooze_targets", {
  source_thread_id: text().notNull(),
  target_thread_id: text().notNull(),
  target_harness: text().notNull(),
  target_project_id: text().notNull(),
  title: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.source_thread_id, table.target_thread_id]),
    foreignKey([table.source_thread_id], {
      table: "presentation_thread_snoozes", columns: ["thread_id"], onDelete: "CASCADE",
    }),
  ],
}));
// A target is its thread; the thread's provider can change while the snooze waits on it.
const threadSnoozeTargetTable = evolveTable(threadSnoozeTargetsV1, {
  drop: ["target_harness"],
  extras: table => ({
    constraints: [
      primaryKey([table.source_thread_id, table.target_thread_id]),
      foreignKey([table.source_thread_id], {
        table: "presentation_thread_snoozes", columns: ["thread_id"], onDelete: "CASCADE",
      }),
    ],
  }),
});
const threadSnoozeTargets = defineTableHistory({
  current: threadSnoozeTargetTable,
  versions: [
    tableVersion({ schemaVersion: releases.threadSnoozes.version, table: threadSnoozeTargetsV1, migration: createTable(threadSnoozeTargetsV1) }),
    tableVersion({
      schemaVersion: releases.threadIdentityKeys.version, table: threadSnoozeTargetTable,
      migration: rebuildTable({ from: threadSnoozeTargetsV1, to: threadSnoozeTargetTable }),
    }),
  ],
});
// Keyed by thread UUID alone: a pinned thread may live on any daemon.
const threadPinTable = defineTable("presentation_thread_pins", { thread_id: text().primaryKey() });
const threadPins = defineTableHistory({
  current: threadPinTable,
  versions: [tableVersion({ schemaVersion: releases.threadPins.version, table: threadPinTable, migration: createTable(threadPinTable) })],
});
function homeFolderTable<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({ schemaVersion: releases.homeFolders.version, table, migration: createTable(table) })],
  });
}
// Folders of threads and drafts of any project or daemon; `position` keeps creation order.
const homeFolderTableV1 = defineTable("presentation_home_folders", {
  id: text().primaryKey(),
  title: text().notNull(),
  priority: enumText("main", "pinned", "snoozed").notNull(),
  pinned_before: text(),
  position: integer().notNull().nonNegative(),
});
// `snoozedList` folders are hand-ordered in the Snoozed section, `snoozed` ones park at the active list's end.
const homeFolderTableDefinition = defineTable("presentation_home_folders", {
  id: text().primaryKey(),
  title: text().notNull(),
  priority: enumText("main", "pinned", "snoozed", "snoozedList").notNull(),
  // A hand-ordered folder sits before this item's spot in its list: a member key (its own included) or `folder:<id>`.
  before_key: text(),
  // The logical project its last launched draft started in; new tasks in the folder start there.
  launch_project_id: text(),
  position: integer().notNull().nonNegative(),
});
const memberKey = (alias: string) => `CASE WHEN ${alias}.kind = 'draft' THEN 'draft:' || ${alias}.draft_id ELSE 'thread:' || ${alias}.thread_id END`;
const homeFolders = defineTableHistory({
  current: homeFolderTableDefinition,
  versions: [
    tableVersion({ schemaVersion: releases.homeFolders.version, table: homeFolderTableV1, migration: createTable(homeFolderTableV1) }),
    // Pinned-list folders, and project folders led by a pinned member, become pinned home folders of their pinned
    // members; one left with a single member just goes, its member staying pinned.
    tableVersion({ schemaVersion: releases.pinnedHomeFolders.version, table: homeFolderTableV1, migration: sqlData([
      `CREATE TEMP TABLE presentation_folder_conversion AS
        WITH candidates AS (
          SELECT m.folder_id, f.scope, f.title, f.position AS folder_position, m.position, ${memberKey("m")} AS member_key,
            CASE WHEN (m.kind = 'thread' AND m.thread_id IN (SELECT thread_id FROM presentation_thread_pins))
              OR (m.kind = 'draft' AND m.draft_id IN (SELECT id FROM presentation_drafts WHERE pinned = 1)) THEN 1 ELSE 0 END AS pinned,
            ROW_NUMBER() OVER (PARTITION BY m.folder_id ORDER BY m.position, m.id) AS rank
          FROM presentation_layout_members m JOIN presentation_folders f ON f.id = m.folder_id
          WHERE f.scope IN ('pinned', 'project') AND COALESCE(m.draft_id, m.thread_id) IS NOT NULL
        )
        SELECT c.folder_id, c.scope, c.title, c.folder_position, c.position, c.member_key FROM candidates c
        WHERE c.pinned = 1 AND (c.scope = 'pinned' OR EXISTS (
          SELECT 1 FROM candidates first WHERE first.folder_id = c.folder_id AND first.rank = 1 AND first.pinned = 1
        ))`,
      `CREATE TEMP TABLE presentation_folder_conversion_starts AS
        SELECT folder_id, MIN(position) AS start FROM presentation_folder_conversion WHERE scope = 'pinned' GROUP BY folder_id`,
      `INSERT INTO presentation_home_folders(id, title, priority, pinned_before, position)
        SELECT folder_id, title, 'pinned', NULL, ROW_NUMBER() OVER (ORDER BY scope = 'project', folder_position, folder_id) - 1
        FROM (SELECT DISTINCT folder_id, scope, title, folder_position FROM presentation_folder_conversion)
        WHERE folder_id IN (SELECT folder_id FROM presentation_folder_conversion GROUP BY folder_id HAVING COUNT(DISTINCT member_key) >= 2)`,
      `INSERT OR IGNORE INTO presentation_home_folder_members(member_key, folder_id, position)
        SELECT member_key, folder_id, ROW_NUMBER() OVER (PARTITION BY folder_id ORDER BY position) - 1
        FROM presentation_folder_conversion WHERE folder_id IN (SELECT id FROM presentation_home_folders)
        ORDER BY scope = 'project', folder_position, position`,
      `DELETE FROM presentation_home_folders WHERE id NOT IN (
        SELECT folder_id FROM presentation_home_folder_members GROUP BY folder_id HAVING COUNT(*) >= 2
      )`,
      `UPDATE presentation_home_folders SET pinned_before = (
        SELECT item_key FROM (
          SELECT ${memberKey("m")} AS item_key, m.position AS at FROM presentation_layout_members m
            WHERE m.scope = 'pinned' AND m.folder_id IS NULL
          UNION ALL
          SELECT 'folder:' || s.folder_id, s.start FROM presentation_folder_conversion_starts s
            WHERE s.folder_id IN (SELECT id FROM presentation_home_folders)
        ) WHERE at > (SELECT start FROM presentation_folder_conversion_starts WHERE folder_id = presentation_home_folders.id)
        ORDER BY at LIMIT 1
      ) WHERE id IN (SELECT folder_id FROM presentation_folder_conversion_starts)`,
      // The pinned list's own layout goes with its folders; pinned threads order in the home layout.
      `DELETE FROM presentation_layout_members WHERE scope = 'pinned'`,
      `UPDATE presentation_layout_members SET folder_id = NULL WHERE folder_id IN (SELECT folder_id FROM presentation_folder_conversion)`,
      `DELETE FROM presentation_folders WHERE scope = 'pinned' OR id IN (SELECT folder_id FROM presentation_folder_conversion)`,
      `UPDATE presentation_metadata SET revision = revision + 1 WHERE id = 'singleton'`,
      `DROP TABLE presentation_folder_conversion_starts`,
      `DROP TABLE presentation_folder_conversion`,
    ]) }),
    tableVersion({
      schemaVersion: releases.snoozedListHomeFolders.version, table: homeFolderTableDefinition,
      migration: rebuildTable({
        from: homeFolderTableV1, to: homeFolderTableDefinition,
        map: ({ from, expression }) => ({ before_key: expression.text`${from.pinned_before}` }),
      }),
    }),
    // Project folders of snoozed members become Snoozed-section folders at their first member's spot in the home order;
    // every other project folder just goes, its members staying where they are.
    tableVersion({ schemaVersion: releases.snoozedFolderConversion.version, table: homeFolderTableDefinition, migration: sqlData([
      `CREATE TEMP TABLE presentation_snoozed_folder_conversion AS
        SELECT m.folder_id, f.title, f.position AS folder_position, m.position, ${memberKey("m")} AS member_key
        FROM presentation_layout_members m JOIN presentation_folders f ON f.id = m.folder_id
        WHERE f.scope = 'project' AND COALESCE(m.draft_id, m.thread_id) IS NOT NULL
          AND ((m.kind = 'thread' AND m.thread_id IN (SELECT thread_id FROM presentation_thread_snoozes))
            OR (m.kind = 'draft' AND m.draft_id IN (SELECT id FROM presentation_drafts WHERE snoozed = 1)))
          AND ${memberKey("m")} NOT IN (SELECT member_key FROM presentation_home_folder_members)`,
      `INSERT INTO presentation_home_folders(id, title, priority, before_key, launch_project_id, position)
        SELECT folder_id, title, 'snoozedList', NULL, NULL,
          (SELECT COALESCE(MAX(position) + 1, 0) FROM presentation_home_folders) + ROW_NUMBER() OVER (ORDER BY folder_position, folder_id) - 1
        FROM (SELECT DISTINCT folder_id, title, folder_position FROM presentation_snoozed_folder_conversion)
        WHERE folder_id IN (
          SELECT folder_id FROM presentation_snoozed_folder_conversion GROUP BY folder_id HAVING COUNT(DISTINCT member_key) >= 2
        )`,
      `INSERT OR IGNORE INTO presentation_home_folder_members(member_key, folder_id, position)
        SELECT member_key, folder_id, ROW_NUMBER() OVER (PARTITION BY folder_id ORDER BY position) - 1
        FROM presentation_snoozed_folder_conversion WHERE folder_id IN (SELECT id FROM presentation_home_folders)
        ORDER BY folder_position, position`,
      `DELETE FROM presentation_home_folders WHERE id NOT IN (
        SELECT folder_id FROM presentation_home_folder_members GROUP BY folder_id HAVING COUNT(*) >= 2
      )`,
      `UPDATE presentation_home_folders SET before_key = (
        SELECT ${memberKey("h")} FROM presentation_layout_members h
        WHERE h.scope = 'home' AND ${memberKey("h")} IN (
          SELECT member_key FROM presentation_home_folder_members WHERE folder_id = presentation_home_folders.id
        )
        ORDER BY h.position LIMIT 1
      ) WHERE priority = 'snoozedList'`,
      `UPDATE presentation_layout_members SET folder_id = NULL WHERE folder_id IS NOT NULL`,
      `DELETE FROM presentation_folders`,
      `UPDATE presentation_metadata SET revision = revision + 1 WHERE id = 'singleton'`,
      `DROP TABLE presentation_snoozed_folder_conversion`,
    ]) }),
  ],
});
// Keyed by local display key (`thread:<uuid>`, `draft:<id>`), so a member sits in one folder whatever its project.
const homeFolderMembers = homeFolderTable(defineTable("presentation_home_folder_members", {
  member_key: text().primaryKey(),
  folder_id: text().notNull(),
  position: integer().notNull().nonNegative(),
}, table => ({ constraints: [foreignKey([table.folder_id], {
  table: "presentation_home_folders", columns: ["id"], onDelete: "CASCADE",
})] })));
// Promoted threads already grouped with their parent; a user who takes one out never sees it put back.
const promotionGroupings = homeFolderTable(defineTable("presentation_promotion_groupings", { thread_id: text().primaryKey() }));
const divergences = initial(defineTable("presentation_source_divergences", {
  daemon_id: text().notNull().references("presentation_daemons", "id"),
  source_kind: enumText("draft", "layout").notNull(),
  source_id: text().notNull(),
  imported_revision: integer().notNull().nonNegative(),
  latest_revision: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.daemon_id, table.source_kind, table.source_id])] })));

export const presentationTables = Object.freeze({
  metadata: metadata.current, daemons: daemons.current, projects: projects.current,
  locations: locations.current, defaults: defaults.current, drafts: drafts.current,
  attachments: attachments.current, attachmentChunks: attachmentChunks.current,
  references: references.current, feedbackReferences: feedbackReferences.current,
  members: members.current,
  receipts: receipts.current, mappings: mappings.current, importAttachments: importAttachments.current,
  divergences: divergences.current, hiddenLocations: hiddenLocations.current,
  threadSnoozes: threadSnoozes.current, threadSnoozeTargets: threadSnoozeTargets.current,
  threadPins: threadPins.current,
  homeFolders: homeFolders.current, homeFolderMembers: homeFolderMembers.current, promotionGroupings: promotionGroupings.current,
});
export type PresentationRows = { [Name in keyof typeof presentationTables]: SelectRow<(typeof presentationTables)[Name]> };
export const presentationSchema = defineWorkbenchDatabaseSchema({
  subsystems: [defineSubsystemHistory([
    metadata, daemons, projects, locations, defaults, drafts, attachments, attachmentChunks,
    references, feedbackReferences, folders, members, receipts, mappings, importAttachments, divergences,
    hiddenLocations, threadSnoozes, threadSnoozeTargets, threadPins, homeFolders, homeFolderMembers, promotionGroupings,
  ])],
});
