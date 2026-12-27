/*
 * Exports:
 * - projectTables/ProjectSchemaRows: typed project metadata, ordered roots, legacy addresses, and merge-relocated native locations.
 * - projectSchemaHistory: project storage installation before reference admission.
 * - admitProjectReferences: backfill project parents from an existing reference history.
 * - ownProjectReferences: add restrictive ownership after protected identity conversion.
 */
import databaseReleases from "./releases.ts";
import {
  check, defineTable, enumText, evolveTable, foreignKey, integer, literal, primaryKey, sql, text, unique,
  type ColumnReferences, type SelectRow, type TableDefinition,
} from "../../../database/schema/schema-definition.ts";
import {
  addColumns, copyDistinctValues, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, tableVersion,
  type TableHistory,
} from "../../../database/schema/schema-history.ts";

const projectColumns = {
  id: text().primaryKey(),
  kind: enumText("historical", "git", "workspace", "workbench-library").notNull().default("historical"),
  name: text(),
  relative_path: text(),
  workspace_path: text(),
  last_commit_time_ms: integer(),
  icon_source_key: text(),
  icon_root_id: text(),
  icon_path: text(),
  icon_checked_at: integer().nonNegative(),
};

const daemonProjectColumns = {
  ...projectColumns,
  kind: enumText("historical", "git", "workspace", "workbench-library", "daemon").notNull().default("historical"),
};

function projectConstraints(table: ColumnReferences<typeof projectColumns> | ColumnReferences<typeof daemonProjectColumns>) {
  return [
    check(sql`
      (${table.kind} = ${literal("historical")} AND ${table.name} IS NULL AND ${table.relative_path} IS NULL
        AND ${table.workspace_path} IS NULL AND ${table.icon_source_key} IS NULL
        AND ${table.icon_checked_at} IS NULL AND ${table.icon_root_id} IS NULL AND ${table.icon_path} IS NULL)
      OR (${table.kind} <> ${literal("historical")} AND ${table.name} IS NOT NULL
        AND ${table.relative_path} IS NOT NULL AND ${table.icon_source_key} IS NOT NULL
        AND ((${table.kind} = ${literal("workspace")} AND ${table.workspace_path} IS NOT NULL)
          OR (${table.kind} <> ${literal("workspace")} AND ${table.workspace_path} IS NULL)))
    `),
    check(sql`
      (${table.icon_root_id} IS NULL AND ${table.icon_path} IS NULL)
      OR (${table.icon_root_id} IS NOT NULL AND ${table.icon_path} IS NOT NULL AND ${table.icon_checked_at} IS NOT NULL)
    `),
    foreignKey([table.id, table.icon_root_id], { table: "workbench_project_roots", columns: ["project_id", "root_id"] }),
  ];
}

