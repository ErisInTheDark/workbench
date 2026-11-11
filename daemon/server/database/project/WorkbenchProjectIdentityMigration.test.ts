/* No exports. Protect backed-up identity conversion, split-owner recovery and conflict preservation. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { captureTestOutput } from "../../../../test/capture-test-output.mts";
import Database from "better-sqlite3";
import { processLogPrefix } from "workbench-shared/process/process-log";
import { ProjectIdentityKeySchema } from "workbench-shared/workbench/identity";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchSearchDocumentRepository from "../search/WorkbenchSearchDocumentRepository";
import WorkbenchProjectIdentityMigration from "./WorkbenchProjectIdentityMigration";
import WorkbenchProjectRepository from "./WorkbenchProjectRepository";
import type { WorkbenchProjectDiscovery } from "./workbench-project-persistence";

const oldKey = "3e909d14-071b-467d-877a-000000000001";
const newKey = "3e909d14-071b-467d-877a-000000000002";
const oldIdentityKey = "remote://example.test/old/repo";
const newIdentityKey = "remote://example.test/new/repo";

function fixture(databasePath = ":memory:") {
  const database = new Database(databasePath);
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  database.prepare("INSERT INTO workbench_harnesses(id) VALUES ('codex')").run();
  for (const key of [oldKey, newKey]) {
    database.prepare(`INSERT INTO workbench_projects(id, identity_key, kind, name, relative_path, icon_source_key)
      VALUES (?, ?, 'git', 'repo', 'repo', 'generation')`).run(key, key === oldKey ? oldIdentityKey : newIdentityKey);
    database.prepare(`INSERT INTO workbench_project_roots(project_id, root_id, root_index, name, relative_path, root_path)
      VALUES (?, 'root', 0, 'repo', 'repo', 'C:/repo')`).run(key);
  }
  database.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('thread', ?, 'C:/repo', 'retained title', 3, 1, 2, 3)`).run(oldKey);
  database.exec(`INSERT INTO workbench_sidebar_layouts(id, owner_kind, revision) VALUES ('shadow-layout', 'project', 0)`);
  database.prepare(`INSERT INTO workbench_sidebar_project_layouts(layout_id, owner_kind, project_id)
    VALUES ('shadow-layout', 'project', ?)`).run(newKey);
  const identityKey = ProjectIdentityKeySchema.parse(newIdentityKey);
  const discovery: WorkbenchProjectDiscovery = {
    complete: true, aliases: [], excludedRootPaths: [], rootPath: "C:/", observedKeys: [identityKey],
    data: [{
      identityKey, kind: "git", name: "repo", relativePath: "repo", rootPath: "C:/repo", lastCommitTimeMs: null,
      roots: [{ id: "root", identityKey, isPrimary: true, name: "repo", relativePath: "repo", rootPath: "C:/repo" }],
    }],
  };
  const receipt = (project: string, ref: string, state: "completed" | "failed" | "processing", commit = "a") => {
    database.prepare(`INSERT INTO git_claim_imports(project_id, root_id, repository_root, workspace_root,
      checkpoint_ref, checkpoint_commit, harness_id, thread_id, observed_at, state, run_id, updated_at)
      VALUES (?, 'root', 'C:/repo', 'C:/repo', ?, ?, 'codex', 'thread', 1, ?, ?, 2)`)
      .run(project, ref, commit, state, state === "processing" ? "stale-run" : null);
  };
  return { database, discovery, receipt };
}

test("empty split recovery retains thread ownership, unions facts and keeps completed receipts across repetition", async () => {
  const { database, discovery, receipt } = fixture();
  try {
    const search = new WorkbenchSearchDocumentRepository(database);
    search.replaceProjectFiles(oldKey, ["src/retained.ts"]);
    receipt(oldKey, "shared", "failed");
    receipt(newKey, "shared", "completed");
    receipt(newKey, "unique", "processing");
    for (const [owner, file] of [[oldKey, "shared"], [newKey, "shared"], [newKey, "new"]]) {
      database.prepare(`INSERT INTO git_claim_thread_file_days
        (project_id, root_id, harness_id, thread_id, claimed_path, claimed_day)
        VALUES (?, 'root', 'codex', 'thread', ?, 1)`).run(owner, file);
    }
    const migration = new WorkbenchProjectIdentityMigration(database);
    await migration.run(discovery);
    const repository = new WorkbenchProjectRepository(database);
    const owner = repository.requireStoredReference(oldKey);
    assert.equal(owner, oldKey);
    assert.equal(repository.requireStoredReference(newKey), owner);
    assert.deepEqual(database.prepare("SELECT id, project_id, title FROM workbench_threads").all(), [
      { id: "thread", project_id: owner, title: "retained title" },
    ]);
    assert.deepEqual(database.prepare("SELECT project_id, claimed_path FROM git_claim_thread_file_days ORDER BY claimed_path").all(), [
      { project_id: owner, claimed_path: "new" }, { project_id: owner, claimed_path: "shared" },
    ]);
    assert.deepEqual(database.prepare("SELECT checkpoint_ref, state, run_id FROM git_claim_imports ORDER BY checkpoint_ref").all(), [
      { checkpoint_ref: "shared", state: "completed", run_id: null },
      { checkpoint_ref: "unique", state: "pending", run_id: null },
    ]);
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 1);
    assert.ok(database.prepare("SELECT 1 FROM workbench_search_documents WHERE project_id = ?").get(owner));
    const before = database.serialize();
    await migration.run(discovery);
    assert.deepEqual(database.serialize(), before);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("independent state, conflicting receipts and incomplete discovery preserve separate owners", async context => {
  context.mock.method(console, "warn", () => undefined);
  for (const conflict of ["state", "layout", "receipt", "incomplete", "observed"] as const) {
    const { database, discovery, receipt } = fixture();
    try {
      if (conflict === "state") database.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
        VALUES ('independent', ?, 'C:/repo', 'keep me', 3, 1, 1, 1)`).run(newKey);
      if (conflict === "receipt") {
        receipt(oldKey, "shared", "completed", "a");
        receipt(newKey, "shared", "completed", "b");
      }
      if (conflict === "layout") database.exec(`INSERT INTO workbench_sidebar_folders
        (id, folder_id, layout_id, owner_kind, section, title, folder_index)
        VALUES ('folder', 'folder', 'shadow-layout', 'project', 'settled', 'keep me', 0)`);
      if (conflict === "incomplete") discovery.complete = false;
      if (conflict === "observed") discovery.observedKeys.push(ProjectIdentityKeySchema.parse(oldIdentityKey));
      await new WorkbenchProjectIdentityMigration(database).run(discovery);
      const repository = new WorkbenchProjectRepository(database);
      assert.notEqual(repository.requireStoredReference(oldKey), repository.requireStoredReference(newKey));
      assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 2);
      assert.equal(database.prepare("SELECT count(*) FROM workbench_threads").pluck().get(), conflict === "state" ? 2 : 1);
      if (conflict === "layout") assert.equal(database.prepare("SELECT title FROM workbench_sidebar_folders").pluck().get(), "keep me");
      assert.deepEqual(database.pragma("foreign_key_check"), []);
    } finally { database.close(); }
  }
});

test("conflicting shadow receipts and independently owned current keys preserve every owner", async context => {
  context.mock.method(console, "warn", () => undefined);
  for (const conflict of ["shadows", "external-key"] as const) {
    const { database, discovery, receipt } = fixture();
    try {
      const thirdKey = "3e909d14-071b-467d-877a-000000000003";
      const thirdIdentityKey = "remote://example.test/third/repo";
      database.prepare(`INSERT INTO workbench_projects(id, identity_key, kind, name, relative_path, icon_source_key)
        VALUES (?, ?, 'git', 'repo', 'repo', 'generation')`).run(thirdKey, thirdIdentityKey);
      database.prepare(`INSERT INTO workbench_project_roots(project_id, root_id, root_index, name, relative_path, root_path)
        VALUES (?, 'root', 0, 'repo', 'repo', ?)`).run(thirdKey, conflict === "shadows" ? "C:/repo" : "C:/elsewhere");
      if (conflict === "shadows") {
        receipt(newKey, "shared", "completed", "a");
        receipt(thirdKey, "shared", "completed", "b");
      } else {
        discovery.data[0]!.identityKey = ProjectIdentityKeySchema.parse(thirdIdentityKey);
        discovery.observedKeys = [ProjectIdentityKeySchema.parse(thirdIdentityKey)];
      }
      await new WorkbenchProjectIdentityMigration(database).run(discovery);
      assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 3);
      assert.equal(database.prepare("SELECT count(*) FROM git_claim_imports").pluck().get(), conflict === "shadows" ? 2 : 0);
      assert.deepEqual(database.pragma("foreign_key_check"), []);
    } finally { database.close(); }
  }
});

test("state added while the backup is retained prevents destructive split consolidation", async context => {
  context.mock.method(console, "warn", () => undefined);
  const temporary = await WorkbenchTemporaryDirectory.create("project-conversion-drift-");
  const directory = temporary.path;
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const { database, discovery } = fixture(path.join(directory, "workbench.sqlite3"));
  try {
    await new WorkbenchProjectIdentityMigration(database).run(discovery, () => {
      database.exec(`INSERT INTO workbench_sidebar_folders
        (id, folder_id, layout_id, owner_kind, section, title, folder_index)
        VALUES ('folder', 'folder', 'shadow-layout', 'project', 'settled', 'late state', 0)`);
    });
    assert.equal(database.prepare("SELECT title FROM workbench_sidebar_folders").pluck().get(), "late state");
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 2);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
    await temporary.dispose();
  }
});

function fixedProjectFixture() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  const insertDaemonProject = (id: string) => {
    database.prepare(`INSERT INTO workbench_projects(id, identity_key, kind, name, relative_path, icon_source_key)
      VALUES (?, 'daemon', 'daemon', 'daemon', 'daemon', 'generation')`).run(id);
    database.prepare(`INSERT INTO workbench_project_roots(project_id, root_id, root_index, name, relative_path, root_path, identity_key)
      VALUES (?, 'daemon', 0, 'daemon', 'daemon', 'C:/daemon', 'daemon')`).run(id);
  };
  return { database, insertDaemonProject };
}

test("fixed project ids survive repeated conversion", async () => {
  const { database, insertDaemonProject } = fixedProjectFixture();
  try {
    insertDaemonProject("daemon");
    const migration = new WorkbenchProjectIdentityMigration(database);
    await migration.run();
    await migration.run();
    assert.deepEqual(database.prepare("SELECT id FROM workbench_projects").pluck().all(), ["daemon"]);
    assert.equal(database.prepare("SELECT count(*) FROM workbench_project_aliases").pluck().get(), 0);
  } finally { database.close(); }
});

test("a mistakenly converted fixed project is restored to its fixed id with its threads", async () => {
  const { database, insertDaemonProject } = fixedProjectFixture();
  try {
    const converted = "3e909d14-071b-467d-877a-0000000000d0";
    insertDaemonProject(converted);
    insertDaemonProject("daemon");
    database.prepare("INSERT INTO workbench_project_aliases(alias, project_id) VALUES ('daemon', ?)").run(converted);
    database.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('thread', ?, 'C:/daemon', 'daemon work', 3, 1, 2, 3)`).run(converted);
    const migration = new WorkbenchProjectIdentityMigration(database);
    await migration.run();
    assert.deepEqual(database.prepare("SELECT id FROM workbench_projects").pluck().all(), ["daemon"]);
    assert.equal(database.prepare("SELECT project_id FROM workbench_threads").pluck().get(), "daemon");
    assert.equal(database.prepare("SELECT count(*) FROM workbench_project_aliases WHERE alias = 'daemon'").pluck().get(), 0);
    assert.equal(new WorkbenchProjectRepository(database).requireStoredReference(converted), "daemon");
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    const before = database.serialize();
    await migration.run();
    assert.deepEqual(database.serialize(), before);
  } finally { database.close(); }
});

test("reconciliation failure rolls back split consolidation and all owning references", async () => {
  const { database, discovery, receipt } = fixture();
  try {
    receipt(newKey, "unique", "completed");
    database.exec(`CREATE TRIGGER reject_merge BEFORE DELETE ON workbench_projects
      BEGIN SELECT RAISE(ABORT, 'injected reconciliation failure'); END`);
    const before = database.serialize();
    await assert.rejects(new WorkbenchProjectIdentityMigration(database).run(discovery), /injected reconciliation failure/);
    assert.deepEqual(database.serialize(), before);
    database.exec("DROP TRIGGER reject_merge");
    await new WorkbenchProjectIdentityMigration(database).run(discovery);
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 1);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

function historicalFixture(databasePath = ":memory:") {
  const fixtureState = fixture(databasePath);
  const { database } = fixtureState;
  database.prepare("DELETE FROM workbench_project_roots WHERE project_id = ?").run(oldKey);
  database.prepare(`UPDATE workbench_projects SET kind = 'historical', identity_key = 'local://c:/repo',
    name = NULL, relative_path = NULL, icon_source_key = NULL WHERE id = ?`).run(oldKey);
  database.prepare("UPDATE workbench_project_roots SET identity_key = ? WHERE project_id = ?").run(newIdentityKey, newKey);
  database.prepare(`INSERT INTO workbench_threads
    (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('child', ?, 'C:/repo', 'child work', 0, 1, 2, 3)`).run(oldKey);
  database.exec("INSERT INTO workbench_subagent_parents VALUES ('thread', 1)");
  database.prepare(`INSERT INTO workbench_subagent_relationships
    (id, parent_thread_id, relationship_kind, project_id, name_key, direct_subagent_index, created_at, updated_at)
    VALUES ('relationship', 'thread', 'active', ?, 'child', 0, 1, 2)`).run(oldKey);
  database.exec(`INSERT INTO workbench_active_subagent_relationships VALUES ('relationship', 'active', 'child')`);
  for (const id of ["thread", "child"]) {
    database.prepare(`INSERT INTO workbench_pending_import_threads
      (thread_id, harness_id, native_location, native_thread_id, discovered_at, last_seen_at)
      VALUES (?, 'codex', 'C:/repo', ?, 1, 2)`).run(id, `native-${id}`);
  }
  new WorkbenchSearchDocumentRepository(database).replaceProjects([{ id: newKey, name: "repo", rootPath: "C:/repo" }]);
  return fixtureState;
}

test("startup recovers historical checkout history without discovery and leaves native bindings intact", async () => {
  const { database, receipt } = historicalFixture();
  try {
    receipt(oldKey, "shared", "completed");
    receipt(newKey, "shared", "completed");
    const bindings = database.prepare("SELECT * FROM workbench_pending_import_threads").all();
    const relationships = database.prepare("SELECT * FROM workbench_subagent_relationships").all();
    const migration = new WorkbenchProjectIdentityMigration(database);
    migration.repairHistoricalOwners();
    const repository = new WorkbenchProjectRepository(database);
    assert.equal(repository.resolve(newKey), oldKey);
    const catalog = repository.readRetained(["C:/"]).catalog;
    assert.equal(catalog.find(item => item.project.id === oldKey)?.project.rootPath, "C:/repo");
    assert.deepEqual(database.prepare("SELECT * FROM workbench_pending_import_threads").all(), bindings);
    assert.deepEqual(database.prepare("SELECT * FROM workbench_subagent_relationships").all(), relationships);
    assert.deepEqual(database.prepare("SELECT DISTINCT project_id FROM workbench_threads").pluck().all(), [oldKey]);
    assert.equal(database.prepare("SELECT count(*) FROM git_claim_imports").pluck().get(), 1);
    const before = database.serialize();
    migration.repairHistoricalOwners();
    assert.deepEqual(database.serialize(), before);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("historical repair preserves independent owners, conflicting receipts and contradictory locations", async context => {
  context.mock.method(console, "warn", () => undefined);
  for (const conflict of ["state", "receipt", "location", "ambiguous"] as const) {
    const { database, receipt } = historicalFixture();
    try {
      if (conflict === "state") database.prepare(`INSERT INTO workbench_threads
        (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
        VALUES ('independent', ?, 'C:/repo', 'keep', 0, 1, 1, 1)`).run(newKey);
      if (conflict === "receipt") {
        receipt(oldKey, "shared", "completed", "a");
        receipt(newKey, "shared", "completed", "b");
      }
      if (conflict === "location") database.exec("UPDATE workbench_threads SET project_root = 'C:/elsewhere' WHERE id = 'child'");
      if (conflict === "ambiguous") database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, 'local://c:/repo')")
        .run("3e909d14-071b-467d-877a-000000000003");
      const before = database.serialize();
      new WorkbenchProjectIdentityMigration(database).repairHistoricalOwners();
      assert.deepEqual(database.serialize(), before);
    } finally { database.close(); }
  }
});

test("historical repair rolls back catalogue, aliases and claim changes together", () => {
  const { database, receipt } = historicalFixture();
  try {
    receipt(newKey, "unique", "completed");
    database.exec(`CREATE TRIGGER reject_historical_repair BEFORE DELETE ON workbench_projects
      BEGIN SELECT RAISE(ABORT, 'injected historical repair failure'); END`);
    const before = database.serialize();
    assert.throws(() => new WorkbenchProjectIdentityMigration(database).repairHistoricalOwners(), /injected historical repair failure/);
    assert.deepEqual(database.serialize(), before);
    database.exec("DROP TRIGGER reject_historical_repair");
    assert.equal(new WorkbenchProjectIdentityMigration(database).repairHistoricalOwners(), 1);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});
