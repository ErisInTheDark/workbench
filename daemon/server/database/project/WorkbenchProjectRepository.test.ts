/* No production exports. Tests protect stable project ownership, discovery evidence, vanished-project retirement and merging, and source-fenced icon settlement. */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { ProjectIdentityKeySchema } from "workbench-shared/workbench/identity";
import { REMOVED_PROJECTS_ID } from "workbench-shared/workbench/project/project-state";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchProjectRepository from "./WorkbenchProjectRepository";
import { PROJECT_REFERENCES } from "./project-references";
import NativeLocationRelocations from "../thread-identity/native-location-relocations";
import type { WorkbenchProjectCandidate, WorkbenchProjectDiscovery } from "./workbench-project-persistence";

function project(rootPath = "/repo", key = "remote://example.test/owner/repo"): WorkbenchProjectCandidate {
  const identityKey = ProjectIdentityKeySchema.parse(key);
  return {
    identityKey, kind: "git", name: "repo", rootPath, relativePath: "repo", lastCommitTimeMs: 1_750_000_000_000.625,
    roots: [{ id: "repo", isPrimary: true, name: "repo", relativePath: "repo", rootPath, identityKey }],
  };
}

function discovery(data: WorkbenchProjectCandidate[], overrides: Partial<WorkbenchProjectDiscovery> = {}): WorkbenchProjectDiscovery {
  return { data, aliases: [], rootPath: "/", excludedRootPaths: [], complete: true,
    observedKeys: data.flatMap(item => [item.identityKey, ...item.roots.map(root => root.identityKey)]), ...overrides };
}

/** Fixture folders are not real, so each test says whether they are still on disk. */
function setup(folderExists: (rootPath: string) => boolean = () => true) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  return { database, repository: new WorkbenchProjectRepository(database, folderExists) };
}

test("a changed remote at the same checkout retains its durable owner across reopening and reversal", () => {
  const { database, repository } = setup();
  try {
    const original = project();
    const changed = project("/repo", "remote://example.test/new-owner/repo");
    const owner = repository.reconcile(discovery([original])).catalog[0]!.project.id;
    assert.notEqual(owner, original.identityKey);
    assert.equal(repository.reconcile(discovery([changed])).catalog[0]!.project.id, owner);
    const reopened = new WorkbenchProjectRepository(database);
    assert.equal(reopened.reconcile(discovery([changed])).catalog[0]!.project.id, owner);
    assert.equal(reopened.reconcile(discovery([original])).catalog[0]!.project.id, owner);
    assert.equal(reopened.requireStoredReference(changed.identityKey), owner);
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 1);
  } finally { database.close(); }
});

test("two concrete checkouts sharing one remote retain separate project owners", () => {
  const { database, repository } = setup();
  try {
    const first = project("/first");
    const second = project("/second");
    const catalog = repository.reconcile(discovery([first, second])).catalog;
    assert.equal(catalog.length, 2);
    assert.notEqual(catalog[0]!.project.id, catalog[1]!.project.id);
    const reopened = new WorkbenchProjectRepository(database).reconcile(discovery([second, first])).catalog;
    assert.equal(reopened.find(item => item.project.rootPath === "/first")?.project.id,
      catalog.find(item => item.project.rootPath === "/first")?.project.id);
  } finally { database.close(); }
});

test("discovery retains a historical local checkout owner when Git identity changes", () => {
  const { database, repository } = setup();
  const id = "00000000-0000-4000-8000-000000000003";
  try {
    database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, 'local:///repo')")
      .run(id);
    database.prepare(`INSERT INTO workbench_threads
      (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('retained', ?, '/repo', 'retained', 0, 1, 1, 1)`).run(id);
    const current = discovery([project("/repo", "local:///main/.git"), project("/main", "local:///main/.git")]);
    for (const owner of [repository, new WorkbenchProjectRepository(database)]) {
      const result = owner.reconcile(current);
      assert.equal(result.catalog.find(item => item.project.rootPath === "/repo")?.project.id, id);
      assert.notEqual(result.catalog.find(item => item.project.rootPath === "/main")?.project.id, id);
      assert.equal(owner.resolve("local:///repo"), id);
    }
    assert.equal(database.prepare("SELECT project_id FROM workbench_threads").pluck().get(), id);
  } finally { database.close(); }
});