function defineProjects(canonicalIdentity: boolean) {
  return defineTable("workbench_projects", projectColumns, table => ({
    constraints: [
      ...(canonicalIdentity ? [check(sql`
      ${table.id} = ${literal("workbench-library")}
      OR ${table.id} GLOB ${literal("remote://?*")}
      OR ${table.id} GLOB ${literal("local://?*")}
      OR ${table.id} GLOB ${literal("workspace://?*")}
    `)] : []),
      ...projectConstraints(table),
    ],
  }));
}
const projects = defineProjects(false);
const canonicalProjects = defineProjects(true);
const preparingProjects = defineTable("workbench_projects", {
  ...projectColumns,
  identity_key: text(),
}, table => ({
  constraints: [...projectConstraints(table), unique([table.identity_key])],
}));
function defineStableProjects(uniqueIdentity: boolean) {
  return defineTable("workbench_projects", preparingProjects.columns, table => ({
  constraints: [
    ...projectConstraints(table),
    ...(uniqueIdentity ? [unique([table.identity_key])] : []),
    check(sql`${table.id} = ${literal("workbench-library")} OR (
      length(${table.id}) = 36 AND substr(${table.id}, 9, 1) = '-' AND substr(${table.id}, 14, 1) = '-'
      AND substr(${table.id}, 19, 1) = '-' AND substr(${table.id}, 24, 1) = '-'
      AND length(replace(${table.id}, '-', '')) = 32
      AND replace(${table.id}, '-', '') NOT GLOB '*[^0-9a-f]*'
    )`),
    check(sql`${table.kind} = ${literal("historical")} OR ${table.identity_key} IS NOT NULL`),
    check(sql`${table.identity_key} IS NULL OR ${table.identity_key} = ${literal("workbench-library")}
      OR ${table.identity_key} GLOB ${literal("remote://?*")}
      OR ${table.identity_key} GLOB ${literal("local://?*")}
      OR ${table.identity_key} GLOB ${literal("workspace://?*")}`),
  ],
  }));
}
const stableProjects = defineStableProjects(true);
const locationProjects = defineStableProjects(false);
// Each daemon catalogues itself under the fixed id and daemon-local identity key `daemon`.
const daemonProjects = defineTable("workbench_projects", {
  ...preparingProjects.columns,
  kind: daemonProjectColumns.kind,
}, table => ({
  constraints: [
    ...projectConstraints(table),
    check(sql`${table.id} IN (${literal("workbench-library")}, ${literal("daemon")}) OR (
      length(${table.id}) = 36 AND substr(${table.id}, 9, 1) = '-' AND substr(${table.id}, 14, 1) = '-'
      AND substr(${table.id}, 19, 1) = '-' AND substr(${table.id}, 24, 1) = '-'
      AND length(replace(${table.id}, '-', '')) = 32
      AND replace(${table.id}, '-', '') NOT GLOB '*[^0-9a-f]*'
    )`),
    check(sql`${table.kind} = ${literal("historical")} OR ${table.identity_key} IS NOT NULL`),
    check(sql`${table.identity_key} IS NULL OR ${table.identity_key} IN (${literal("workbench-library")}, ${literal("daemon")})
      OR ${table.identity_key} GLOB ${literal("remote://?*")}
      OR ${table.identity_key} GLOB ${literal("local://?*")}
      OR ${table.identity_key} GLOB ${literal("workspace://?*")}`),
  ],
}));

/** When a complete discovery last failed to find the project; retained startup catalogues skip it until rediscovered. */
const presenceProjects = evolveTable(daemonProjects, { add: { missing_since: integer().nonNegative() } });

/** Repositories sharing a `workbench.identity` are keyed `portable://<uuid>`. */
const portableProjects = defineTable("workbench_projects", presenceProjects.columns, table => ({
  constraints: [
    ...projectConstraints(table),
    check(sql`${table.id} IN (${literal("workbench-library")}, ${literal("daemon")}) OR (
      length(${table.id}) = 36 AND substr(${table.id}, 9, 1) = '-' AND substr(${table.id}, 14, 1) = '-'
      AND substr(${table.id}, 19, 1) = '-' AND substr(${table.id}, 24, 1) = '-'
      AND length(replace(${table.id}, '-', '')) = 32
      AND replace(${table.id}, '-', '') NOT GLOB '*[^0-9a-f]*'
    )`),
    check(sql`${table.kind} = ${literal("historical")} OR ${table.identity_key} IS NOT NULL`),
    check(sql`${table.identity_key} IS NULL OR ${table.identity_key} IN (${literal("workbench-library")}, ${literal("daemon")})
      OR ${table.identity_key} GLOB ${literal("remote://?*")}
      OR ${table.identity_key} GLOB ${literal("local://?*")}
      OR ${table.identity_key} GLOB ${literal("workspace://?*")}
      OR ${table.identity_key} GLOB ${literal("portable://?*")}`),
  ],
}));

/** A submodule folder's containing catalogued checkout; agents work there, users never start threads there. */
const nestedProjects = evolveTable(portableProjects, { add: { nested_in: text() } });

const roots = defineTable("workbench_project_roots", {
  project_id: text().notNull().references("workbench_projects", "id"),
  root_id: text().notNull(),
  root_index: integer().notNull().nonNegative(),
  name: text().notNull(),
  relative_path: text().notNull(),
  root_path: text().notNull(),
}, table => ({
  constraints: [
    primaryKey([table.project_id, table.root_id]),
    unique([table.project_id, table.root_index]),
  ],
}));

const aliases = defineTable("workbench_project_aliases", {
  alias: text().primaryKey(),
  project_id: text().notNull().references("workbench_projects", "id"),
}, table => ({ constraints: [check(sql`${table.alias} <> ${table.project_id}`)] }));

function initial<Table extends TableDefinition>(table: Table) {
  return defineTableHistory({
    current: table,
    versions: [tableVersion({
      schemaVersion: databaseReleases.projectIdentity.version, table, migration: createTable(table),
    })],
  });
}

