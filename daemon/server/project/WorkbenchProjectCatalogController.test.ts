/*
 * Exports:
 * - No production exports; Node tests cover project icon assets, catalog caching, coalescing, watcher invalidation, soft TTL refresh, CWD resolution, retry, and disposal.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type http from "node:http";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchProjectRepository from "../database/project/WorkbenchProjectRepository";

import type { ResolvedProject } from "../lib/project";
import type { WorkbenchProjectOption } from "workbench-shared/types";
import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import WorkbenchProjectCatalogController from "./WorkbenchProjectCatalogController";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import type { WorkbenchProjectCacheRecord, WorkbenchProjectDiscovery, WorkbenchProjectPersistence, WorkbenchProjectStartup } from "../database/project/workbench-project-persistence";

function discoveryForProjects(projects: WorkbenchProjectOption[], excludedRootPaths: string[] = []): WorkbenchProjectDiscovery {
  const data = projects.map(({ id: _id, ...project }) => {
    const identityKey = fixtureIdentitySchemas.ProjectIdentityKeySchema.parse(`local://${project.rootPath}`);
    return { ...project, identityKey, roots: project.roots.map(root => ({ ...root, identityKey })) };
  });
  return { data, aliases: [], excludedRootPaths, rootPath: "C:/projects", complete: true, observedKeys: data.map(item => item.identityKey) };
}

function reconciledProjects(catalog: WorkbenchProjectCacheRecord[], excludedRootPaths: string[] = []): WorkbenchProjectStartup {
  return { catalog, aliases: [], excludedRootPaths, rootPath: "C:/projects" };
}

test("cold startup publishes retained identities without waiting for filesystem discovery", async context => {
  const project = createProject("retained", "C:/projects/retained");
  const identityKey = fixtureIdentitySchemas.ProjectIdentityKeySchema.parse("local://C:/projects/retained");
  const retained = reconciledProjects([{ project, identityKey, rootIdentityKeys: [identityKey],
    sourceKey: "retained", checkedAt: null }]);
  const scan = deferred<WorkbenchProjectDiscovery>();
  const current = deferred<void>();
  let scans = 0;
  const controller = new WorkbenchProjectCatalogController({
    persistence: {
      readRetainedProjectCatalog: async () => retained,
      reconcileProjectCatalog: async () => retained,
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => { scans++; return scan.promise; },
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  context.after(async () => { scan.resolve(discoveryForProjects([project])); await controller.dispose(); });
  await controller.start();
  assert.equal(controller.getFacts().phase, "stale");
  assert.equal(controller.getFacts().locations?.data[0]?.project.id, project.id);
  const stop = controller.subscribe(() => { if (controller.getFacts().phase === "current") current.resolve(); });
  context.after(stop);
  scan.resolve(discoveryForProjects([project]));
  await current.promise;
  assert.equal(scans, 1);
});

test("catalogue admission and reopening publish one owner across remote changes", async () => {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  let owner: string | undefined;
  try {
    for (const address of ["remote://example.test/old/repo", "remote://example.test/new/repo", "remote://example.test/old/repo"]) {
      const repository = new WorkbenchProjectRepository(database);
      const discovery = discoveryForProjects([createProject("fixture", "C:/projects/repo")]);
      const identityKey = fixtureIdentitySchemas.ProjectIdentityKeySchema.parse(address);
      discovery.data[0].identityKey = identityKey;
      discovery.data[0].roots[0].identityKey = identityKey;
      discovery.observedKeys = [identityKey];
      const controller = new WorkbenchProjectCatalogController({
        persistence: {
          readRetainedProjectCatalog: async roots => repository.readRetained(roots),
          reconcileProjectCatalog: async value => repository.reconcile(value),
          readProjectAliases: async () => repository.readAliases(),
          resolveProjectIdentity: async value => repository.resolve(value),
          settleProjectIcon: async value => repository.settleIcon(value),
        },
        discoverProjectIdentities: async () => discovery,
        createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
      });
      try {
        await controller.ensureLoaded();
        const snapshot = controller.getCurrentSnapshot();
        const locations = await controller.readLocations();
        assert.equal(locations.data[0]?.identityKey, identityKey);
        assert.equal(locations.data[0]?.project.id, snapshot.data[0]?.id);
        owner ??= snapshot.data[0].id;
        assert.equal(snapshot.data[0].id, owner);
        assert.equal(snapshot.aliases?.find(alias => alias.alias === address)?.projectId, owner);
      } finally { await controller.dispose(); }
    }
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 1);
  } finally { database.close(); }
});

test("location reads wait for one coalesced repair of an incomplete cached catalogue", async () => {
  const project = createProject("local://C:/projects/ready", "C:/projects/ready");
  const identityKey = fixtureIdentitySchemas.ProjectIdentityKeySchema.parse("local://C:/projects/ready");
  const incomplete: WorkbenchProjectCacheRecord = { project, sourceKey: "ready", checkedAt: null };
  const complete: WorkbenchProjectCacheRecord = {
    ...incomplete, identityKey, rootIdentityKeys: [identityKey],
  };
  let scans = 0;
  const controller = new WorkbenchProjectCatalogController({
    initialProjects: reconciledProjects([incomplete]),
    persistence: {
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      reconcileProjectCatalog: async () => reconciledProjects([complete]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => {
      scans++;
      return discoveryForProjects([project]);
    },
  });
  try {
    assert.equal((await controller.readCatalog()).data[0]?.id, project.id);
    const [first, second] = await Promise.all([controller.readLocations(), controller.readLocations()]);
    assert.equal(first.data[0]?.identityKey, identityKey);
    assert.deepEqual(second, first);
    assert.equal(scans, 1);
  } finally {
    await controller.dispose();
  }
});

test("saving roots validates the whole list and replaces watchers without partial writes", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-discovery-roots-");
  const root = temporary.path;
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await fs.mkdir(first);
  await fs.mkdir(second);
  let persisted: string[] = [];
  let failWrite = false;
  const watchers: FakeWatcher[] = [];
  const scans: string[][] = [];
  const controller = new WorkbenchProjectCatalogController({
    settings: {
      readProjectDiscoveryRoots: async () => persisted,
      replaceProjectDiscoveryRoots: async roots => {
        if (failWrite) throw new Error("database rejected replacement");
        persisted = [...roots];
      },
    },
    persistence: {
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      reconcileProjectCatalog: async () => reconciledProjects([]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async value => fixtureIdentitySchemas.ProjectIdSchema.parse(value),
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async roots => {
      scans.push([...roots]);
      return discoveryForProjects([]);
    },
    createWatcher: (path, listener, recursive) => {
      const watcher = new FakeWatcher(path, listener, recursive);
      watchers.push(watcher);
      return watcher;
    },
  });
  try {
    await controller.ensureLoaded();
    assert.deepEqual(scans, [[]]);
    const invalid = await controller.updateDiscoverySettings([first, path.join(root, "missing")]);
    assert.deepEqual(invalid, { accepted: false, issues: [{ index: 1, reason: "missing" }] });
    assert.deepEqual(persisted, []);
    const saved = await controller.updateDiscoverySettings([first, second]);
    assert.equal(saved.accepted, true);
    assert.deepEqual(persisted, [first, second]);
    assert.deepEqual(scans.at(-1), [first, second]);
    assert.equal(watchers.filter(watcher => !watcher.closed).length, 2);
    const duplicate = await controller.updateDiscoverySettings([first, first]);
    assert.deepEqual(duplicate, { accepted: false, issues: [{ index: 1, reason: "duplicate" }] });
    assert.deepEqual(persisted, [first, second]);
    failWrite = true;
    await assert.rejects(controller.updateDiscoverySettings([second]), /database rejected replacement/u);
    assert.deepEqual(persisted, [first, second]);
    assert.equal(watchers.filter(watcher => !watcher.closed).length, 2);
    failWrite = false;
    await controller.updateDiscoverySettings([]);
    assert.deepEqual(persisted, []);
    assert.ok(watchers.every(watcher => watcher.closed));
    assert.deepEqual(scans.at(-1), []);
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});

test("saving an empty list fences an older in-flight project scan", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-discovery-fence-");
  const root = temporary.path;
  const gate = deferred<WorkbenchProjectDiscovery>();
  const oldProject = createProject("old", root);
  let persisted = [root];
  let scans = 0;
  const controller = new WorkbenchProjectCatalogController({
    settings: {
      readProjectDiscoveryRoots: async () => persisted,
      replaceProjectDiscoveryRoots: async roots => { persisted = [...roots]; },
    },
    persistence: {
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      reconcileProjectCatalog: async discovery => reconciledProjects(discovery.data.map(project => ({
        project: { ...project, id: fixtureIdentitySchemas.ProjectIdSchema.parse(project.name), roots: project.roots.map(({ identityKey: _key, ...item }) => item) },
        sourceKey: project.rootPath, checkedAt: null,
      }))),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async value => fixtureIdentitySchemas.ProjectIdSchema.parse(value),
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async roots => {
      scans += 1;
      return roots.length ? await gate.promise : discoveryForProjects([]);
    },
    createWatcher: (folder, listener, recursive) => new FakeWatcher(folder, listener, recursive),
  });
  try {
    const oldRead = controller.readCatalog();
    const saving = controller.updateDiscoverySettings([]);
    gate.resolve(discoveryForProjects([oldProject]));
    await assert.rejects(oldRead);
    assert.deepEqual(await saving, { accepted: true, paths: [] });
    assert.deepEqual(controller.getCurrentSnapshot().data, []);
    assert.deepEqual(persisted, []);
    assert.equal(scans, 2);
  } finally {
    gate.resolve(discoveryForProjects([]));
    await controller.dispose();
    await temporary.dispose();
  }
});

test("prepared startup waits for parent readiness and warm replacement retains icon freshness without discovery", async () => {
  const project = createProject("local://C:/projects/ready", "C:/projects/ready");
  const initial = { catalog: [{ project, sourceKey: "ready", checkedAt: 100 }], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" };
  let ready = false;
  let scans = 0;
  const options = {
    now: () => 101,
    persistence: {
      readRetainedProjectCatalog: async () => initial,
      reconcileProjectCatalog: async () => { throw new Error("Startup must use prepared discovery."); },
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => { throw new Error("Startup must not repeat discovery."); },
    discoverIcon: async () => { scans += 1; return null; },
    createWatcher: (root: string, listener: (event: string, filename: string | Buffer | null) => void, recursive: boolean) => new FakeWatcher(root, listener, recursive),
  };
  const controller = new WorkbenchProjectCatalogController({
    ...options,
    initialProjects: () => {
      assert.equal(ready, true, "constructor must not read a parent that has not started");
      return initial;
    },
  });
  let replacement: WorkbenchProjectCatalogController | undefined;
  try {
    ready = true;
    await controller.ensureLoaded();
    assert.deepEqual(controller.getCurrentSnapshot().data, [project]);
    replacement = new WorkbenchProjectCatalogController({ ...options, initialProjects: controller.captureReloadState() });
    await replacement.ensureLoaded();
    await replacement.observeProjectIcon(project.id);
    assert.equal(scans, 0);
  } finally {
    await controller.dispose();
    await replacement?.dispose();
  }
});

test("icon observations keep stale data, coalesce work, and retain successful absence without eviction", async () => {
  let now = 600_000;
  const project = createProject("local://C:/projects/icon", "C:/projects/icon");
  project.icon = { rootId: project.roots[0].id, path: "old.png" };
  let record: WorkbenchProjectCacheRecord = { project, checkedAt: 0, sourceKey: "first" };
  const scan = deferred<null>();
  let scans = 0;
  const persistence: WorkbenchProjectPersistence = {
    readRetainedProjectCatalog: async () => reconciledProjects([record]),
    reconcileProjectCatalog: async () => reconciledProjects([record]),
    readProjectAliases: async () => [],
    resolveProjectIdentity: async () => project.id,
    settleProjectIcon: async settlement => {
      const { icon: _old, ...metadata } = record.project;
      record = { project: { ...metadata, ...(settlement.icon ? { icon: settlement.icon } : {}) }, checkedAt: settlement.checkedAt, sourceKey: record.sourceKey };
      return true;
    },
  };
  const controller = new WorkbenchProjectCatalogController({
    persistence,
    initialProjects: { catalog: [record], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" },
    now: () => now,
    discoverProjectIdentities: async () => discoveryForProjects([project]),
    discoverIcon: () => { scans += 1; return scan.promise; },
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  try {
    await controller.ensureLoaded();
    assert.equal(scans, 0);
    const first = controller.observeProjectIcon(project.id);
    assert.equal(controller.observeProjectIcon(project.id), first);
    assert.deepEqual((await controller.readCatalog()).data[0].icon, project.icon);
    scan.resolve(null);
    await first;
    assert.equal(controller.getCurrentSnapshot().data[0].icon, undefined);
    await controller.observeProjectIcon(project.id);
    assert.equal(scans, 1);
    now += 30 * 60_000;
    assert.equal(controller.getCurrentSnapshot().data[0].icon, undefined);
    assert.equal(scans, 1);
  } finally {
    scan.resolve(null);
    await controller.dispose();
  }
});

test("catalogue publication discovers never-checked icons without tree observation and sweeps each source once", async context => {
  const failing = createProject("local://C:/projects/failing", "C:/projects/failing");
  const iconic = createProject("local://C:/projects/iconic", "C:/projects/iconic");
  const records: WorkbenchProjectCacheRecord[] = [failing, iconic].map(project => {
    const identityKey = fixtureIdentitySchemas.ProjectIdentityKeySchema.parse(`local://${project.rootPath}`);
    return { project, identityKey, rootIdentityKeys: [identityKey], sourceKey: project.name, checkedAt: null };
  });
  const scans: string[] = [];
  const errors: string[] = [];
  const controller = new WorkbenchProjectCatalogController({
    persistence: {
      readRetainedProjectCatalog: async () => reconciledProjects(records),
      reconcileProjectCatalog: async () => reconciledProjects(records),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => iconic.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => discoveryForProjects([failing, iconic]),
    discoverIcon: async roots => {
      scans.push(roots[0].rootPath);
      if (roots[0].rootPath === failing.rootPath) throw new Error("icon scan failed");
      return { rootId: iconic.roots[0].id, path: "favicon.png" };
    },
    log: entry => errors.push(String(entry.error ?? entry.detail ?? "")),
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  let publications = 0;
  let wasCurrent = false;
  const current = [deferred<void>(), deferred<void>()];
  const iconPublished = deferred<void>();
  const stop = controller.subscribe(() => {
    const facts = controller.getFacts();
    if (facts.phase === "current" && !wasCurrent) current[publications++]?.resolve();
    wasCurrent = facts.phase === "current";
    if (facts.catalogue?.data.find(project => project.id === iconic.id)?.icon) iconPublished.resolve();
  });
  context.after(async () => { stop(); await controller.dispose(); });
  await current[0].promise;
  assert.deepEqual(scans, [failing.rootPath]);
  await iconPublished.promise;
  controller.invalidate();
  await current[1].promise;
  await controller.dispose();
  assert.deepEqual(scans, [failing.rootPath, iconic.rootPath]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /icon scan failed/u);
});

test("every disposal caller waits for icon settlement and unexpected settlement failure stays visible", async () => {
  const project = createProject("local://C:/projects/icon", "C:/projects/icon");
  const settlement = deferred<boolean>();
  const entered = deferred<void>();
  const errors: string[] = [];
  const controller = new WorkbenchProjectCatalogController({
    initialProjects: { catalog: [{ project, sourceKey: "first", checkedAt: null }], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" },
    persistence: {
      reconcileProjectCatalog: async () => reconciledProjects([]),
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: () => { entered.resolve(); return settlement.promise; },
    },
    discoverIcon: async () => null,
    log: entry => errors.push(String(entry.error ?? entry.detail ?? "")),
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  const work = controller.observeProjectIcon(project.id);
  await entered.promise;
  const first = controller.dispose();
  let secondFinished = false;
  const second = controller.dispose().then(() => { secondFinished = true; });
  await Promise.resolve();
  assert.equal(secondFinished, false);
  settlement.reject(new Error("database settlement failed"));
  await Promise.all([first, second, work]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /database settlement failed/u);
});

test("structural refresh cannot replace a newer settled icon with its earlier database snapshot", async () => {
  const project = createProject("local://C:/projects/icon", "C:/projects/icon");
  const record: WorkbenchProjectCacheRecord = { project, sourceKey: "same-roots", checkedAt: null };
  const aliases = deferred<[]>();
  const reconciled = deferred<void>();
  const controller = new WorkbenchProjectCatalogController({
    initialProjects: { catalog: [record], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" },
    persistence: {
      reconcileProjectCatalog: async () => { reconciled.resolve(); await aliases.promise; return reconciledProjects([record]); },
      readRetainedProjectCatalog: async () => reconciledProjects([record]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => discoveryForProjects([project]),
    discoverIcon: async () => ({ rootId: project.roots[0].id, path: "fresh.png" }),
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  try {
    controller.invalidate();
    await controller.readCatalog();
    await reconciled.promise;
    await controller.observeProjectIcon(project.id);
    aliases.resolve([]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(controller.getCurrentSnapshot().data[0].icon?.path, "fresh.png");
  } finally {
    aliases.resolve([]);
    await controller.dispose();
  }
});

test("invalidated structural discovery cannot reconcile stale roots into durable storage", async () => {
  const project = createProject("local://C:/projects/icon", "C:/projects/icon");
  const discovery = deferred<WorkbenchProjectDiscovery>();
  let reconciliations = 0;
  const controller = new WorkbenchProjectCatalogController({
    initialProjects: { catalog: [{ project, sourceKey: "current", checkedAt: null }], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" },
    persistence: {
      reconcileProjectCatalog: async () => { reconciliations += 1; return reconciledProjects([]); },
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: () => discovery.promise,
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  try {
    controller.invalidate();
    await controller.readCatalog();
    controller.invalidate();
    discovery.resolve(discoveryForProjects([]));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reconciliations, 0);
    assert.equal(controller.getCurrentSnapshot().data[0].id, project.id);
  } finally {
    discovery.resolve(discoveryForProjects([]));
    await controller.dispose();
  }
});

test("first catalogue load retries a watcher-invalidated scan before publishing", async () => {
  const firstScan = deferred<WorkbenchProjectDiscovery>();
  const project = createProject("local://C:/projects/current", "C:/projects/current");
  const current = discoveryForProjects([project]);
  let scans = 0;
  let reconciliations = 0;
  const controller = new WorkbenchProjectCatalogController({
    persistence: {
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      reconcileProjectCatalog: async () => {
        reconciliations += 1;
        return reconciledProjects([{ project, sourceKey: "current", checkedAt: null }]);
      },
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => ++scans === 1 ? await firstScan.promise : current,
  });
  try {
    const loading = controller.ensureLoaded();
    controller.invalidate();
    firstScan.resolve(discoveryForProjects([]));
    await loading;
    assert.equal(scans, 2);
    assert.equal(reconciliations, 1);
    assert.equal(controller.getCurrentSnapshot().data[0]?.rootPath, "C:/projects/current");
  } finally {
    firstScan.resolve(discoveryForProjects([]));
    await controller.dispose();
  }
});

test("reload rejects a prepared project outside the saved discovery roots", async () => {
  const project = createProject("local://C:/projects/stale", "C:/projects/stale");
  let scans = 0;
  const controller = new WorkbenchProjectCatalogController({
    initialProjects: {
      catalog: [{ project, sourceKey: "stale", checkedAt: null }],
      aliases: [],
      discoveryRoots: [],
      excludedRootPaths: [],
      rootPath: "C:/projects",
    },
    settings: {
      readProjectDiscoveryRoots: async () => [],
      replaceProjectDiscoveryRoots: async () => undefined,
    },
    persistence: {
      reconcileProjectCatalog: async () => reconciledProjects([]),
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async roots => {
      scans += 1;
      assert.deepEqual(roots, []);
      return discoveryForProjects([]);
    },
  });
  try {
    await controller.ensureLoaded();
    assert.equal(scans, 1);
    assert.deepEqual(controller.getCurrentSnapshot().data, []);
  } finally { await controller.dispose(); }
});

test("changed exclusion evidence retires cached CWD authority even when selectable projects stay the same", async () => {
  const project = createProject("local://C:/projects/parent", "C:/projects/parent");
  const record = { project, sourceKey: "roots", checkedAt: null };
  const excluded = "C:/projects/parent/nested";
  let now = 0;
  let resolverCalls = 0;
  const controller = new WorkbenchProjectCatalogController({
    initialProjects: { catalog: [record], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" },
    now: () => now,
    persistence: {
      reconcileProjectCatalog: async () => reconciledProjects([record], [excluded]),
      readRetainedProjectCatalog: async () => reconciledProjects([record]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async () => project.id,
      settleProjectIcon: async () => true,
    },
    discoverProjectIdentities: async () => discoveryForProjects([project], [excluded]),
    resolveProjectFromCatalog: async (projects, cwd, options) => {
      resolverCalls += 1;
      if (options?.excludedRootPaths?.includes(excluded)) throw new Error("Excluded checkout.");
      return resolveFromCatalog(projects, cwd, options);
    },
    createWatcher: (root, listener, recursive) => new FakeWatcher(root, listener, recursive),
  });
  try {
    await controller.resolveAgentEndpointProjectFromCwd(excluded);
    now = 20_000;
    await controller.readCatalog();
    await new Promise<void>(resolve => setImmediate(resolve));
    await assert.rejects(controller.resolveAgentEndpointProjectFromCwd(excluded), /Excluded checkout/u);
    assert.ok(resolverCalls > 1);
  } finally { await controller.dispose(); }
});

class FakeWatcher {
  closed = false;
  private errorListener: () => void = () => {};

  constructor(
    readonly rootPath: string,
    private readonly changeListener: (eventType: string, filename: string | Buffer | null) => void,
    readonly recursive: boolean,
  ) {}

  close() { this.closed = true; }
  emitChange(eventType: string, filename: string) { this.changeListener(eventType, filename); }
  emitError() { this.errorListener(); }
  on(_event: "error", listener: () => void) {
    this.errorListener = listener;
    return this;
  }
}

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject, resolve };
}

function createProject(id: string, rootPath = `C:/projects/${id}`): WorkbenchProjectOption {
  return {
    id: fixtureIdentitySchemas.ProjectIdSchema.parse(id),
    kind: "git",
    lastCommitTimeMs: null,
    name: id,
    relativePath: id,
    rootPath,
    roots: [{ id, isPrimary: true, name: id, relativePath: id, rootPath }],
  };
}

function catalogFixture(read: () => Promise<WorkbenchProjectOption[]>) {
  let projects: WorkbenchProjectOption[] = [];
  return {
    discoverProjectIdentities: async () => {
      projects = await read();
      return discoveryForProjects(projects);
    },
    persistence: {
      reconcileProjectCatalog: async () => reconciledProjects(projects.map(project => ({ project, sourceKey: project.rootPath, checkedAt: null }))),
      readRetainedProjectCatalog: async () => reconciledProjects([]),
      readProjectAliases: async () => [],
      resolveProjectIdentity: async projectId => fixtureIdentitySchemas.ProjectIdSchema.parse(projectId),
      settleProjectIcon: async () => true,
    } satisfies WorkbenchProjectPersistence,
  };
}

test("replacement catalog serves its retained snapshot while discovery is pending", async () => {
  const discovery = deferred<WorkbenchProjectOption[]>();
  const project = createProject("retained");
  const initialSnapshot = { data: [project], aliases: [], rootPath: "C:/projects" };
  const options = {
    initialProjects: { catalog: [{ project, sourceKey: "retained", checkedAt: null }], aliases: [], excludedRootPaths: [], rootPath: "C:/projects" },
    now: () => 1,
    ...catalogFixture(() => discovery.promise),
    createWatcher: (root: string, listener: (event: string, filename: string | Buffer | null) => void, recursive: boolean) => (
      new FakeWatcher(root, listener, recursive)
    ),
  };
  const controller = new WorkbenchProjectCatalogController(options);
  try {
    assert.deepEqual(controller.getCurrentSnapshot(), initialSnapshot);
    await controller.ensureLoaded();
    controller.invalidate();
    assert.deepEqual(await controller.readCatalog(), initialSnapshot);
  } finally {
    discovery.resolve([createProject("fresh")]);
    await controller.dispose();
  }
});

function createIconResponse() {
  let body = new Uint8Array();
  let headers: Record<string, string | number> = {};
  let statusCode = 200;
  const response = {
    end(value: string | Uint8Array = "") {
      body = typeof value === "string" ? Buffer.from(value) : new Uint8Array(value);
    },
    writeHead(nextStatusCode: number, nextHeaders: Record<string, string | number>) {
      statusCode = nextStatusCode;
      headers = nextHeaders;
    },
  } as unknown as http.ServerResponse;
  return {
    response,
    get body() { return body; },
    get headers() { return headers; },
    get statusCode() { return statusCode; },
  };
}

function iconRequest(projectId: string) {
  return {
    headers: {},
    method: "GET",
    url: `/daemon/project-icons/${encodeURIComponent(projectId)}`,
  } as http.IncomingMessage;
}

function resolveFromCatalog(
  projects: readonly WorkbenchProjectOption[],
  cwd: string | null | undefined,
  { endpointName = "Agent endpoint" }: { endpointName?: string } = {},
): Promise<AgentEndpointProjectResolution> {
  const project = projects.find((candidate) => cwd?.replace(/\\/gu, "/").startsWith(candidate.rootPath));
  if (!project || !cwd) throw new Error(`${endpointName} cwd is unknown.`);
  const resolvedProject: ResolvedProject = {
    id: project.id,
    kind: project.kind,
    root: project.rootPath,
    rootPath: project.rootPath,
    roots: project.roots.map((root) => ({ id: root.id, name: root.name, root: root.rootPath, rootPath: root.rootPath })),
  };
  return Promise.resolve({ cwd, project: resolvedProject, root: resolvedProject.roots[0] });
}

function resolveProjectByIdFromCatalog(
  projects: readonly WorkbenchProjectOption[],
  projectId?: string | null,
): Promise<ResolvedProject> {
  const project = projects.find((candidate) => candidate.id === (projectId ?? projects[0]?.id));
  if (!project) throw new Error("Unknown project.");
  return Promise.resolve({
    id: project.id,
    kind: project.kind,
    root: project.rootPath,
    rootPath: project.rootPath,
    roots: project.roots.map((root) => ({ id: root.id, name: root.name, root: root.rootPath, rootPath: root.rootPath })),
  });
}

function createResponse() {
  let body = "";
  let cacheState = "";
  const response = {
    end(value: string) { body = value; },
    writeHead(_statusCode: number, headers: Record<string, string | number>) {
      cacheState = String(headers["X-Workbench-Snapshot-Cache"] ?? "");
    },
  } as unknown as http.ServerResponse;
  return { response, get body() { return body; }, get cacheState() { return cacheState; } };
}

function createHarness() {
  let discoveryReads = 0;
  let resolutionReads = 0;
  let now = 1_000;
  let projects = [createProject("alpha")];
  let readProjects = async () => projects;
  let resolveProjects = resolveFromCatalog;
  const loggedErrors: string[] = [];
  const watchers: FakeWatcher[] = [];
  const controller = new WorkbenchProjectCatalogController({
    cacheTtlMs: 100,
    createWatcher(rootPath, listener, recursive) {
      const watcher = new FakeWatcher(rootPath, listener, recursive);
      watchers.push(watcher);
      return watcher;
    },
    ...catalogFixture(async () => {
      discoveryReads += 1;
      return await readProjects();
    }),
    log: (entry) => { loggedErrors.push(`${entry.subject} ${String(entry.error ?? entry.detail ?? "")}`); },
    now: () => now,
    projectsRootPath: "C:/projects",
    resolveProjectByIdFromCatalog,
    resolveProjectFromCatalog: async (catalog, cwd, options) => {
      resolutionReads += 1;
      return await resolveProjects(catalog, cwd, options);
    },
  });
  return {
    controller,
    get discoveryReads() { return discoveryReads; },
    get resolutionReads() { return resolutionReads; },
    loggedErrors,
    setNow(value: number) { now = value; },
    setProjects(value: WorkbenchProjectOption[]) { projects = value; },
    setReader(value: typeof readProjects) { readProjects = value; },
    setResolver(value: typeof resolveProjects) { resolveProjects = value; },
    watchers,
  };
}

test("durable CWD resolutions share bursts and survive unchanged catalog refreshes", async (context) => {
  const harness = createHarness();
  context.after(() => harness.controller.dispose());
  const cwd = "C:/projects/alpha/src";
  const gate = deferred<AgentEndpointProjectResolution>();
  harness.setResolver(() => gate.promise);
  const burst = Array.from({ length: 276 }, () => harness.controller.resolveAgentEndpointProjectFromCwd(cwd));
  gate.resolve(await resolveFromCatalog([createProject("alpha")], cwd));
  assert.ok((await Promise.all(burst)).every(result => result.project.id === "alpha"));
  await harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  assert.equal(harness.resolutionReads, 1, "one validation serves concurrent and sequential identical requests");

  harness.setResolver(resolveFromCatalog);
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/test");
  await harness.controller.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Browse" });
  assert.equal(harness.resolutionReads, 3, "different CWDs and endpoint labels remain independent");

  harness.setNow(2_000);
  harness.setProjects([{ ...createProject("alpha"), lastCommitTimeMs: 123, icon: { rootId: "alpha", path: "favicon.png" } }]);
  await harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  await assert.rejects(harness.controller.resolveProjectById("missing"), /Unknown project/u);
  assert.ok(harness.discoveryReads > 1, "a resolution cache hit still starts due discovery");
  await harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  assert.equal(harness.resolutionReads, 3, "activity and icon refreshes do not discard ownership");

  harness.setProjects([createProject("beta", "C:/projects/alpha")]);
  await harness.controller.resolveProjectById("beta");
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd(cwd)).project.id, "beta");
  assert.equal(harness.resolutionReads, 4, "changed ownership retires old resolutions");
  harness.controller.invalidate();
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd(cwd)).project.id, "beta");
  assert.equal(harness.resolutionReads, 5, "explicit invalidation forces validation");
});

test("failed CWD resolutions share retry work without retaining failures", async (context) => {
  const harness = createHarness();
  context.after(() => harness.controller.dispose());
  await harness.controller.ensureLoaded();
  harness.setResolver(async (_projects, _cwd, { endpointName = "Agent endpoint" } = {}) => {
    throw new Error(`${endpointName} rejected`);
  });
  const cwd = "C:/projects/alpha";
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => (
    harness.controller.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Git arc" })
  )));
  assert.ok(results.every(result => result.status === "rejected" && /Git arc rejected/u.test(String(result.reason))));
  assert.equal(harness.resolutionReads, 2, "one shared initial attempt and refresh retry");
  await assert.rejects(harness.controller.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Browse" }), /Browse rejected/u);
  assert.equal(harness.resolutionReads, 4);
  harness.setResolver(resolveFromCatalog);
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Git arc" })).project.id, "alpha");
  assert.equal(harness.resolutionReads, 5, "failure does not poison later requests");
});

test("catalog root changes invalidate cached ownership even when project identity stays the same", async (context) => {
  const harness = createHarness();
  context.after(() => harness.controller.dispose());
  const cwd = "C:/projects/alpha/src";
  const original = await harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  const changed = createProject("alpha", "C:/projects");
  changed.roots[0] = { ...changed.roots[0], id: "parent", name: "parent workspace" };
  harness.setProjects([changed]);
  await assert.rejects(harness.controller.resolveProjectById("missing"), /Unknown project/u);
  const resolved = await harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  assert.notDeepEqual(resolved.root, original.root);
  assert.equal(resolved.project.id, original.project.id);
  assert.equal(resolved.root.rootPath, changed.roots[0].rootPath);
  assert.equal(resolved.root.id, changed.roots[0].id);
  assert.equal(resolved.root.name, changed.roots[0].name);
});

test("a retired failed resolution cannot remove newer in-flight work", async (context) => {
  const harness = createHarness();
  context.after(() => harness.controller.dispose());
  const cwd = "C:/projects/alpha";
  const entered = deferred<void>();
  const old = deferred<AgentEndpointProjectResolution>();
  harness.setResolver(() => {
    entered.resolve();
    return old.promise;
  });
  const first = harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  const rejected = assert.rejects(first, /old failure/u);
  await entered.promise;
  harness.controller.invalidate();
  const newer = deferred<AgentEndpointProjectResolution>();
  const newerEntered = deferred<void>();
  harness.setResolver(() => {
    newerEntered.resolve();
    return newer.promise;
  });
  const second = harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  await newerEntered.promise;
  old.reject(new Error("old failure"));
  await rejected;
  const joined = harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  newer.resolve(await resolveFromCatalog([createProject("alpha")], cwd));
  assert.deepEqual(await second, await joined);
  assert.equal(harness.resolutionReads, 2, "old failure leaves the newer request joinable");
});

test("retired CWD work cannot replace newer mappings or survive disposal", async (context) => {
  const harness = createHarness();
  context.after(() => harness.controller.dispose());
  await harness.controller.ensureLoaded();
  const cwd = "C:/projects/alpha";
  const entered = deferred<void>();
  const old = deferred<AgentEndpointProjectResolution>();
  harness.setResolver(() => {
    entered.resolve();
    return old.promise;
  });
  const pending = harness.controller.resolveAgentEndpointProjectFromCwd(cwd);
  await entered.promise;
  harness.controller.invalidate();
  harness.setProjects([createProject("beta", cwd)]);
  await harness.controller.resolveProjectById("beta");
  harness.setResolver(resolveFromCatalog);
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd(cwd)).project.id, "beta");
  old.resolve(await resolveFromCatalog([createProject("alpha")], cwd));
  assert.equal((await pending).project.id, "alpha");
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd(cwd)).project.id, "beta");
  const readsAfterRetirement = harness.resolutionReads;

  const disposing = deferred<AgentEndpointProjectResolution>();
  const disposingEntered = deferred<void>();
  harness.setResolver(() => {
    disposingEntered.resolve();
    return disposing.promise;
  });
  const last = harness.controller.resolveAgentEndpointProjectFromCwd(`${cwd}/other`);
  await disposingEntered.promise;
  const rejected = assert.rejects(last, /disposed/u);
  void harness.controller.dispose();
  disposing.resolve(await resolveFromCatalog([createProject("beta", cwd)], `${cwd}/other`));
  await rejected;
  assert.equal(readsAfterRetirement, 2, "old completion cannot evict the newer cached result");
});

test("serves catalog-selected PNG and ICO assets with bounded content types", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-icon-asset-");
  const root = temporary.path;
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const icoBytes = Buffer.from([0x00, 0x00, 0x01, 0x00]);
  await fs.writeFile(path.join(root, "favicon.png"), pngBytes);
  await fs.writeFile(path.join(root, "favicon.ico"), icoBytes);
  const pngProject = {
    ...createProject("team/png", root),
    icon: { path: "favicon.png", rootId: "team/png" },
  };
  const icoProject = {
    ...createProject("team/ico", root),
    icon: { path: "favicon.ico", rootId: "team/ico" },
  };
  const controller = new WorkbenchProjectCatalogController({
    createWatcher: () => new FakeWatcher(root, () => undefined, false),
    ...catalogFixture(async () => [pngProject, icoProject]),
    projectsRootPath: root,
  });
  context.after(async () => {
    void controller.dispose();
    await temporary.dispose();
  });

  const png = createIconResponse();
  await controller.handleIconHttpRequest(iconRequest(pngProject.id), png.response);
  assert.equal(png.statusCode, 200);
  assert.equal(png.headers["Content-Type"], "image/png");
  assert.equal(png.headers["X-Content-Type-Options"], "nosniff");
  assert.deepEqual([...png.body], [...pngBytes]);

  const ico = createIconResponse();
  await controller.handleIconHttpRequest(iconRequest(icoProject.id), ico.response);
  assert.equal(ico.statusCode, 200);
  assert.equal(ico.headers["Content-Type"], "image/x-icon");
  assert.deepEqual([...ico.body], [...icoBytes]);
});

test("rejects catalog icon descriptors that escape their project root", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-icon-escape-");
  const temporaryRoot = temporary.path;
  const projectRoot = path.join(temporaryRoot, "project");
  await fs.mkdir(projectRoot);
  await fs.writeFile(path.join(temporaryRoot, "outside.png"), "outside", "utf8");
  const project = {
    ...createProject("escape", projectRoot),
    icon: { path: "../outside.png", rootId: "escape" },
  };
  const controller = new WorkbenchProjectCatalogController({
    createWatcher: () => new FakeWatcher(temporaryRoot, () => undefined, false),
    ...catalogFixture(async () => [project]),
    projectsRootPath: temporaryRoot,
  });
  context.after(async () => {
    void controller.dispose();
    await temporary.dispose();
  });

  const output = createIconResponse();
  await controller.handleIconHttpRequest(iconRequest(project.id), output.response);
  assert.equal(output.statusCode, 404);
  assert.deepEqual(JSON.parse(Buffer.from(output.body).toString("utf8")), { error: "Project icon not found." });
});

test("reuses one structured catalog for repeated CWD resolution", async () => {
  const harness = createHarness();
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src")).project.id, "alpha");
  assert.deepEqual(harness.controller.getCurrentSnapshot(), { data: [createProject("alpha")], aliases: [], rootPath: "C:/projects" });
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/test")).project.id, "alpha");
  assert.equal(harness.discoveryReads, 1);
  assert.equal(harness.watchers[0]?.recursive, false);
});

test("coalesces concurrent initial catalog discovery", async () => {
  const harness = createHarness();
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);
  const first = harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  const second = harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/test");
  gate.resolve([createProject("alpha")]);
  await Promise.all([first, second]);
  assert.equal(harness.discoveryReads, 1);
});

test("ensureLoaded coalesces with initial resolution and makes the snapshot synchronously available", async () => {
  const harness = createHarness();
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);

  const loading = harness.controller.ensureLoaded();
  const resolution = harness.controller.resolveProjectById("alpha");
  assert.equal(harness.discoveryReads, 1);
  gate.resolve([createProject("alpha")]);

  assert.equal((await resolution).id, "alpha");
  await loading;
  await harness.controller.ensureLoaded();
  assert.deepEqual(harness.controller.getCurrentSnapshot(), { data: [createProject("alpha")], aliases: [], rootPath: "C:/projects" });
  assert.equal(harness.discoveryReads, 1);
});

test("watcher invalidation serves a known CWD while one background refresh runs", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  harness.watchers[0]?.emitChange("change", "workspace.code-workspace");
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  assert.equal(harness.discoveryReads, 2);
});

test("invalidation during a refresh does not loop the same caller", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);
  harness.watchers[0]?.emitChange("change", "workspace.code-workspace");
  const resolution = harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  await Promise.resolve();
  harness.controller.invalidate();
  harness.setReader(async () => [createProject("alpha")]);
  gate.resolve([createProject("alpha")]);
  assert.equal((await resolution).project.id, "alpha");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(harness.discoveryReads, 2);
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src")).project.id, "alpha");
  assert.equal(harness.discoveryReads, 3);
});

test("soft TTL expiry returns a known CWD while one background refresh runs", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  harness.setNow(2_000);
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src")).project.id, "alpha");
  assert.equal(harness.discoveryReads, 2);
  gate.resolve([createProject("alpha")]);
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  assert.equal(harness.discoveryReads, 2);
});

test("soft TTL expiry serves stale HTTP data while one background refresh runs", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  harness.setNow(2_000);
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);
  const target = createResponse();

  await harness.controller.handleHttpRequest({} as http.IncomingMessage, target.response);

  assert.equal(target.cacheState, "stale");
  assert.match(target.body, /alpha/u);
  assert.equal(harness.discoveryReads, 2);
  gate.resolve([createProject("alpha")]);
});

test("a soft recheck that finds nothing new publishes nothing, while a real change still publishes", async (context) => {
  const harness = createHarness();
  context.after(() => harness.controller.dispose());
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  let published = 0;
  context.after(harness.controller.subscribe(() => { published++; }));
  const recheck = async (now: number) => {
    harness.setNow(now);
    const gate = deferred<WorkbenchProjectOption[]>();
    const scanned = harness.discoveryReads;
    harness.setReader(async () => await gate.promise);
    await harness.controller.handleHttpRequest({} as http.IncomingMessage, createResponse().response);
    assert.equal(harness.discoveryReads, scanned + 1);
    return gate;
  };

  (await recheck(2_000)).resolve([createProject("alpha")]);
  for (let hop = 0; hop < 5; hop++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(published, 0, "an unchanged recheck must not wake observers");

  (await recheck(4_000)).resolve([createProject("alpha"), createProject("beta")]);
  for (let hop = 0; hop < 5; hop++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(published >= 1);
  assert.ok(harness.controller.getFacts().catalogue?.data.some(project => project.id === "beta"));
});

test("coalesced failed background refresh logs once and preserves the last-good catalog", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  harness.setNow(2_000);
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);

  const first = harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  const second = harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/test");
  assert.deepEqual(
    (await Promise.all([first, second])).map((resolution) => resolution.project.id),
    ["alpha", "alpha"],
  );
  assert.equal(harness.discoveryReads, 2);

  gate.reject(new Error("refresh exploded at C:/private/project"));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(harness.loggedErrors.length, 1);
  assert.match(harness.loggedErrors[0] ?? "", /refresh exploded/u);
  assert.doesNotMatch(harness.loggedErrors[0] ?? "", /C:\/private/u);
});

test("an unknown CWD forces one refresh and retry", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  harness.setNow(2_000);
  harness.setProjects([createProject("alpha"), createProject("beta")]);
  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/beta/src")).project.id, "beta");
  assert.equal(harness.discoveryReads, 2);
});

test("an unknown CWD retries the exact refresh generation started by its read", async () => {
  const harness = createHarness();
  await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src");
  harness.setNow(2_000);
  harness.setProjects([createProject("alpha"), createProject("beta")]);
  harness.setResolver(async (projects, cwd, options) => {
    if (projects.length === 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      throw new Error("Browse cwd is unknown.");
    }
    return await resolveFromCatalog(projects, cwd, options);
  });

  assert.equal((await harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/beta/src")).project.id, "beta");
  assert.equal(harness.discoveryReads, 2);
});

test("a known project ID uses stale catalog while its refresh runs", async () => {
  const harness = createHarness();
  assert.equal((await harness.controller.resolveProjectById("alpha")).id, "alpha");
  harness.setNow(2_000);
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);

  assert.equal((await harness.controller.resolveProjectById("alpha")).id, "alpha");
  assert.equal(harness.discoveryReads, 2);
  gate.resolve([createProject("alpha")]);
});

test("an unknown project ID forces one refresh and retry", async () => {
  const harness = createHarness();
  assert.equal((await harness.controller.resolveProjectById("alpha")).id, "alpha");
  harness.setProjects([createProject("alpha"), createProject("beta")]);

  assert.equal((await harness.controller.resolveProjectById("beta")).id, "beta");
  assert.equal(harness.discoveryReads, 2);
});

test("disposal fences publication from an in-flight generation", async () => {
  const harness = createHarness();
  const gate = deferred<WorkbenchProjectOption[]>();
  harness.setReader(async () => await gate.promise);
  const pending = harness.controller.resolveProjectById("alpha");
  await Promise.resolve();
  const disposed = harness.controller.dispose();
  gate.resolve([createProject("alpha")]);

  await assert.rejects(pending, { name: "AbortError" });
  await disposed;
  assert.throws(() => harness.controller.getCurrentSnapshot(), /disposed/u);
  await assert.rejects(harness.controller.resolveProjectById("alpha"), /disposed/u);
});

test("disposal closes the watcher and rejects later work", async () => {
  const harness = createHarness();
  void harness.controller.dispose();
  assert.equal(harness.watchers[0]?.closed, true);
  await assert.rejects(harness.controller.resolveAgentEndpointProjectFromCwd("C:/projects/alpha/src"), /disposed/u);
});