test("historical checkout admission does not guess between owners or contradict retained locations", context => {
  context.mock.method(console, "warn", () => undefined);
  context.mock.method(console, "error", () => undefined);
  for (const conflict of ["ambiguous", "location"] as const) {
    const { database, repository } = setup();
    try {
      const id = "00000000-0000-4000-8000-000000000003";
      database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, 'local:///repo')").run(id);
      if (conflict === "ambiguous") {
        database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, 'local:///repo')")
          .run("00000000-0000-4000-8000-000000000004");
      } else {
        database.prepare(`INSERT INTO workbench_threads
          (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
          VALUES ('retained', ?, '/elsewhere', 'retained', 0, 1, 1, 1)`).run(id);
      }
      const result = repository.reconcile(discovery([project("/repo", "local:///main/.git")]));
      assert.equal(result.catalog.length, 0);
      assert.deepEqual(result.excludedRootPaths, ["/repo"]);
      assert.equal(database.prepare("SELECT kind FROM workbench_projects WHERE id = ?").pluck().get(id), "historical");
    } finally { database.close(); }
  }
});

test("a reused discovery address cannot hide a new checkout or steal its retained alias", () => {
  const { database, repository } = setup();
  try {
    const legacy = project("/legacy");
    const newcomer = project("/isolated");
    const oldOwner = repository.reconcile(discovery([legacy], {
      aliases: [{ alias: "fixture", identityKey: legacy.identityKey }],
    })).catalog[0]!.project.id;
    const result = repository.reconcile(discovery([newcomer], {
      aliases: [{ alias: "fixture", identityKey: newcomer.identityKey }],
    }));
    assert.equal(result.catalog.length, 1);
    assert.notEqual(result.catalog[0]?.project.id, oldOwner);
    assert.equal(repository.requireStoredReference("fixture"), oldOwner);
    assert.deepEqual(result.excludedRootPaths, []);
  } finally { database.close(); }
});

test("an unaliased remote cannot choose an arbitrary owner when several locations match", () => {
  const { database, repository } = setup();
  try {
    const identity = "remote://example.test/owner/repo";
    database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, ?)")
      .run("00000000-0000-4000-8000-000000000001", identity);
    database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, ?)")
      .run("00000000-0000-4000-8000-000000000002", identity);
    assert.throws(() => repository.admitStoredReference(identity), /ambiguous/u);
  } finally { database.close(); }
});

test("remote changes at one checkout retain its owner despite incomplete scans or other locations", () => {
  for (const evidence of ["incomplete", "old-present", "reserved"] as const) {
    const { database, repository } = setup();
    try {
      const original = project();
      const changed = project("/repo", "remote://example.test/new/repo");
      const owner = repository.reconcile(discovery([original])).catalog[0]!.project.id;
      if (evidence === "reserved") {
        repository.reconcile(discovery([original, project("/independent", changed.identityKey)]));
        repository.reconcile(discovery([original, project("/independent", "remote://example.test/renamed/independent")]));
      }
      const snapshot = discovery([changed], {
        complete: evidence !== "incomplete",
        observedKeys: evidence === "old-present" ? [original.identityKey, changed.identityKey] : [changed.identityKey],
      });
      const result = repository.reconcile(snapshot);
      assert.equal(result.catalog.find(item => item.project.rootPath === original.rootPath)?.project.id, owner);
      assert.ok(!result.excludedRootPaths.includes(original.rootPath));
      assert.equal(repository.requireStoredReference(original.identityKey), owner);
    } finally { database.close(); }
  }
});

test("changing a checkout to another location's remote cannot transfer its owner", () => {
  const { database, repository } = setup();
  try {
    const original = project();
    const other = project("/independent", "remote://example.test/independent/repo");
    const initial = repository.reconcile(discovery([original, other])).catalog;
    const firstId = initial.find(item => item.project.rootPath === "/repo")!.project.id;
    const otherId = initial.find(item => item.project.rootPath === "/independent")!.project.id;
    const result = repository.reconcile(discovery([project("/repo", other.identityKey)]));
    assert.equal(result.catalog[0]?.project.id, firstId);
    assert.notEqual(result.catalog[0]?.project.id, otherId);
    assert.equal(repository.requireStoredReference(otherId), otherId);
  } finally { database.close(); }
});

