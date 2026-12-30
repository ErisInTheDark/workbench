/* No production exports. Tests encrypted store reads, writes, shared-root and main-checkout cwd reads and identity changes through real SQLite rows. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchProjectStoreRepository from "../database/store/WorkbenchProjectStoreRepository";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import type { ResolvedProject } from "../lib/project";
import WorkbenchProjectStore from "./WorkbenchProjectStore";

function fixture(context: TestContext) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(() => database.close());
  for (const id of [testProjectIds.project, testProjectIds.other]) database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(id);
  const repository = new WorkbenchProjectStoreRepository(database);
  const project = { id: testProjectIds.project, kind: "git", root: "/synthetic/project", rootPath: "/synthetic/project", roots: [] } as ResolvedProject;
  // A workspace including the checkout ties with it on the cwd's deepest root.
  const workspace = { id: testProjectIds.other, kind: "workspace", root: "/synthetic/project", rootPath: "/synthetic/project", roots: [] } as ResolvedProject;
  const identity = { device: "device-a", read: async () => identity.device };
  const create = () => new WorkbenchProjectStore({
    execute: async command => repository.execute(command),
    readDeviceIdentity: () => identity.read(),
    resolveProjectById: async projectId => projectId === workspace.id ? workspace : project,
    resolveProjectFromCwd: async () => ({ project, sharedRootProjectIds: [workspace.id] }),
    resolveMainCheckout: async () => null,
    user: () => "synthetic-user",
  });
  return { database, project, workspace, identity, create };
}

test("settings and CLI paths share encrypted values without storing plaintext", async context => {
  const { database, create } = fixture(context);
  const store = create();
  await store.update({ projectId: testProjectIds.project, upserts: [{ key: "TOKEN", value: "s3cret\nline" }, { key: "GONE", value: "x" }], removals: [] });
  await store.update({ projectId: testProjectIds.project, upserts: [], removals: ["GONE"] });
  assert.equal(await store.setFromCwd("/synthetic/project/sub", "OTHER", "two"), testProjectIds.project);
  assert.deepEqual(await store.read(testProjectIds.project), { entries: [{ key: "OTHER", value: "two" }, { key: "TOKEN", value: "s3cret\nline" }] });
  assert.deepEqual(await store.getFromCwd("/synthetic/project", "TOKEN"), { value: "s3cret\nline" });
  const stored = database.prepare("SELECT ciphertext FROM workbench_project_store_entries").all() as { ciphertext: Buffer }[];
  assert.ok(stored.every(row => !row.ciphertext.toString("utf8").includes("s3cret")));
});

test("cwd reads fall back to projects sharing the root, preferring the cwd's own project", async context => {
  const { create, workspace } = fixture(context);
  const store = create();
  await store.update({ projectId: workspace.id, upserts: [{ key: "TOKEN", value: "from-workspace" }, { key: "BOTH", value: "workspace" }], removals: [] });
  await store.update({ projectId: testProjectIds.project, upserts: [{ key: "BOTH", value: "checkout" }], removals: [] });
  assert.deepEqual(await store.getFromCwd("/synthetic/project/sub", "TOKEN"), { value: "from-workspace" });
  assert.deepEqual(await store.getFromCwd("/synthetic/project/sub", "BOTH"), { value: "checkout" });
  assert.deepEqual(await store.getFromCwd("/synthetic/project/sub", "MISSING"), { value: null, projectIds: [testProjectIds.project, workspace.id] });
});

test("a linked worktree reads its main checkout's values after its own, and lists the keys stored there", async context => {
  const { database, project } = fixture(context);
  database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.first);
  const worktree = { ...project, id: testProjectIds.first, root: "/synthetic/project+lab", rootPath: "/synthetic/project+lab" } as ResolvedProject;
  const store = new WorkbenchProjectStore({
    execute: async command => new WorkbenchProjectStoreRepository(database).execute(command),
    readDeviceIdentity: async () => "device-a",
    resolveProjectById: async projectId => projectId === worktree.id ? worktree : project,
    resolveProjectFromCwd: async () => ({ project: worktree }),
    resolveMainCheckout: async candidate => candidate.id === worktree.id ? project : null,
    user: () => "synthetic-user",
  });
  await store.update({ projectId: project.id, upserts: [{ key: "TOKEN", value: "main" }, { key: "BOTH", value: "main" }], removals: [] });
  await store.update({ projectId: worktree.id, upserts: [{ key: "BOTH", value: "worktree" }], removals: [] });
  assert.deepEqual(await store.getFromCwd("/synthetic/project+lab", "TOKEN"), { value: "main" });
  assert.deepEqual(await store.getFromCwd("/synthetic/project+lab", "BOTH"), { value: "worktree" });
  assert.deepEqual(await store.getFromCwd("/synthetic/project+lab", "MISSING"), { value: null, projectIds: [worktree.id, project.id] });
  assert.deepEqual(await store.read(worktree.id), {
    entries: [{ key: "BOTH", value: "worktree" }], inherited: { rootPath: project.rootPath, keys: ["BOTH", "TOKEN"] },
  });
  assert.deepEqual(await store.read(project.id), { entries: [{ key: "BOTH", value: "main" }, { key: "TOKEN", value: "main" }] });
});

test("values become unreadable rather than failing reads when the device changes", async context => {
  const { identity, create } = fixture(context);
  await create().update({ projectId: testProjectIds.project, upserts: [{ key: "TOKEN", value: "v" }], removals: [] });
  identity.device = "device-b";
  const moved = create();
  assert.deepEqual(await moved.read(testProjectIds.project), { entries: [{ key: "TOKEN", unreadable: true }] });
  await assert.rejects(moved.getFromCwd("/synthetic/project", "TOKEN"), /cannot be decrypted/);
});

test("an unreadable device identity fails clearly and is retried later", async context => {
  const { identity, create } = fixture(context);
  let attempts = 0;
  identity.read = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("no machine id");
    return "device-a";
  };
  const store = create();
  await assert.rejects(store.read(testProjectIds.project), /no machine id/);
  assert.deepEqual(await store.read(testProjectIds.project), { entries: [] });
});