const projectsHistory = defineTableHistory({
  current: nestedProjects,
  versions: [
    ...initial(projects).versions,
    tableVersion({
      schemaVersion: databaseReleases.projectOwnership.version,
      table: canonicalProjects,
      migration: rebuildTable({ from: projects, to: canonicalProjects }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.stableProjectPreparation.version,
      table: preparingProjects,
      migration: rebuildTable({
        from: canonicalProjects, to: preparingProjects,
        map: ({ from }) => ({ identity_key: sql.text`${from.id}` }),
      }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.stableProjectOwnership.version,
      table: stableProjects,
      migration: rebuildTable({ from: preparingProjects, to: stableProjects }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.projectLocations.version,
      table: locationProjects,
      migration: rebuildTable({ from: stableProjects, to: locationProjects }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.daemonProjects.version,
      table: daemonProjects,
      migration: rebuildTable({ from: locationProjects, to: daemonProjects }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.projectPresence.version,
      table: presenceProjects,
      migration: addColumns({ from: daemonProjects, to: presenceProjects, columns: ["missing_since"] }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.portableProjectIdentity.version,
      table: portableProjects,
      migration: rebuildTable({ from: presenceProjects, to: portableProjects }),
    }),
    tableVersion({
      schemaVersion: databaseReleases.nestedProjects.version,
      table: nestedProjects,
      migration: addColumns({ from: portableProjects, to: nestedProjects, columns: ["nested_in"] }),
    }),
  ],
});
const stableRoots = evolveTable(roots, { add: { identity_key: text() } });
const rootsHistory = defineTableHistory({
  current: stableRoots,
  versions: [
    ...initial(roots).versions,
    tableVersion({
      schemaVersion: databaseReleases.stableProjectPreparation.version, table: stableRoots,
      migration: rebuildTable({ from: roots, to: stableRoots }),
    }),
  ],
});
const aliasesHistory = initial(aliases);

/** A native location a project merge moved; identity treats it and `to_location` as one location. */
const relocations = defineTable("workbench_native_location_relocations", {
  from_location: text().primaryKey(),
  to_location: text().notNull(),
  relocated_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [check(sql`${table.from_location} <> ${table.to_location}`)] }));
const relocationsHistory = defineTableHistory({
  current: relocations,
  versions: [tableVersion({
    schemaVersion: databaseReleases.nativeLocationRelocations.version, table: relocations, migration: createTable(relocations),
  })],
});

export const projectTables = Object.freeze({
  projects: projectsHistory.current, roots: rootsHistory.current, aliases: aliasesHistory.current,
  relocations: relocationsHistory.current,
});
export type ProjectSchemaRows = {
  [Name in keyof typeof projectTables]: SelectRow<(typeof projectTables)[Name]>;
};
export const projectSchemaHistory = defineSubsystemHistory([projectsHistory, rootsHistory, aliasesHistory, relocationsHistory]);

export function admitProjectReferences<Table extends TableDefinition>(
  history: TableHistory<Table>,
  sourceColumn: keyof Table["columns"] & string = "project_id",
): TableHistory<Table> {
  const previous = history.versions.at(-1)!.table as Table;
  return defineTableHistory({
    current: previous,
    versions: [
      ...history.versions,
      tableVersion({
        schemaVersion: databaseReleases.projectIdentity.version,
        table: previous,
        migration: copyDistinctValues({ from: previous, sourceColumn, to: projects, targetColumn: "id" }),
      }),
    ],
  });
}

export function ownProjectReferences<Table extends TableDefinition>(
  history: TableHistory<Table>,
  sourceColumn: keyof Table["columns"] & string = "project_id",
): TableHistory<Table> {
  const admitted = admitProjectReferences(history, sourceColumn);
  const previous = admitted.versions.at(-1)!.table as Table;
  const owned = evolveTable(previous, {
    drop: Object.keys(previous.columns),
    add: { ...previous.columns, [sourceColumn]: previous.columns[sourceColumn].references("workbench_projects", "id") },
  }) as Table;
  return defineTableHistory({
    current: owned,
    versions: [
      ...admitted.versions,
      tableVersion({
        schemaVersion: databaseReleases.projectOwnership.version,
        table: owned, migration: rebuildTable({ from: previous, to: owned }),
      }),
    ],
  });
}
