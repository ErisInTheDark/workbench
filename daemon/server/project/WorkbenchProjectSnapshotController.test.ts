/*
 * Exports:
 * - No production exports; Node tests protect project observation, best-known replay, serialized polling, change-only publication, deletion refresh, the HTTP tree read, and disposal.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { deleteProjectFile } from "../lib/project";
import type { ProjectSnapshot } from "workbench-shared/types";
import type { WorkbenchProjectStateUpdate } from "workbench-shared/workbench/project/project-state";
import WorkbenchProjectSnapshotController, { type ProjectTreeWatch } from "./WorkbenchProjectSnapshotController";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

function deferred<TValue>() {
  let resolve: (value: TValue) => void = () => {};
  const promise = new Promise<TValue>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

test("only active project observation signals background enrichment", () => {
  const observed: string[] = [];
  const { controller } = createHarness({ observeProject: projectId => { observed.push(projectId); } });
  try {
    assert.equal(controller.getCurrentUpdate("project"), null);
    assert.deepEqual(observed, []);
    const stop = controller.observe("project", () => undefined);
    assert.deepEqual(observed, ["project"]);
    stop();
    controller.getCurrentUpdate("project");
    assert.deepEqual(observed, ["project"]);
  } finally {
    controller.dispose();
  }
});

function createSnapshot(projectId: string, fileName = "README.md"): ProjectSnapshot {
  return {
    changes: {},
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse(projectId),
    root: projectId,
    rootPath: `C:/projects/${projectId}`,
    roots: [{ id: projectId, isPrimary: true, name: projectId, relativePath: projectId, rootPath: `C:/projects/${projectId}` }],
    tree: [{ name: fileName, path: fileName, type: "file" }],
    workbenchStorageRootPath: "C:/projects/workbench",
  };
}

function createRequest(method: string, url: string) {
  const request = new Readable({ read() { this.push(null); } }) as Readable & { method: string; url: string };
  request.method = method;
  request.url = url;
  return request;
}

async function captureResponse(run: (response: object) => Promise<void>) {
  let body = "";
  let headers: Record<string, string | number> = {};
  let statusCode = 0;
  const response = {
    end(value = "") { body += String(value); },
    writeHead(nextStatusCode: number, nextHeaders: Record<string, string | number>) {
      statusCode = nextStatusCode;
      headers = nextHeaders;
    },
  };
  await run(response);
  return { body, headers, statusCode };
}

async function waitFor(predicate: () => boolean, message: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(message);
}

async function flushPromises() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function createHarness({
  maxProjectSnapshots = 4,
  pollIntervalMs = 60_000,
  observeProject = (_projectId: string) => undefined,
  watchTree = null,
}: {
  maxProjectSnapshots?: number;
  pollIntervalMs?: number;
  observeProject?: (projectId: string) => void;
  watchTree?: ProjectTreeWatch | null;
} = {}) {
  const deletedPaths: string[] = [];
  const errors: string[] = [];
  let tracked = true;
  let now = 1_000;
  let snapshotReads = 0;
  let changeReads = 0;
  let changes: ProjectSnapshot["changes"] = {};
  let snapshotReader = async (projectId: string | null | undefined) => createSnapshot(projectId || "default");
  const resolvedProjectIds: Array<string | null | undefined> = [];
  const controller = new WorkbenchProjectSnapshotController({
    observeProject,
    cacheTtlMs: 100,
    log: (entry) => { errors.push(`${entry.subject} ${String(entry.error ?? entry.detail ?? "")}`); },
    maxProjectSnapshots,
    now: () => now,
    operations: {
      assertProjectFileCanBeDeleted: async () => undefined,
      deleteProjectFile: async (filePath) => { deletedPaths.push(filePath); },
      getProjectSnapshot: async (project) => {
        snapshotReads += 1;
        return await snapshotReader(project.id);
      },
      getProjectChanges: async () => {
        changeReads += 1;
        return changes;
      },
      isGitTrackedFile: async () => tracked,
      resolveProjectFilePath: (project, requestPath) => ({
        absolutePath: `${project.root}/${requestPath}`,
        displayPath: requestPath,
        gitRoot: project.root,
        root: project.roots[0],
        rootRelativePath: requestPath,
      }),
    },
    pollIntervalMs,
    treeResyncMs: 60_000,
    watchTree,
    resolveProjectById: async (projectId) => {
      resolvedProjectIds.push(projectId);
      return {
        id: fixtureIdentitySchemas.ProjectIdSchema.parse(projectId || "default"),
        kind: "git" as const,
        root: `C:/projects/${projectId || "default"}`,
        rootPath: `C:/projects/${projectId || "default"}`,
        roots: [{ id: projectId || "default", name: projectId || "default", root: `C:/projects/${projectId || "default"}`, rootPath: `C:/projects/${projectId || "default"}` }],
      };
    },
  });
  const readTree = async (projectId: string) => await captureResponse(async (response) => {
    await controller.handleTreeHttpRequest(createRequest("GET", `/daemon/tree?projectId=${projectId}`) as never, response as never);
  });
  return {
    controller,
    deletedPaths,
    errors,
    get snapshotReads() { return snapshotReads; },
    get changeReads() { return changeReads; },
    setChanges(value: ProjectSnapshot["changes"]) { changes = value; },
    readTree,
    resolvedProjectIds,
    setNow(value: number) { now = value; },
    setTracked(value: boolean) { tracked = value; },
    setSnapshotReader(reader: typeof snapshotReader) { snapshotReader = reader; },
  };
}

test("dormant HTTP reads reuse the snapshot cache without starting observation", async () => {
  const harness = createHarness();
  const first = await harness.readTree("alpha");
  const second = await harness.readTree("alpha");
  assert.equal(first.headers["X-Workbench-Snapshot-Cache"], "miss");
  assert.equal(second.headers["X-Workbench-Snapshot-Cache"], "hit");
  assert.equal(harness.snapshotReads, 1);
  assert.deepEqual(harness.resolvedProjectIds, ["alpha"]);
  assert.deepEqual(JSON.parse(second.body), createSnapshot("alpha"));
});

test("domain snapshot reads reuse the same coalesced cache owner", async () => {
  const harness = createHarness();
  const [first, second] = await Promise.all([
    harness.controller.readProjectSnapshot("alpha"),
    harness.controller.readProjectSnapshot("alpha"),
  ]);
  assert.deepEqual(first, createSnapshot("alpha"));
  assert.deepEqual(second, first);
  assert.equal(harness.snapshotReads, 1);
});

test("coalesces concurrent dormant snapshot misses", async () => {
  const harness = createHarness();
  const gate = deferred<ProjectSnapshot>();
  harness.setSnapshotReader(async () => await gate.promise);
  const first = harness.readTree("alpha");
  const second = harness.readTree("alpha");
  gate.resolve(createSnapshot("alpha"));
  const [firstResponse, secondResponse] = await Promise.all([first, second]);
  assert.equal(firstResponse.headers["X-Workbench-Snapshot-Cache"], "miss");
  assert.equal(secondResponse.headers["X-Workbench-Snapshot-Cache"], "coalesced");
  assert.equal(harness.snapshotReads, 1);
  assert.deepEqual(harness.resolvedProjectIds, ["alpha"]);
});

test("an observed project publishes only changed snapshots", async () => {
  const harness = createHarness();
  const updates: WorkbenchProjectStateUpdate[] = [];
  const stop = harness.controller.observe("alpha", (update) => updates.push(update));
  await waitFor(() => updates.length === 1, "Initial observed snapshot was not published.");
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await waitFor(() => harness.snapshotReads === 2, "Explicit refresh did not run.");
  assert.equal(updates.length, 1);
  stop();
  harness.controller.dispose();
});

test("reading the best-known project update reuses the observed cache without another snapshot build", async () => {
  const harness = createHarness();
  const updates: WorkbenchProjectStateUpdate[] = [];
  assert.equal(harness.controller.getCurrentUpdate("alpha"), null);
  const stop = harness.controller.observe("alpha", (update) => updates.push(update));
  await waitFor(() => updates.length === 1, "Initial observed snapshot was not published.");
  const readsBeforeReplay = harness.snapshotReads;
  assert.deepEqual(harness.controller.getCurrentUpdate("alpha"), updates[0]);
  assert.equal(harness.snapshotReads, readsBeforeReplay);
  assert.equal(harness.controller.getCurrentUpdate("beta"), null);
  stop();
  harness.controller.dispose();
});

test("project observations publish only to their own project", async () => {
  const harness = createHarness();
  const alphaUpdates: WorkbenchProjectStateUpdate[] = [];
  const betaUpdates: WorkbenchProjectStateUpdate[] = [];
  const stopAlpha = harness.controller.observe("alpha", (update) => alphaUpdates.push(update));
  const stopBeta = harness.controller.observe("beta", (update) => betaUpdates.push(update));
  await waitFor(() => alphaUpdates.length === 1 && betaUpdates.length === 1, "Initial project snapshots were not published.");
  harness.setSnapshotReader(async (projectId) => createSnapshot(projectId || "default", projectId === "alpha" ? "changed.ts" : "README.md"));
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await waitFor(() => alphaUpdates.length === 2, "Changed alpha snapshot was not published.");
  assert.equal(betaUpdates.length, 1);
  assert.equal(alphaUpdates[1]?.projectId, "alpha");
  stopAlpha();
  stopBeta();
  harness.controller.dispose();
});

test("an explicit refresh during a build requests exactly one serialized follow-up", async () => {
  const harness = createHarness();
  const updates: WorkbenchProjectStateUpdate[] = [];
  const stop = harness.controller.observe("alpha", (update) => updates.push(update));
  await waitFor(() => updates.length === 1, "Initial snapshot was not published.");
  const gate = deferred<ProjectSnapshot>();
  let refreshCall = 0;
  harness.setSnapshotReader(async () => {
    refreshCall += 1;
    return refreshCall === 1 ? await gate.promise : createSnapshot("alpha", "follow-up.ts");
  });
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await waitFor(() => harness.snapshotReads === 2, "Explicit refresh did not start.");
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  gate.resolve(createSnapshot("alpha", "during-build.ts"));
  await waitFor(() => harness.snapshotReads === 3 && updates.length === 3, "Serialized follow-up did not finish.");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(harness.snapshotReads, 3);
  stop();
  harness.controller.dispose();
});

test("refresh failures keep the last snapshot, log once per streak, and retry", async () => {
  const harness = createHarness();
  const updates: WorkbenchProjectStateUpdate[] = [];
  const stop = harness.controller.observe("alpha", (update) => updates.push(update));
  await waitFor(() => updates.length === 1, "Initial snapshot was not published.");
  harness.setSnapshotReader(async () => { throw new Error("disk busy"); });
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await waitFor(() => harness.snapshotReads === 2, "First failed refresh did not run.");
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await waitFor(() => harness.snapshotReads === 3, "Second failed refresh did not run.");
  assert.equal(updates.length, 1);
  assert.equal(harness.errors.length, 1);
  harness.setSnapshotReader(async () => createSnapshot("alpha", "recovered.ts"));
  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await waitFor(() => updates.length === 2, "Recovered snapshot was not published.");
  stop();
  harness.controller.dispose();
});

test("automatic observation refreshes at ten seconds and stops after disposal", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createHarness({ pollIntervalMs: 10_000 });
  const updates: WorkbenchProjectStateUpdate[] = [];
  const stop = harness.controller.observe("alpha", (update) => updates.push(update));
  context.mock.timers.tick(0);
  await flushPromises();
  assert.equal(harness.snapshotReads, 1);
  context.mock.timers.tick(9_999);
  await flushPromises();
  assert.equal(harness.snapshotReads, 1);
  context.mock.timers.tick(1);
  await flushPromises();
  assert.equal(harness.snapshotReads, 2);
  stop();
  context.mock.timers.tick(10_000);
  await flushPromises();
  assert.equal(harness.snapshotReads, 2);
  harness.controller.dispose();
});

test("change-only observers poll Git changes without rewalking the tree, which explicit reads still refresh", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createHarness({ pollIntervalMs: 10_000 });
  const updates: WorkbenchProjectStateUpdate[] = [];
  const stop = harness.controller.observe("alpha", (update) => updates.push(update), undefined, { tree: false });
  context.mock.timers.tick(0);
  await flushPromises();
  assert.equal(harness.snapshotReads, 1);
  harness.setChanges({ "src/a.ts": { status: "modified" } } as unknown as ProjectSnapshot["changes"]);
  harness.setNow(5_000);
  context.mock.timers.tick(10_000);
  await flushPromises();
  assert.deepEqual([harness.snapshotReads, harness.changeReads], [1, 1]);
  assert.deepEqual(updates.at(-1)?.snapshot.changes, { "src/a.ts": { status: "modified" } });
  assert.deepEqual(updates.at(-1)?.snapshot.tree, createSnapshot("alpha").tree);

  // The change-only tick never made the tree fresh again, so a tree read past its TTL walks it.
  await harness.controller.readProjectSnapshot("alpha");
  assert.equal(harness.snapshotReads, 2);

  const treeUpdates: WorkbenchProjectStateUpdate[] = [];
  const stopTree = harness.controller.observe("alpha", (update) => treeUpdates.push(update));
  harness.setNow(20_000);
  context.mock.timers.tick(10_000);
  await flushPromises();
  assert.equal(harness.snapshotReads, 3);
  stop();
  stopTree();
  harness.controller.dispose();
});

test("a watched tree is walked only after a change, an explicit refresh or the slow resync, and unwatched on stop", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let changed = () => {};
  let watchedRoots: readonly string[] = [];
  let closed = 0;
  const harness = createHarness({
    pollIntervalMs: 10_000,
    watchTree: (roots, onChange) => { watchedRoots = roots; changed = onChange; return () => { closed += 1; }; },
  });
  const tick = async (ms: number, now: number) => {
    harness.setNow(now);
    context.mock.timers.tick(ms);
    await flushPromises();
  };
  const stop = harness.controller.observe("alpha", () => undefined);
  await tick(0, 1_000);
  assert.deepEqual([harness.snapshotReads, watchedRoots], [1, ["C:/projects/alpha"]]);

  await tick(10_000, 11_000);
  assert.deepEqual([harness.snapshotReads, harness.changeReads], [1, 1], "an unchanged watched tree only re-reads Git");

  changed();
  await tick(10_000, 21_000);
  assert.equal(harness.snapshotReads, 2, "a reported change walks the tree on the next poll");

  await harness.controller.handleRequest("alpha", { method: "workbench/thread-state/project/refresh", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha") });
  await tick(0, 22_000);
  assert.equal(harness.snapshotReads, 3, "an explicit refresh always walks");

  await tick(10_000, 82_000);
  assert.equal(harness.snapshotReads, 4, "the slow resync walks even without events");

  stop();
  assert.equal(closed, 1);
  harness.controller.dispose();
});

test("disposed project state rejects later bridge requests", async () => {
  const harness = createHarness();
  harness.controller.dispose();
  await assert.rejects(harness.controller.handleRequest("alpha", {
    method: "workbench/thread-state/project/refresh",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
  }), /disposed/u);
});

test("bridge mutations return metadata and publish the resulting changed tree", async () => {
  const harness = createHarness();
  const updates: WorkbenchProjectStateUpdate[] = [];
  const stop = harness.controller.observe("alpha", (update) => updates.push(update));
  await waitFor(() => updates.length === 1, "Initial snapshot was not published.");
  harness.setSnapshotReader(async () => createSnapshot("alpha", "remaining.md"));
  const result = await harness.controller.handleRequest("alpha", {
    method: "workbench/thread-state/project/file/delete",
    path: "notes.md",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
  });
  assert.deepEqual(result, { path: "notes.md", tracked: true });
  await waitFor(() => updates.length === 2, "Mutation snapshot was not published.");
  assert.equal(harness.snapshotReads, 2);
  stop();
  harness.controller.dispose();
});

test("untracked file deletion requires explicit confirmation", async () => {
  const harness = createHarness();
  harness.setTracked(false);
  const result = await harness.controller.handleRequest("alpha", {
    method: "workbench/thread-state/project/file/delete",
    path: "notes.md",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
  });
  assert.deepEqual(harness.deletedPaths, []);
  assert.deepEqual(result, {
    confirmationRequired: true,
    path: "notes.md",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
    tracked: false,
  });
  harness.controller.dispose();
});

test("confirmed untracked file deletion proceeds", async () => {
  const harness = createHarness();
  harness.setTracked(false);
  const result = await harness.controller.handleRequest("alpha", {
    confirmUntracked: true,
    method: "workbench/thread-state/project/file/delete",
    path: "notes.md",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
  });
  assert.deepEqual(harness.deletedPaths, ["notes.md"]);
  assert.deepEqual(result, { path: "notes.md", tracked: false });
  harness.controller.dispose();
});

test("unobserved snapshots use bounded LRU storage without observation ownership", async () => {
  const harness = createHarness({ maxProjectSnapshots: 1 });
  await harness.readTree("alpha");
  await harness.readTree("beta");
  await harness.readTree("alpha");
  assert.equal(harness.snapshotReads, 3);
  harness.controller.dispose();
});

test("project deletion rejects directory targets", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-delete-test-");
  const root = temporary.path;
  await fs.mkdir(path.join(root, "folder"));
  try {
    await assert.rejects(deleteProjectFile("folder", root), /Only files can be deleted/);
  } finally {
    await temporary.dispose();
  }
});