test("discovery order cannot move an owner to another checkout sharing its old remote", () => {
  for (const reverse of [false, true]) {
    const { database, repository } = setup();
    try {
      const original = project();
      const owner = repository.reconcile(discovery([original])).catalog[0]!.project.id;
      const candidates = [project("/elsewhere"), project("/repo", "remote://example.test/new/repo")];
      const result = repository.reconcile(discovery(reverse ? candidates.reverse() : candidates));
      assert.equal(result.catalog.length, 2);
      assert.equal(result.catalog.find(item => item.project.rootPath === "/repo")?.project.id, owner);
      assert.notEqual(result.catalog.find(item => item.project.rootPath === "/elsewhere")?.project.id, owner);
    } finally { database.close(); }
  }
});

test("serving reference resolution cannot admit unknown project ownership", () => {
  const { database, repository } = setup();
  try {
    for (const id of ["remote:/example.test/owner/repo", "remote://example.test/owner/missing"]) {
      assert.throws(() => repository.requireStoredReference(id), /project/i);
      assert.throws(() => repository.resolve(id), /project/i);
    }
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 0);
    const item = project();
    const owner = repository.reconcile(discovery([item], { aliases: [{ alias: "old/repo", identityKey: item.identityKey }] })).catalog[0]!.project.id;
    assert.equal(repository.requireStoredReference("old/repo"), owner);
    repository.reconcile(discovery([]));
    assert.equal(repository.requireStoredReference(owner), owner);
  } finally { database.close(); }
});

test("positive and negative icon results survive repeated catalogue reads and repository replacement", () => {
  const { database, repository } = setup();
  try {
    const item = project();
    const initial = repository.reconcile(discovery([item])).catalog[0]!;
    const projectId = initial.project.id;
    assert.equal(initial.checkedAt, null);
    const icon = { rootId: "repo", path: "public/favicon.png" };
    assert.equal(repository.settleIcon({ projectId, sourceKey: initial.sourceKey, checkedAt: 100, icon }), true);
    const replacement = new WorkbenchProjectRepository(database);
    const cached = replacement.reconcile(discovery([{ ...item, name: "renamed label" }])).catalog[0]!;
    assert.equal(cached.checkedAt, 100);
    assert.deepEqual(cached.project.icon, icon);
    assert.equal(replacement.settleIcon({ projectId, sourceKey: cached.sourceKey, checkedAt: 200, icon: null }), true);
    const absent = new WorkbenchProjectRepository(database).reconcile(discovery([item])).catalog[0]!;
    assert.equal(absent.checkedAt, 200);
    assert.equal(absent.project.icon, undefined);
  } finally { database.close(); }
});

test("a new checkout has a new owner and cannot receive an old checkout's icon result", () => {
  const { database, repository } = setup();
  try {
    const before = repository.reconcile(discovery([project()])).catalog[0]!;
    const projectId = before.project.id;
    const moved = repository.reconcile(discovery([project("/new-location")])).catalog[0]!;
    const icon = { rootId: "repo", path: "favicon.png" };
    assert.notEqual(moved.project.id, before.project.id);
    assert.equal(repository.settleIcon({ projectId, sourceKey: before.sourceKey, checkedAt: 300, icon }), false);
    assert.equal(repository.settleIcon({ projectId: moved.project.id, sourceKey: moved.sourceKey, checkedAt: 200, icon }), true);
    assert.equal(repository.settleIcon({ projectId: moved.project.id, sourceKey: moved.sourceKey, checkedAt: 100, icon: null }), false);
    assert.equal(repository.reconcile(discovery([project("/new-location")])).catalog[0]?.checkedAt, 200);
    assert.throws(() => repository.settleIcon({
      projectId: moved.project.id, sourceKey: moved.sourceKey, checkedAt: 400, icon: { rootId: "foreign", path: "favicon.png" },
    }), /root|FOREIGN KEY/i);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("missing projects retain their cache without remaining in the current catalogue", () => {
  const { database, repository } = setup();
  try {
    const item = project();
    const initial = repository.reconcile(discovery([item])).catalog[0]!;
    repository.settleIcon({ projectId: initial.project.id, sourceKey: initial.sourceKey, checkedAt: 100, icon: null });
    assert.deepEqual(repository.reconcile(discovery([])).catalog, []);
    assert.equal(new WorkbenchProjectRepository(database).reconcile(discovery([item])).catalog[0]?.checkedAt, 100);
  } finally { database.close(); }
});

test("the retained startup catalogue skips projects the last complete discovery missed until they are rediscovered", () => {
  const { database, repository } = setup();
  try {
    const kept = project("/kept", "remote://example.test/owner/kept");
    const gone = project("/gone", "remote://example.test/owner/gone");
    const retained = () => new WorkbenchProjectRepository(database).readRetained(["/"]).catalog.map(item => item.project.rootPath).sort();
    const goneId = repository.reconcile(discovery([kept, gone])).catalog.find(item => item.project.rootPath === "/gone")!.project.id;
    assert.deepEqual(retained(), ["/gone", "/kept"]);
    repository.reconcile(discovery([kept], { complete: false }));
    assert.deepEqual(retained(), ["/gone", "/kept"], "an incomplete scan is no evidence of absence");
    repository.reconcile(discovery([kept]));
    assert.deepEqual(retained(), ["/kept"]);
    const back = repository.reconcile(discovery([kept, gone])).catalog.find(item => item.project.rootPath === "/gone")!;
    assert.equal(back.project.id, goneId);
    assert.deepEqual(retained(), ["/gone", "/kept"]);
  } finally { database.close(); }
});

/** One thread with a tool aggregate in `projectId`, archived or not. */
function seedThread(database: Database.Database, projectId: string, threadId: string, archived: boolean, projectRoot = "/gone") {
  database.prepare("INSERT OR IGNORE INTO workbench_harnesses(id) VALUES ('codex')").run();
  database.prepare(`INSERT INTO workbench_threads
    (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES (?, ?, ?, 'thread', 1, 1, 1, 1)`).run(threadId, projectId, projectRoot);
  database.prepare(`INSERT INTO workbench_thread_states (thread_id, thread_kind, harness_id, title, activity_at, provider_observed)
    VALUES (?, 'topLevel', 'codex', 'thread', 1, 1)`).run(threadId);
  database.prepare("INSERT INTO workbench_top_level_thread_states (thread_id, thread_kind, archived) VALUES (?, 'topLevel', ?)")
    .run(threadId, archived ? 1 : 0);
  database.prepare(`INSERT INTO thread_tool_daily_aggregates (project_id, thread_id, day, tool_name, call_count, failure_count)
    VALUES (?, ?, 1, 'rg', 3, 1)`).run(projectId, threadId);
}

test("a project gone from disk across two complete scans moves its archived threads ownerless and is deleted", () => {
  const { database, repository } = setup(rootPath => rootPath !== "/gone");
  try {
    const kept = project("/kept", "remote://example.test/owner/kept");
    const gone = project("/gone", "remote://example.test/owner/gone");
    const goneId = repository.reconcile(discovery([kept, gone])).catalog.find(item => item.project.rootPath === "/gone")!.project.id;
    seedThread(database, goneId, "archived-thread", true);
    const exists = () => Boolean(database.prepare("SELECT 1 FROM workbench_projects WHERE id = ?").get(goneId));
    repository.reconcile(discovery([kept]));
    assert.ok(exists(), "a first miss only marks the project");
    repository.reconcile(discovery([kept]));
    assert.ok(!exists());
    assert.equal(database.prepare("SELECT COUNT(*) FROM workbench_project_roots WHERE project_id = ?").pluck().get(goneId), 0);
    assert.equal(database.prepare("SELECT project_id FROM workbench_threads WHERE id = 'archived-thread'").pluck().get(), REMOVED_PROJECTS_ID);
    assert.deepEqual(database.prepare("SELECT project_id, call_count FROM thread_tool_daily_aggregates").all(), [
      { project_id: REMOVED_PROJECTS_ID, call_count: 3 },
    ]);
    assert.deepEqual(new WorkbenchProjectRepository(database).readRetained(["/"]).catalog.map(item => item.project.rootPath), ["/kept"]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("a vanished project stays while it has an unarchived thread or a folder still on disk", () => {
  for (const guard of ["unarchived", "on disk"] as const) {
    const { database, repository } = setup(() => guard === "on disk");
    try {
      const goneId = repository.reconcile(discovery([project("/gone", "remote://example.test/owner/gone")])).catalog[0]!.project.id;
      if (guard === "unarchived") seedThread(database, goneId, "live-thread", false);
      repository.reconcile(discovery([]));
      repository.reconcile(discovery([]));
      assert.ok(database.prepare("SELECT 1 FROM workbench_projects WHERE id = ?").get(goneId), guard);
      assert.deepEqual(repository.readRetained(["/"]).catalog, [], `${guard} stays hidden`);
    } finally { database.close(); }
  }
});

test("a vanished project merges into its one present same-identity checkout", () => {
  const { database, repository } = setup(rootPath => rootPath !== "/old");
  try {
    const oldId = repository.reconcile(discovery([project("/old")])).catalog[0]!.project.id;
    seedThread(database, oldId, "live-thread", false, "/old");
    seedThread(database, oldId, "nested-thread", true, "/old/crates/core");
    const newId = repository.reconcile(discovery([project("/new")])).catalog[0]!.project.id;
    assert.notEqual(newId, oldId);
    const result = repository.reconcile(discovery([project("/new")]));
    assert.deepEqual(result.merges, [{ sourceId: oldId, targetId: newId, threadIds: ["live-thread", "nested-thread"] }]);
    assert.equal(database.prepare("SELECT 1 FROM workbench_projects WHERE id = ?").get(oldId), undefined);
    assert.deepEqual(database.prepare("SELECT id, project_id, project_root FROM workbench_threads ORDER BY id").all(), [
      { id: "live-thread", project_id: newId, project_root: "/new" },
      { id: "nested-thread", project_id: newId, project_root: "/new/crates/core" },
    ]);
    assert.deepEqual(database.prepare("SELECT DISTINCT project_id FROM thread_tool_daily_aggregates").pluck().all(), [newId]);
    assert.equal(repository.requireStoredReference(oldId), newId, "the merged id keeps resolving");
    assert.deepEqual(NativeLocationRelocations.read(database), [{ from: "/old", to: "/new" }], "provider sessions can follow");
    assert.deepEqual(result.catalog.map(item => item.project.id), [newId]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("an ambiguous vanished project stays hidden until the user merges it into a chosen checkout", () => {
  const { database, repository } = setup(rootPath => rootPath !== "/old");
  try {
    const oldId = repository.reconcile(discovery([project("/old")])).catalog[0]!.project.id;
    seedThread(database, oldId, "live-thread", false, "/old");
    const clones = [project("/first"), project("/second")];
    repository.reconcile(discovery(clones));
    const catalog = repository.reconcile(discovery(clones));
    assert.equal(catalog.merges, undefined);
    assert.deepEqual(repository.readInaccessible().map(item => [item.id, item.threadCount]), [[oldId, 1]]);
    const secondId = catalog.catalog.find(item => item.project.rootPath === "/second")!.project.id;
    assert.deepEqual(repository.merge(oldId, secondId).threadIds, ["live-thread"]);
    assert.deepEqual(database.prepare("SELECT project_id, project_root FROM workbench_threads").get(), { project_id: secondId, project_root: "/second" });
    assert.deepEqual(repository.readInaccessible(), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("merging refuses a project with a folder still on disk and targets that are not other present projects", () => {
  const { database, repository } = setup(() => true);
  try {
    const oldId = repository.reconcile(discovery([project("/old")])).catalog[0]!.project.id;
    seedThread(database, oldId, "live-thread", false, "/old");
    const newId = repository.reconcile(discovery([project("/new")])).catalog[0]!.project.id;
    repository.reconcile(discovery([project("/new")]));
    assert.throws(() => repository.merge(oldId, newId), /folders are all gone/u);
    assert.throws(() => repository.merge(newId, newId), /two different/u);
    assert.throws(() => repository.merge(oldId, "00000000-0000-4000-8000-000000000000"), /two different/u);
    assert.equal(database.prepare("SELECT project_id FROM workbench_threads").pluck().get(), oldId);
  } finally { database.close(); }
});

test("every local project reference column has a retirement and merge disposition", () => {
  const { database } = setup();
  try {
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all() as string[];
    const columns = tables.flatMap(table => (database.pragma(`table_info(${table})`) as Array<{ name: string }>)
      .filter(column => /(?:^|_)project_id$/u.test(column.name)).map(column => `${table}.${column.name}`));
    const covered = new Set(PROJECT_REFERENCES.map(reference => `${reference.table}.${reference.column}`));
    assert.deepEqual(columns.filter(column => !covered.has(column)), []);
  } finally { database.close(); }
});

test("returning to earlier roots does not admit an earlier generation's late icon result", () => {
  const { database, repository } = setup();
  try {
    const original = repository.reconcile(discovery([project("/a")])).catalog[0]!;
    repository.reconcile(discovery([project("/b")]));
    const returned = repository.reconcile(discovery([project("/a")])).catalog[0]!;
    assert.notEqual(returned.sourceKey, original.sourceKey);
    assert.equal(repository.settleIcon({
      projectId: original.project.id, sourceKey: original.sourceKey, checkedAt: 500, icon: { rootId: "repo", path: "old/favicon.png" },
    }), false);
    assert.equal(returned.checkedAt, null);
  } finally { database.close(); }
});

test("equivalent workspace descriptions preserve the current binding or choose a stable replacement", () => {
  const { database, repository } = setup();
  try {
    const workspace = (workspacePath: string): WorkbenchProjectCandidate => ({
      ...project(), identityKey: ProjectIdentityKeySchema.parse("workspace://members"), kind: "workspace",
      workspacePath, relativePath: workspacePath,
    });
    const a = workspace("/a.code-workspace");
    const b = workspace("/b.code-workspace");
    const initial = repository.reconcile(discovery([b])).catalog[0]!;
    repository.settleIcon({ projectId: initial.project.id, sourceKey: initial.sourceKey, checkedAt: 100, icon: null });
    const retained = repository.reconcile(discovery([a, b])).catalog;
    assert.equal(retained.length, 1);
    assert.equal(retained[0]!.project.workspacePath, b.workspacePath);
    assert.equal(retained[0]!.checkedAt, 100);
    assert.equal(repository.reconcile(discovery([b, a])).catalog[0]!.project.workspacePath, b.workspacePath);
    assert.equal(repository.reconcile(discovery([a])).catalog[0]!.project.workspacePath, a.workspacePath);
    const fresh = setup();
    try { assert.equal(fresh.repository.reconcile(discovery([b, a])).catalog[0]!.project.workspacePath, a.workspacePath); }
    finally { fresh.database.close(); }
    const clones = repository.reconcile(discovery([project("/a"), project("/b")])).catalog;
    assert.equal(clones.length, 2);
    assert.notEqual(clones[0]!.project.id, clones[1]!.project.id);
  } finally { database.close(); }
});

test("workspace member remote changes retain ownership but member-set changes do not", () => {
  const { database, repository } = setup();
  try {
    const workspace = (key: string, roots: WorkbenchProjectCandidate["roots"]): WorkbenchProjectCandidate => ({
      ...project(), identityKey: ProjectIdentityKeySchema.parse(key), kind: "workspace", workspacePath: "/workspace.code-workspace", roots,
    });
    const original = workspace("workspace://before", project().roots);
    const snapshot = (candidate: WorkbenchProjectCandidate) => discovery([candidate], {
      aliases: [{ alias: "workspace.code-workspace", identityKey: candidate.identityKey }],
    });
    const owner = repository.reconcile(snapshot(original)).catalog[0]!.project.id;
    const changed = workspace("workspace://after", project("/repo", "remote://example.test/new/repo").roots);
    assert.equal(repository.reconcile(snapshot(changed)).catalog[0]!.project.id, owner);
    const different = workspace("workspace://different", [...changed.roots, { ...project("/second", "remote://example.test/second").roots[0]!, id: "second", isPrimary: false }]);
    assert.notEqual(repository.reconcile(snapshot(different)).catalog[0]!.project.id, owner);
    const repeated = repository.reconcile(snapshot(different)).catalog[0]!.project.id;
    assert.notEqual(repeated, owner);
    assert.equal(repository.resolve("workspace.code-workspace"), owner);
  } finally { database.close(); }
});
