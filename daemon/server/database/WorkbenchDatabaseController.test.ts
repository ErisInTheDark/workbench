/*
 * No production exports. Node tests protect worker lifecycle, schema inventory, retention reclaim, transcript materialization, search, and relational constraints.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import startBundledWorker from "../lib/bundled-worker";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { join } from "node:path";
import { test } from "node:test";
import { captureTestOutput } from "../../../test/capture-test-output.mts";
import { processLogPrefix } from "workbench-shared/process/process-log";
import type { WorkbenchDatabaseDiagnosticEvent } from "workbench-shared/database/workbench-database-diagnostic";

import Database from "better-sqlite3";

import WorkbenchTranscriptRepository from "./transcript/WorkbenchTranscriptRepository";
import WorkbenchDatabaseController, { WorkbenchDatabaseRequestFailure } from "./WorkbenchDatabaseController";
import { getWorkbenchDatabaseReadClass, isBackgroundDatabaseReadClass, WORKBENCH_DATABASE_READ_CLASSES } from "./workbench-database-protocol";
import type { WorkbenchDatabaseRequestName } from "./workbench-database-requests";
import {
  coreTables,
  projectTables,
  installWorkbenchDatabaseSchema,
  WORKBENCH_DATABASE_SCHEMA_VERSION,
  WORKBENCH_DATABASE_TABLE_NAMES,
} from "./workbench-database-schema";
import { insertRow, selectRows, upsertRow } from "workbench-shared/database/workbench-database-statements";
import { WorkbenchStatsResponseSchema } from "workbench-shared/workbench/stats/workbench-stats-contract";
import { preserveWorkbenchDatabaseBackup } from "workbench-shared/database/workbench-database-migration";
import { HistoryQuerySchema } from "./history/history-query-contract";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";

const fixtureIdentityValues = {
  NativeThreadId: {
    "thread": fixtureIdentitySchemas.NativeThreadIdSchema.parse("thread"),
  },
  NativeTurnId: {
    "turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("turn"),
  },
  ProjectId: {
    "project": testProjectIds.project,
  },
  WorkbenchThreadId: {
    "active-thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("active-thread"),
    "settled-thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("settled-thread"),
    "thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    "unadmitted": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("unadmitted"),
  },
  WorkbenchTurnId: {
    "active-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("active-turn"),
    "settled-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("settled-turn"),
    "turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
  },
};

test("read classes rank live transcript over interactive state, and keep history scans and stats aggregates in the background", () => {
  const call = (name: WorkbenchDatabaseRequestName) => ({ type: "call" as const, name, args: [] });
  const rank = (name: WorkbenchDatabaseRequestName) => {
    const readClass = getWorkbenchDatabaseReadClass(call(name));
    assert.ok(readClass);
    return { background: isBackgroundDatabaseReadClass(readClass), rank: WORKBENCH_DATABASE_READ_CLASSES.indexOf(readClass) };
  };
  const live = rank("readTranscriptCompactionExecution");
  const state = rank("readThreadStateProject");
  const history = rank("readHistory");
  const aggregate = rank("readStatsSection");
  assert.ok(live.rank < state.rank, "live ingest reads run before interactive state reads");
  assert.deepEqual([live.background, state.background, history.background, aggregate.background], [false, false, true, true]);
  assert.ok(state.rank < history.rank && state.rank < aggregate.rank);
  assert.equal(rank("readRows").rank, state.rank);
  assert.equal(getWorkbenchDatabaseReadClass(call("settleTranscript")), null);
});

function seedProviderCursor(databasePath: string, projectId = fixtureIdentityValues.ProjectId.project) {
  const database = new Database(databasePath);
  new WorkbenchTranscriptRepository(database).settle([{
    kind: "thread", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    projectId, projectRoot: "/repo",
    title: "", createdAt: 1, updatedAt: 1, activityAt: 1,
  }, {
    kind: "turn", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    harnessId: "codex", nativeLocation: "/repo", nativeThreadId: fixtureIdentityValues.NativeThreadId.thread,
    nativeTurnId: fixtureIdentityValues.NativeTurnId.turn, state: "completed", createdAt: 1,
    startedAt: 1, endedAt: 2, durationMs: 1,
  }, {
    kind: "providerCursor", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn, previousCursor: "opaque",
  }]);
  database.close();
}

async function checkProviderCursor(controller: WorkbenchDatabaseController) {
  assert.equal(await controller.readTranscriptProviderCursor("thread", "turn"), "opaque");
  assert.equal(await controller.readTranscriptProviderCursor("thread", "missing"), undefined);
  assert.equal((await controller.readTranscriptContext("thread"))?.rows.threadItems.length, 0);
}

async function checkStoredQueries(controller: WorkbenchDatabaseController) {
  const page = await controller.queryHistory(HistoryQuerySchema.parse({ action: "stats" }));
  assert.equal(page.coverage.threads, 0);
  await assert.rejects(controller.queryHistory(HistoryQuerySchema.parse({ action: "read", threads: ["missing-wb-id"] })), /Unknown Workbench thread/u);
  // Search must reach the search worker, the only connection holding the history index.
  assert.equal((await controller.queryHistory(HistoryQuerySchema.parse({ action: "search", query: "anything" }))).search?.complete, 0);
}

test("fresh database is ready without a prepared project catalogue", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-empty-project-startup-");
  const directory = temporary.path;
  const controller = new WorkbenchDatabaseController({ databasePath: join(directory, "workbench.sqlite3") });
  try {
    await controller.start();
    assert.equal(controller.readInitialProjectCatalog(), null);
  } finally {
    await controller.close();
    await temporary.dispose();
  }
});

test("opening recovers a historical checkout before serving without backups or repeat repair writes", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-historical-project-");
  const databasePath = join(temporary.path, "workbench.sqlite3");
  const historical = testProjectIds.project;
  const replacement = testProjectIds.other;
  const seed = new Database(databasePath);
  installWorkbenchDatabaseSchema(seed);
  seed.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, 'local://c:/repo')").run(historical);
  seed.prepare(`INSERT INTO workbench_projects(id, identity_key, kind, name, relative_path, icon_source_key)
    VALUES (?, 'local://c:/main/.git', 'git', 'repo', 'repo', 'generation')`).run(replacement);
  seed.prepare(`INSERT INTO workbench_project_roots
    (project_id, root_id, root_index, name, relative_path, root_path, identity_key)
    VALUES (?, 'repo', 0, 'repo', 'repo', 'C:/repo', 'local://c:/main/.git')`).run(replacement);
  seed.prepare(`INSERT INTO workbench_threads
    (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('retained', ?, 'C:/repo', 'retained history', 0, 1, 1, 1)`).run(historical);
  seed.close();
  try {
    for (let opening = 0; opening < 2; opening++) {
      const controller = new WorkbenchDatabaseController({
        databasePath,
        beforeMigration: () => { assert.fail("A catalogue repair must not create a full database backup"); },
      });
      try {
        await controller.start();
        assert.equal(await controller.resolveProjectIdentity(replacement), historical);
        const catalog = await controller.readRetainedProjectCatalog(["C:/"]);
        assert.equal(catalog.catalog[0]?.project.id, historical);
        assert.equal(catalog.catalog[0]?.project.rootPath, "C:/repo");
        const history = await controller.queryHistory(HistoryQuerySchema.parse({ action: "threads", project: historical }));
        assert.equal(history.rows[0]?.threadId, "retained");
      } finally { await controller.close(); }
      assert.ok(!(await readdir(temporary.path)).includes("backups"));
      if (opening === 0) {
        const guard = new Database(databasePath);
        try {
          for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
            guard.exec(`CREATE TRIGGER no_repeated_project_${operation} BEFORE ${operation} ON workbench_projects
              BEGIN SELECT RAISE(ABORT, 'repeated project repair'); END`);
          }
        } finally { guard.close(); }
      }
    }
  } finally { await temporary.dispose(); }
});

test("retention protects current observers while reclaiming a historical database", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-retention-reclaim-");
  const databasePath = join(temporary.path, "workbench.sqlite3");
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  // Reclaiming pages can cross the slow-writer threshold on a loaded machine; that warning is expected here.
  captureTestOutput(context, process.stderr, text => text.startsWith(processLogPrefix("DB")));
  const seeded = new Database(databasePath);
  seeded.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(seeded);
  seeded.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
  seeded.prepare(`
    INSERT INTO workbench_threads
      (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('thread', ?, '/repo', 'thread', 1, 1, 1, 1)
  `).run(testProjectIds.project);
  seeded.exec(`
    INSERT INTO workbench_harnesses(id) VALUES ('codex');
    INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed)
      VALUES ('thread', 'topLevel', 'thread', 1, 1);
    INSERT INTO workbench_thread_retention(thread_id, settled_at) VALUES ('thread', 1);
    INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
      VALUES ('turn', 'thread', 0, 'codex', '/repo', 'native', 'completed', 1);
    INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES ('item', 'thread');
    INSERT INTO thread_items(id, public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
      VALUES (1, 'item', 'thread', 'turn', 0, 'userMessage', 1, 1);
  `);
  const digest = "a".repeat(64);
  seeded.prepare(`
    INSERT INTO transcript_assets(digest, mime_type, byte_length, storage_key, created_at)
    VALUES (?, 'image/png', 8388608, '/api/transcript-assets/thread/image.png', 1)
  `).run(digest);
  seeded.prepare("INSERT INTO transcript_asset_content(digest, bytes) VALUES (?, zeroblob(8388608))").run(digest);
  seeded.prepare(`
    INSERT INTO transcript_asset_addresses(thread_id, address, asset_name, digest)
    VALUES ('thread', 'thread', ?, ?)
  `).run(`${digest}.png`, digest);
  seeded.close();
  const beforeBytes = (await stat(databasePath)).size;
  const diagnostics: WorkbenchDatabaseDiagnosticEvent[] = [];
  let observed: string[] = [];
  const controller = new WorkbenchDatabaseController({
    databasePath,
    onDiagnostic: diagnostic => {
      diagnostics.push(diagnostic);
      if (diagnostic.operation === "retention" && diagnostic.phase === "pending") observed = ["thread"];
    },
  });
  try {
    const result = await controller.runRetention({
      expiredAt: 10_000_000,
      resultCutoff: 0,
      transcriptCutoff: 100,
    }, 0, undefined, () => observed);
    assert.equal(result.expiredTurns, 0);
    assert.equal(result.expiredAssets, 1);
    assert.equal(result.fullCompaction, true);
    assert.ok(result.reclaimedPages > 1_000);
    assert.deepEqual(
      diagnostics.filter(diagnostic => diagnostic.operation === "retention").map(diagnostic => diagnostic.phase),
      ["pending", "completed"],
    );
    assert.deepEqual(
      diagnostics.filter(diagnostic => diagnostic.operation === "compaction").map(diagnostic => diagnostic.phase),
      ["pending", "completed"],
    );
  } finally {
    await controller.close();
  }
  try {
    const afterBytes = (await stat(databasePath)).size;
    assert.ok(afterBytes < beforeBytes / 2, `${afterBytes} should be less than half of ${beforeBytes}`);
    const inspection = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(inspection.pragma("auto_vacuum", { simple: true }), 2);
      assert.equal(inspection.prepare("SELECT COUNT(*) FROM thread_items").pluck().get(), 1);
      assert.deepEqual(inspection.pragma("foreign_key_check"), []);
    } finally {
      inspection.close();
    }
  } finally {
    await temporary.dispose();
  }
});

test("writes queued during retention run between retention steps instead of after the whole pass", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-retention-yield-");
  const databasePath = join(temporary.path, "workbench.sqlite3");
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  // Reclaiming pages can cross the slow-writer threshold on a loaded machine; that warning is expected here.
  captureTestOutput(context, process.stderr, text => text.startsWith(processLogPrefix("DB")));
  const seeded = new Database(databasePath);
  seeded.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(seeded);
  seeded.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
  seeded.prepare(`
    INSERT INTO workbench_threads
      (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('thread', ?, '/repo', 'thread', 1, 1, 1, 1)
  `).run(testProjectIds.project);
  for (const digest of ["a", "b", "c"].map(character => character.repeat(64))) {
    seeded.prepare(`
      INSERT INTO transcript_assets(digest, mime_type, byte_length, storage_key, created_at)
      VALUES (?, 'image/png', 1, ?, 1)
    `).run(digest, `/api/transcript-assets/thread/${digest}.png`);
    seeded.prepare(`
      INSERT INTO transcript_asset_addresses(thread_id, address, asset_name, digest)
      VALUES ('thread', 'thread', ?, ?)
    `).run(`${digest}.png`, digest);
  }
  seeded.close();
  const settled: string[] = [];
  let write: Promise<void> | null = null;
  const controller: WorkbenchDatabaseController = new WorkbenchDatabaseController({
    databasePath,
    onDiagnostic: diagnostic => {
      if (diagnostic.operation !== "retention" || diagnostic.phase !== "pending") return;
      // Queue the write once the first retention step is already on the writer.
      setImmediate(() => {
        write = controller.executeTransaction([insertRow(coreTables.workbenchHarnesses, { id: "mid-retention" })])
          .then(() => { settled.push("write"); });
      });
    },
  });
  try {
    const result = await controller.runRetention({ expiredAt: 10_000_000, resultCutoff: 0, transcriptCutoff: 0 }, 0);
    settled.push("retention");
    await write;
    assert.equal(result.expiredAssets, 3);
    assert.deepEqual(settled, ["write", "retention"]);
  } finally {
    await controller.close();
    await temporary.dispose();
  }
});

test("a database reader opens the migrated database without accepting writes", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-reader-");
  const databasePath = join(temporary.path, "workbench.sqlite3");
  const writer = new WorkbenchDatabaseController({ databasePath });
  await writer.start();
  const reader = startBundledWorker(new URL("./workbench-database-worker.ts", import.meta.url));
  try {
    reader.postMessage({ id: 1, type: "initializeReader", databasePath });
    const [ready] = await once(reader, "message");
    assert.equal(ready.type, "ready", ready.message);
    reader.postMessage({ id: 2, type: "call", name: "executeTransaction", args: [[]] });
    const [rejected] = await once(reader, "message");
    assert.equal(rejected.type, "requestFailure");
    assert.match(rejected.message, /read-only/u);
  } finally {
    await reader.terminate();
    await writer.close();
    await temporary.dispose();
  }
});

test("committed reads continue while a writer waits for a SQLite write lock", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-read-lane-");
  const databasePath = join(temporary.path, "workbench.sqlite3");
  const controller = new WorkbenchDatabaseController({ databasePath });
  await controller.start();
  const external = new Database(databasePath);
  external.exec("BEGIN IMMEDIATE");
  try {
    const write = controller.executeTransaction([insertRow(coreTables.workbenchHarnesses, { id: "read-lane" })]);
    const read = await controller.query(selectRows(coreTables.workbenchHarnesses));
    assert.ok(Array.isArray(read));
    external.exec("ROLLBACK");
    await write;
    assert.ok((await controller.query(selectRows(coreTables.workbenchHarnesses))).some(row => row.id === "read-lane"));
  } finally {
    if (external.inTransaction) external.exec("ROLLBACK");
    external.close();
    await controller.close();
    await temporary.dispose();
  }
});

test("worker migration waits for its owner to retain the rollback checkpoint", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-migration-ack-");
  const directory = temporary.path;
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const databasePath = join(directory, "workbench.sqlite3");
  const version = databaseReleases.projectOwnership.version;
  const old = new Database(databasePath);
  installWorkbenchDatabaseSchema(old, { targetVersion: version });
  old.close();
  const options = {
    databasePath,
    beforeMigration: (_backupPath: string) => { throw new Error("rollback checkpoint was not retained"); },
  };
  const controller = new WorkbenchDatabaseController(options);
  try {
    await assert.rejects(controller.start(), /rollback checkpoint was not retained/u);
  } finally {
    await controller.close();
    const inspection = new Database(databasePath, { readonly: true });
    try { assert.equal(inspection.pragma("user_version", { simple: true }), version); }
    finally { inspection.close(); }
    await temporary.dispose();
  }
});

test("worker startup retains its old-schema backup even when closed during opening", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-migration-worker-");
  const directory = temporary.path;
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const databasePath = join(directory, "workbench.sqlite3");
  const version = databaseReleases.projectOwnership.version;
  const old = new Database(databasePath);
  installWorkbenchDatabaseSchema(old, { targetVersion: version });
  old.exec("CREATE TABLE preserved_extension(value TEXT); INSERT INTO preserved_extension VALUES ('retained')");
  old.close();
  const controller = new WorkbenchDatabaseController({ databasePath });
  try {
    const started = controller.start();
    const closed = controller.close();
    await started;
    await closed;
    const backups = join(directory, "backups", "workbench.sqlite3");
    const files = await readdir(backups).then(names => names.filter(name => name.endsWith(".sqlite3"))).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const originalBackups = files.filter(file => {
      const backup = new Database(join(backups, file), { readonly: true, fileMustExist: true });
      try {
        assert.deepEqual(backup.prepare("SELECT value FROM preserved_extension").get(), { value: "retained" });
        return backup.pragma("user_version", { simple: true }) === version;
      } finally { backup.close(); }
    });
    assert.ok(originalBackups.length > 0, "worker readiness requires its original pre-upgrade checkpoint");
  } finally {
    await controller.close();
    await temporary.dispose();
  }
});

test("project preparation coalesces with startup and closes through caller-owned cancellation", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-preparation-");
  const directory = temporary.path;
  let calls = 0;
  const entered = Promise.withResolvers<void>();
  const controller = new WorkbenchDatabaseController({
    databasePath: join(directory, "workbench.sqlite3"),
    prepareProjects: async (signal: AbortSignal) => {
      calls += 1;
      entered.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
      throw new Error("Preparation must not complete after cancellation.");
    },
  });
  const first = controller.start();
  const second = controller.start();
  const settled = Promise.allSettled([first, second]);
  try {
    assert.equal(calls, 1);
    await entered.promise;
    await controller.close();
    assert.ok((await settled).every(result => result.status === "rejected"));
    assert.equal(controller.state, "closed");
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await controller.close();
    await settled;
    await temporary.dispose();
  }
});

for (const rejectCheckpoint of [false, true]) {
  test(`worker startup recovers a newer database before readiness (reject checkpoint: ${rejectCheckpoint})`, async context => {
    const temporary = await WorkbenchTemporaryDirectory.create("workbench-worker-recovery-");
    const directory = temporary.path;
    captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB"))
      || (text.startsWith("[database]") && text.includes(directory)));
    const databasePath = join(directory, "workbench.sqlite3");
    const backups = join(directory, "backups", "workbench.sqlite3");
    const initial = new WorkbenchDatabaseController({ databasePath });
    try { await initial.start(); }
    finally { await initial.close(); }
    const candidate = new Database(databasePath);
    try {
      candidate.exec("CREATE TABLE recovery_evidence(value TEXT); INSERT INTO recovery_evidence VALUES ('original')");
      await preserveWorkbenchDatabaseBackup(candidate, backups);
      candidate.exec("UPDATE recovery_evidence SET value = 'failed-upgrade'");
      candidate.pragma(`user_version = ${WORKBENCH_DATABASE_SCHEMA_VERSION + 1}`);
    } finally { candidate.close(); }
    let archive = "";
    const controller = new WorkbenchDatabaseController({
      databasePath,
      beforeMigration: archivePath => {
        archive = archivePath;
        if (rejectCheckpoint) throw new Error("recovery checkpoint rejected");
      },
    });
    try {
      if (rejectCheckpoint) await assert.rejects(controller.start(), /recovery checkpoint rejected/);
      else assert.equal((await controller.start()).schemaVersion, WORKBENCH_DATABASE_SCHEMA_VERSION);
      assert.ok(archive.startsWith(join(backups, "failed-upgrades")));
      const inspection = new Database(databasePath, { readonly: true });
      const archived = new Database(archive, { readonly: true });
      try {
        assert.deepEqual(inspection.prepare("SELECT value FROM recovery_evidence").get(), {
          value: rejectCheckpoint ? "failed-upgrade" : "original",
        });
        assert.deepEqual(archived.prepare("SELECT value FROM recovery_evidence").get(), { value: "failed-upgrade" });
      } finally { inspection.close(); archived.close(); }
    } finally {
      await controller.close();
      await temporary.dispose();
    }
  });
}

test("database lifecycle reuses retained state across cold workers", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-database-");
  const directory = temporary.path;
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const databasePath = join(directory, "workbench.sqlite3");
  const controller = new WorkbenchDatabaseController({ databasePath });
  let reopened: WorkbenchDatabaseController | null = null;
  try {
    const [inventory, coalescedInventory, implicitInventory] = await Promise.all([
      controller.start(),
      controller.start(),
      controller.getInventory(),
    ]);
    assert.equal(controller.state, "ready");
    assert.deepEqual(inventory.tableNames, [...WORKBENCH_DATABASE_TABLE_NAMES].sort());
    assert.equal(inventory.schemaVersion, WORKBENCH_DATABASE_SCHEMA_VERSION);
    assert.deepEqual(coalescedInventory, inventory);
    assert.deepEqual(implicitInventory, inventory);
    const catalog = ["first", "second"].map((nativeThreadId) => ({
      native: { harness: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId) },
      projectId: fixtureIdentityValues.ProjectId.project, projectRoot: "C:/project", title: nativeThreadId,
      createdAt: 1, updatedAt: 2, activityAt: 2,
    }));
    const identities = await controller.observeThreadIdentities(catalog);
    assert.equal(identities.length, 2);
    assert.notEqual(identities[0]!.threadId, identities[1]!.threadId);
    assert.deepEqual(await controller.query(selectRows(coreTables.threadTurns)), []);
    await controller.close();
    assert.equal(controller.state, "closed");
    await assert.rejects(controller.start(), /closed/);
    await assert.rejects(controller.getInventory(), /closed/);
    const releasedDatabasePath = `${databasePath}.released`;
    await rename(databasePath, releasedDatabasePath);
    await rename(releasedDatabasePath, databasePath);

    const inspection = new Database(databasePath);
    try {
      assert.equal(inspection.pragma("journal_mode", { simple: true }), "wal");
      assert.equal(inspection.pragma("user_version", { simple: true }), WORKBENCH_DATABASE_SCHEMA_VERSION);
      const readinessRows = inspection.prepare(
        "SELECT COUNT(*) AS count FROM workbench_harnesses WHERE id LIKE 'workbench-readiness-%'",
      ).get() as { count: number };
      assert.equal(readinessRows.count, 0);
    } finally {
      inspection.close();
    }

    seedProviderCursor(databasePath);
    reopened = new WorkbenchDatabaseController({ databasePath });
    assert.deepEqual(await reopened.getInventory(), inventory);
    assert.deepEqual(await reopened.observeThreadIdentities(catalog), identities);
    assert.deepEqual(await reopened.resolveNativeThreadIdentity(catalog[0]!.native), identities[0]);
    const retained = reopened;
    await context.test("provider cursor survives first cold reopen", () => checkProviderCursor(retained));
    await context.test("suspension resumes the same worker and queued reads", () => checkSuspension(retained, databasePath));
    await context.test("failed rollback checkpoint can be retried", () => checkRollbackRetry(retained, directory));
    await context.test("rollback restores schema and data before queued reads", () => checkSchemaRollback(retained, directory, databasePath));
    await context.test("retirement releases callers before worker disposal", () => checkRetirement(retained));
    await reopened.close();
    reopened = new WorkbenchDatabaseController({ databasePath });
    const final = reopened;
    await context.test("provider cursor survives second cold reopen", () => checkProviderCursor(final));
    await context.test("close releases suspended queued work", () => checkSuspendedClose(final));
  } finally {
    await reopened?.close();
    await controller.close();
    await temporary.dispose();
  }
});

test("proposal diff cache persists, rejects corruption, touches reads, and enforces its byte budget", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-arc-diff-cache-");
  const directory = temporary.path;
  const databasePath = join(directory, "workbench.sqlite3");
  let controller = new WorkbenchDatabaseController({ databasePath });
  const changes = [{
    additions: 1,
    deletions: 0,
    diff: "diff --git a/file.ts b/file.ts\n+value\n",
    kind: { move_path: null, type: "update" as const },
    path: "file.ts",
  }];
  const value = (key: string, targetTree: string) => ({
    baseTree: "a".repeat(40),
    changes,
    key,
    paths: ["file.ts"],
    repositoryRoot: "C:/repo",
    targetTree,
    version: 1 as const,
  });
  const byteSize = (candidate: ReturnType<typeof value>) => (
    Buffer.byteLength(candidate.key)
    + Buffer.byteLength(candidate.repositoryRoot)
    + Buffer.byteLength(candidate.baseTree)
    + Buffer.byteLength(candidate.targetTree)
    + Buffer.byteLength(JSON.stringify(candidate.paths))
    + Buffer.byteLength(JSON.stringify(candidate.changes))
    + 8
  );
  try {
    const persisted = value("persisted", "b".repeat(40));
    await controller.writeGitArcProposalDiff(persisted, 1_000_000);
    await controller.close();
    controller = new WorkbenchDatabaseController({ databasePath });
    assert.deepEqual(await controller.readGitArcProposalDiff(persisted), changes);

    await controller.close();
    const corrupted = new Database(databasePath);
    try {
      corrupted.prepare("UPDATE workbench_git_arc_proposal_diffs SET target_tree = ? WHERE cache_key = ?")
        .run("wrong-tree", persisted.key);
    } finally {
      corrupted.close();
    }
    controller = new WorkbenchDatabaseController({ databasePath });
    await assert.rejects(controller.readGitArcProposalDiff(persisted), /identity does not match/u);
    assert.equal(await controller.readGitArcProposalDiff(persisted), null);

    const oversized = value("oversized", "c".repeat(40));
    await controller.writeGitArcProposalDiff(oversized, 1);
    assert.equal(await controller.readGitArcProposalDiff(oversized), null);

    const first = value("a-first", "d".repeat(40));
    const second = value("b-second", "e".repeat(40));
    await controller.writeGitArcProposalDiff(first, 1_000_000);
    await controller.writeGitArcProposalDiff(second, 1_000_000);
    await controller.close();
    const ageing = new Database(databasePath);
    try {
      ageing.prepare("UPDATE workbench_git_arc_proposal_diffs SET last_accessed_at = ? WHERE cache_key = ?").run(1, first.key);
      ageing.prepare("UPDATE workbench_git_arc_proposal_diffs SET last_accessed_at = ? WHERE cache_key = ?").run(2, second.key);
    } finally {
      ageing.close();
    }
    controller = new WorkbenchDatabaseController({ databasePath });
    assert.deepEqual(await controller.readGitArcProposalDiff(first), changes);
    const third = value("c-third", "f".repeat(40));
    await controller.writeGitArcProposalDiff(third, byteSize(first) + byteSize(third));
    assert.deepEqual(await controller.readGitArcProposalDiff(first), changes);
    assert.equal(await controller.readGitArcProposalDiff(second), null);
    assert.deepEqual(await controller.readGitArcProposalDiff(third), changes);
  } finally {
    await controller.close();
    await temporary.dispose();
  }
});

async function checkSuspension(controller: WorkbenchDatabaseController, databasePath: string) {
  const initial = await controller.start();
  await controller.suspend();
  const queued = controller.getInventory();
  const external = new Database(databasePath);
  external.close();
  await controller.resume();
  assert.deepEqual(await queued, initial);
  assert.deepEqual(await controller.getInventory(), initial);
}

async function checkRetirement(controller: WorkbenchDatabaseController) {
  let queued: Promise<unknown> | undefined;
  try {
    await controller.suspend();
    queued = controller.getInventory();
    void queued.catch(() => {});
    controller.retireSuspendedAdmission();
    await assert.rejects(queued, /retired/u);
    await assert.rejects(controller.getInventory(), /retired/u);
    assert.equal(controller.state, "suspended", "Retirement admission must not prematurely dispose the worker");
  } finally {
    await controller.close();
    await queued?.catch(() => {});
  }
}

async function checkSchemaRollback(controller: WorkbenchDatabaseController, directory: string, databasePath: string) {
  const inventory = await controller.start();
  await controller.suspend();
  const candidate = new Database(databasePath);
  let checkpoint: string;
  try {
    candidate.exec("CREATE TABLE rollback_evidence(legacy TEXT); INSERT INTO rollback_evidence VALUES ('retained')");
    checkpoint = await preserveWorkbenchDatabaseBackup(candidate, join(directory, "rollback"));
    candidate.exec("DROP TABLE rollback_evidence; CREATE TABLE candidate_only(value TEXT)");
    candidate.pragma(`user_version = ${inventory.schemaVersion + 1}`);
  } finally { candidate.close(); }
  const queued = controller.getInventory();
  await controller.resume(checkpoint);
  const restoredInventory = await queued;
  assert.equal(restoredInventory.schemaVersion, inventory.schemaVersion);
  assert.equal(restoredInventory.tableNames.includes("candidate_only"), false);
  const inspection = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(inspection.prepare("SELECT legacy FROM rollback_evidence").all(), [{ legacy: "retained" }]);
  } finally { inspection.close(); }
  await controller.suspend();
  await controller.resume();
  assert.deepEqual(await controller.getInventory(), restoredInventory);
}

async function checkSuspendedClose(controller: WorkbenchDatabaseController) {
  await controller.suspend();
  const rejected = assert.rejects(controller.getInventory(), /closed|retired/u);
  await controller.close();
  await rejected;
}

async function checkClaimStats(controller: WorkbenchDatabaseController) {
    const now = Date.UTC(2026, 8, 4, 12);
    await controller.recordStatsClaimSnapshot({
      observedAt: now - 60_000,
      projectId: fixtureIdentityValues.ProjectId.project,
      roots: [{ paths: ["src"], rootId: "root" }],
      threadId: "thread",
    });
    const result = WorkbenchStatsResponseSchema.parse(await controller.readStats({ projectIds: [fixtureIdentityValues.ProjectId.project], range: "7d", section: "claims" }, now));
    assert.ok(result.section === "claims");
    assert.equal(result.claimHotspots[0]?.path, "src");
    assert.equal(result.claimHotspots[0]?.threadCount, 1);
    assert.deepEqual(await controller.readStatsClaimedRoots([fixtureIdentityValues.ProjectId.project], "7d", now), [
      { projectId: fixtureIdentityValues.ProjectId.project, rootId: "root", earliestClaimedDay: Date.UTC(2026, 8, 4) },
    ]);
    const claims = await controller.readClaimStats({
      projectId: fixtureIdentityValues.ProjectId["project"], range: "7d", file: { rootId: "root", path: "src" }, page: 1,
    }, now);
    assert.equal(claims.kind, "threads");
    if (claims.kind === "threads") assert.deepEqual(claims.rows.map(({ threadId }) => threadId), ["thread"]);
    const renames = [{ projectId: fixtureIdentityValues.ProjectId.project, rootId: "root", from: "src", to: "renamed" }];
    assert.equal((await controller.readStats({ projectIds: [fixtureIdentityValues.ProjectId["project"]], range: "7d", section: "claims" }, now, renames)).claimHotspots[0]?.path, "renamed");
    const renamed = await controller.readClaimStats({
      projectId: fixtureIdentityValues.ProjectId["project"], range: "7d", file: { rootId: "root", path: "renamed" }, page: 1,
    }, now, renames);
    assert.equal(renamed.rows.length, 1);
}

test("schema constraints reject invalid thread state and mismatched item augmentations", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    database.exec(`
      INSERT INTO workbench_projects(id) VALUES ('${testProjectIds.project}');
      INSERT INTO workbench_harnesses(id) VALUES ('codex');
      INSERT INTO workbench_threads(id,project_id,project_root,title,transcript_content_version,created_at,updated_at,activity_at) VALUES
        ('parent', '${testProjectIds.project}', 'C:/project', 'Parent', 3, 1, 2, 2),
        ('historical-child', '${testProjectIds.project}', 'C:/project', 'Child', 3, 1, 2, 2),
        ('replacement-child', '${testProjectIds.project}', 'C:/project', 'Replacement', 3, 3, 4, 4);
      INSERT INTO workbench_thread_states VALUES
        ('parent', 'topLevel', 'Parent', 2, 1),
        ('historical-child', 'subagent', 'Child', 2, 1),
        ('replacement-child', 'subagent', 'Replacement', 4, 1);
      INSERT INTO workbench_subagent_thread_states
        VALUES ('historical-child', 'subagent', 'parent', 'C:/project', 'child', 'profile', 'Profile', 0, 1, 2, 0);
    `);
    assert.doesNotThrow(() => database.exec(`
      INSERT INTO workbench_subagent_thread_states
        VALUES ('replacement-child', 'subagent', 'parent', 'C:/project', 'child', 'profile', 'Profile', 0, 3, 4, 0);
    `));
    assert.throws(() => database.prepare(`
      INSERT INTO workbench_threads(
        id,project_id,project_root,title,archived,pinned,snoozed,transcript_content_version,
        next_turn_index,created_at,updated_at,activity_at
      ) VALUES ('thread','${testProjectIds.project}','C:/project','title',1,1,0,1,0,1,1,1)
    `).run(), /CHECK constraint failed/);

    database.prepare(`
      INSERT INTO workbench_threads(
        id,project_id,project_root,title,transcript_content_version,created_at,updated_at,activity_at
      ) VALUES ('thread','${testProjectIds.project}','C:/project','title',1,1,1,1)
    `).run();
    database.prepare(`
      INSERT INTO thread_turns(
        id,thread_id,turn_index,harness_id,native_location,native_thread_id,state,created_at,started_at
      ) VALUES ('turn','thread',0,'codex','C:/project','native','inProgress',1,1)
    `).run();
    database.prepare(`
      INSERT INTO thread_turns(
        id,thread_id,turn_index,harness_id,native_location,native_thread_id,state,created_at
      ) VALUES ('terminal-without-provider-times','thread',1,'codex','C:/project','native','completed',1)
    `).run();
    database.exec(`
      INSERT INTO workbench_transcript_item_identities(id,thread_id) VALUES
        ('00000000-0000-4000-8000-000000000001','thread'),
        ('00000000-0000-4000-8000-000000000002','thread'),
        ('00000000-0000-4000-8000-000000000003','thread');
    `);
    const itemId = Number(database.prepare(`
      INSERT INTO thread_items(public_id,thread_id,turn_id,item_position,type,created_at,updated_at)
      VALUES ('00000000-0000-4000-8000-000000000001','thread','turn',0,'reasoning',1,1)
    `).run().lastInsertRowid);
    assert.throws(
      () => database.prepare("INSERT INTO thread_item_assistant_messages(item_id,state,phase,text) VALUES (?,'completed','commentary','nope')").run(itemId),
      /FOREIGN KEY constraint failed/,
    );

    const operationId = Number(database.prepare(`
      INSERT INTO thread_items(public_id,thread_id,turn_id,item_position,type,created_at,updated_at)
      VALUES ('00000000-0000-4000-8000-000000000002','thread','turn',1,'operation',1,1)
    `).run().lastInsertRowid);
    database.prepare("INSERT INTO thread_item_operations(item_id,source_kind,source_revision) VALUES (?,'tool',2)").run(operationId);
    assert.throws(() => database.prepare(`
      INSERT INTO thread_operation_tool_sources(item_id,source_revision,tool_kind,state,tool_name)
      VALUES (?,1,'callable','completed','test')
    `).run(operationId), /FOREIGN KEY constraint failed/);

    database.prepare(`
      INSERT INTO thread_operation_tool_sources(item_id,source_revision,tool_kind,state,tool_name)
      VALUES (?,2,'callable','completed','test')
    `).run(operationId);
    assert.throws(() => database.prepare(`
      INSERT INTO thread_operation_callable_tool_sources(
        item_id,source_revision,state,tool_name,callable_kind,server_name,arguments_json
      ) VALUES (?,2,'completed','test','dynamic','mcp-only','{}')
    `).run(operationId), /CHECK constraint failed/);

    const processId = Number(database.prepare(`
      INSERT INTO thread_items(public_id,thread_id,turn_id,item_position,type,created_at,updated_at)
      VALUES ('00000000-0000-4000-8000-000000000003','thread','turn',2,'operation',1,1)
    `).run().lastInsertRowid);
    database.prepare("INSERT INTO thread_item_operations(item_id,source_kind,source_revision) VALUES (?,'process',0)").run(processId);
    database.prepare(`
      INSERT INTO thread_operation_process_sources(item_id,source_revision,state,command,cwd)
      VALUES (?,0,'completed','cat file','C:/project')
    `).run(processId);
    assert.throws(() => database.prepare(`
      INSERT INTO thread_process_command_actions(item_id,action_index,action_kind,command,name,path,query)
      VALUES (?,0,'read','cat file',NULL,NULL,'illegal')
    `).run(processId), /CHECK constraint failed/);
  } finally {
    database.close();
  }
});

test("startup failure is permanent until the controller is replaced", async () => {
  const missingParent = `missing-workbench-parent-${process.pid}-${Date.now()}`;
  const controller = new WorkbenchDatabaseController({ databasePath: WorkbenchTemporaryDirectory.resolve(missingParent, "workbench.sqlite3") });
  await assert.rejects(controller.start(), /directory does not exist|unable to open database/i);
  assert.equal(controller.state, "failed");
  await assert.rejects(controller.start(), /directory does not exist|unable to open database/i);
  await controller.close();
  assert.equal(controller.state, "closed");
});

test("an unstarted database controller closes without initializing its worker", async () => {
  const controller = new WorkbenchDatabaseController({
    databasePath: WorkbenchTemporaryDirectory.resolve(`workbench-database-never-opened-${process.pid}-${Date.now()}.sqlite3`),
  });
  await controller.close();
  assert.equal(controller.state, "closed");
  await assert.rejects(controller.start(), /closed/u);
});

test("database requests share one evolving relational fixture", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-database-statements-");
  const directory = temporary.path;
  const controller = new WorkbenchDatabaseController({ databasePath: join(directory, "workbench.sqlite3") });
  try {
    // Empty-state checks must precede admission; later stages retain earlier rows.
    await context.test("stored queries preserve empty results and invalid-id failures", () => checkStoredQueries(controller));
    await context.test("invalid thread-state commits do not poison readiness", () => checkInvalidThreadState(controller));
    await context.test("claim snapshots return bounded stats and renamed paths", () => checkClaimStats(controller));
    await context.test("typed transactions preserve rows and roll back failed writes", () => checkTransactions(controller));
    await context.test("terminal turns preserve missing timestamps and materialisation", () => checkTerminalTurn(controller));
    await context.test("transcript item ranges cross the database worker boundary", () => checkTranscriptItemRange(controller));
    await context.test("search ranks non-archived relational narrative", () => checkWorkspaceSearch(controller));
  } finally {
    await controller.close();
    await temporary.dispose();
  }
});

async function checkTransactions(controller: WorkbenchDatabaseController) {
    await controller.executeTransaction([
      upsertRow(coreTables.workbenchHarnesses, { id: "codex" }, { conflictColumns: ["id"], updateColumns: ["id"] }),
      insertRow(coreTables.workbenchHarnesses, { id: "opencode" }),
    ]);
    assert.deepEqual(
      await controller.query(selectRows(coreTables.workbenchHarnesses, {
        orderBy: [{ column: "id" }],
      })),
      [{ id: "codex" }, { id: "opencode" }],
    );

    const thread = {
      id: "thread",
      project_id: fixtureIdentityValues.ProjectId.project,
      project_root: "C:/project",
      title: "first",
      transcript_content_version: 1,
      created_at: 1,
      updated_at: 1,
      activity_at: 1,
    } as const;
    await controller.executeTransaction([
      upsertRow(projectTables.projects, { id: thread.project_id }, { conflictColumns: ["id"], updateColumns: ["id"] }),
      insertRow(coreTables.workbenchThreads, thread),
    ]);
    await controller.executeTransaction([
      upsertRow(coreTables.workbenchThreads, {
        ...thread,
        title: "renamed",
        updated_at: 2,
      }, {
        conflictColumns: ["id"],
        updateColumns: ["title", "updated_at"],
      }),
    ]);
    assert.equal(await controller.readUsageLimitedProvider("thread", 0), null);
    await controller.recordThreadUsageLimit("thread", "claude", 200);
    await controller.recordThreadUsageLimit("thread", "claude", 150);
    assert.equal(await controller.readUsageLimitedProvider("thread", 199), "claude", "a reset on one provider never moves earlier");
    assert.equal(await controller.readUsageLimitedProvider("thread", 200), null, "the window ends at its reset");
    await controller.recordThreadUsageLimit("thread", "codex", 100);
    assert.equal(await controller.readUsageLimitedProvider("thread", 99), "codex", "a limit on another provider replaces it");
    assert.equal(await controller.readUsageLimitedProvider("thread", 150), null);
    await controller.clearProviderUsageLimits("claude");
    assert.equal(await controller.readUsageLimitedProvider("thread", 99), "codex", "clearing one provider leaves others");
    await controller.clearProviderUsageLimits("codex");
    assert.equal(await controller.readUsageLimitedProvider("thread", 99), null);
    assert.deepEqual(
      await controller.query(selectRows(coreTables.workbenchThreads, { where: { id: "thread" } })),
      [{
        id: "thread",
        identity_origin: "legacy",
        project_id: fixtureIdentityValues.ProjectId.project,
        project_root: "C:/project",
        title: "renamed",
        archived: 0,
        pinned: 0,
        snoozed: 0,
        transcript_content_version: 1,
        next_turn_index: 0,
        created_at: 1,
        updated_at: 2,
        activity_at: 1,
      }],
    );

    await assert.rejects(controller.executeTransaction([
      insertRow(coreTables.workbenchPendingImportThreads, {
        thread_id: "thread",
        harness_id: "codex",
        native_location: "C:/project",
        native_thread_id: "native",
        discovered_at: 2,
        last_seen_at: 2,
      }),
      insertRow(coreTables.workbenchPendingImportThreads, {
        thread_id: "missing-thread",
        harness_id: "codex",
        native_location: "C:/project",
        native_thread_id: "other-native",
        discovered_at: 2,
        last_seen_at: 2,
      }),
    ]), (error) => error instanceof WorkbenchDatabaseRequestFailure && /FOREIGN KEY constraint failed/.test(error.message));
    assert.equal(controller.state, "ready");
    assert.doesNotThrow(() => controller.assertReady());
    assert.deepEqual(
      await controller.query(selectRows(coreTables.workbenchPendingImportThreads)),
      [],
    );
    assert.deepEqual((await controller.getInventory()).tableNames, [...WORKBENCH_DATABASE_TABLE_NAMES].sort());
}

async function checkWorkspaceSearch(controller: WorkbenchDatabaseController) {
    const observations = [
      {
        kind: "thread" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["active-thread"],
        projectId: fixtureIdentityValues.ProjectId.project,
        projectRoot: "C:/project",
        title: "Active search thread",
        createdAt: 1,
        updatedAt: 10,
        activityAt: 10,
      },
      {
        kind: "turn" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["active-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["active-turn"],
        turnIndex: 0,
        harnessId: "codex",
        nativeLocation: "C:/project",
        nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("active-native"),
        nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("active-turn"),
        state: "completed" as const,
        createdAt: 1,
        startedAt: 1,
        endedAt: 2,
        durationMs: 1,
      },
      {
        kind: "item" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["active-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["active-turn"],
        lifecycle: "completed" as const,
        observedAt: 2,
        item: {
          clientId: "active-user",
          content: [{ text: "midvalue narwhal", text_elements: [], type: "text" as const }],
          id: "active-user",
          type: "userMessage" as const,
        },
      },
      {
        kind: "item" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["active-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["active-turn"],
        lifecycle: "completed" as const,
        observedAt: 3,
        item: {
          id: "active-commentary",
          delivery: null,
          questions: null,
          memoryCitation: null,
          phase: "commentary" as const,
          text: "lowvalue comet",
          type: "agentMessage" as const,
        },
      },
      {
        kind: "item" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["active-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["active-turn"],
        lifecycle: "completed" as const,
        observedAt: 4,
        item: {
          id: "active-final",
          delivery: null,
          questions: null,
          memoryCitation: null,
          phase: "final_answer" as const,
          text: "finalsecret",
          type: "agentMessage" as const,
        },
      },
      {
        kind: "thread" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["settled-thread"],
        projectId: fixtureIdentityValues.ProjectId.project,
        projectRoot: "C:/project",
        title: "Settled archive",
        createdAt: 1,
        updatedAt: 9,
        activityAt: 9,
      },
      {
        kind: "turn" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["settled-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["settled-turn"],
        turnIndex: 0,
        harnessId: "codex",
        nativeLocation: "C:/project",
        nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("settled-native"),
        nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("settled-turn"),
        state: "completed" as const,
        createdAt: 1,
        startedAt: 1,
        endedAt: 2,
        durationMs: 1,
      },
      {
        kind: "item" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["settled-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["settled-turn"],
        lifecycle: "completed" as const,
        observedAt: 2,
        item: {
          clientId: "settled-user",
          content: [{ text: "sleepyhidden badger", text_elements: [], type: "text" as const }],
          id: "settled-user",
          type: "userMessage" as const,
        },
      },
      {
        kind: "item" as const,
        threadId: fixtureIdentityValues.WorkbenchThreadId["settled-thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["settled-turn"],
        lifecycle: "completed" as const,
        observedAt: 3,
        item: {
          id: "settled-commentary",
          delivery: null,
          questions: null,
          memoryCitation: null,
          phase: "commentary" as const,
          text: "sleepyhidden otter",
          type: "agentMessage" as const,
        },
      },
    ];
    await controller.settleTranscript([
      {
        kind: "canonicalWindow",
        contentVersion: 3,
        materializedTurnIds: [fixtureIdentityValues.WorkbenchTurnId["active-turn"]],
        observations: observations.filter((observation) => observation.threadId === "active-thread"),
        threadId: fixtureIdentityValues.WorkbenchThreadId["active-thread"],
      },
      {
        kind: "canonicalWindow",
        contentVersion: 3,
        materializedTurnIds: [fixtureIdentityValues.WorkbenchTurnId["settled-turn"]],
        observations: observations.filter((observation) => observation.threadId === "settled-thread"),
        threadId: fixtureIdentityValues.WorkbenchThreadId["settled-thread"],
      },
    ]);
    await controller.executeTransaction([
      insertRow(coreTables.workbenchThreadLifecycle, {
        agent_status: "completed",
        lifecycle_kind: "completed",
        reason: "agentCompleted",
        request_key: null,
        settled: 0,
        thread_id: "active-thread",
        turn_id: "active-turn",
        updated_at: 10,
      }),
      insertRow(coreTables.workbenchThreadLifecycle, {
        agent_status: "completed",
        lifecycle_kind: "completed",
        reason: "agentCompleted",
        request_key: null,
        settled: 1,
        thread_id: "settled-thread",
        turn_id: "settled-turn",
        updated_at: 9,
      }),
    ]);
    await controller.replaceSearchProjects([
      { id: fixtureIdentityValues.ProjectId.project, name: "Project", rootPath: "C:/project" },
      { id: testProjectIds.other, name: "Other project", rootPath: "C:/other" },
    ]);
    await controller.replaceSearchProjectFiles(fixtureIdentityValues.ProjectId.project, ["src/lowestvalue-needle.ts"]);
    await controller.replaceSearchProjectFiles(testProjectIds.other, ["src/other-only.ts"]);

    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "search" })).results[0]?.title, "Active search thread");
    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "narwhal" })).results[0]?.title, "Active search thread");
    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "comet" })).results[0]?.title, "Active search thread");
    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "settled archive" })).results[0]?.title, "Settled archive");
    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "sleepyhidden" })).results[0]?.title, "Settled archive");
    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "finalsecret" })).results[0]?.title, "Active search thread");
    assert.equal((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "\"lowestvalue\"" })).results[0]?.kind, "file");
    assert.deepEqual((await controller.search({ projectId: fixtureIdentityValues.ProjectId.project, query: "other-only" })).results, []);
    // The search worker indexed nothing of this; only the writer's drained changes can bring it there.
    const history = await controller.queryHistory(HistoryQuerySchema.parse({ action: "search", query: "narwhal" }));
    assert.deepEqual(history.rows.map(row => row.threadId), ["active-thread"]);
}

async function checkInvalidThreadState(controller: WorkbenchDatabaseController) {
    await assert.rejects(controller.commitThreadState({ records: [{
      entryKind: "thread", provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["unadmitted"],
      title: "not committed", activityAt: 1, providerObserved: true,
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      profile: null, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    }] }));
    assert.equal(controller.state, "ready");
    assert.doesNotThrow(() => controller.assertReady());

    assert.deepEqual(await controller.readThreadStateRecords({ selection: "threads", threadIds: [fixtureIdentityValues.WorkbenchThreadId["unadmitted"]] }), []);
    await assert.rejects(controller.readThreadStateActivity(fixtureIdentityValues.ProjectId["project"]), /ownership has not been admitted/);
    assert.equal(controller.state, "ready");
}

async function checkRollbackRetry(controller: WorkbenchDatabaseController, directory: string) {
    const inventory = await controller.start();
    await controller.suspend();
    await assert.rejects(controller.resume(join(directory, "missing-checkpoint.sqlite3")));
    await assert.rejects(controller.getInventory());
    await controller.resume();
    assert.deepEqual(await controller.getInventory(), inventory);
}

async function checkTerminalTurn(controller: WorkbenchDatabaseController) {
    assert.deepEqual(
      await controller.readTranscriptMaterializedTurnIds("thread", ["turn", "missing"]),
      [],
    );
    await controller.settleTranscript([{
      kind: "canonicalWindow",
      contentVersion: 3,
      materializedTurnIds: [fixtureIdentityValues.WorkbenchTurnId["turn"]],
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      observations: [
      {
        kind: "thread",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        projectId: fixtureIdentityValues.ProjectId["project"],
        projectRoot: "C:/project",
        title: "Thread",
        createdAt: 1,
        updatedAt: 1,
        activityAt: 1,
      },
      {
        kind: "turn",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        turnIndex: 0,
        harnessId: "codex",
        nativeLocation: "C:/project",
        nativeThreadId: fixtureIdentityValues.NativeThreadId["thread"],
        nativeTurnId: fixtureIdentityValues.NativeTurnId["turn"],
        state: "completed",
        createdAt: 1,
        startedAt: null,
        endedAt: null,
        durationMs: null,
      },
      ],
    }]);
    assert.equal(controller.state, "ready");
    assert.deepEqual(
      await controller.readTranscriptMaterializedTurnIds("thread", ["missing", "turn", "turn"]),
      ["turn"],
    );
    assert.deepEqual(
      (await controller.readTranscript({ threadId: "thread", turnLimit: 1 }))?.turns.map((turn) => ({
        state: turn.state,
        started_at: turn.started_at,
        ended_at: turn.ended_at,
      })),
      [{ state: "completed", started_at: null, ended_at: null }],
    );
}

async function checkTranscriptItemRange(controller: WorkbenchDatabaseController) {
  await controller.settleTranscript([{
    item: {
      delivery: null,
      id: "worker-message",
      memoryCitation: null,
      phase: "commentary",
      questions: null,
      text: "worker range",
      type: "agentMessage",
    },
    kind: "item",
    lifecycle: "completed",
    observedAt: 2,
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
  }]);
  const range = await controller.readTranscriptItemRange({
    limit: 1,
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
  });
  assert.equal(range?.snapshot.rows.threadItemAssistantMessages[0]?.text, "worker range");
  assert.equal(range?.firstCursor?.itemPosition, 0);
  assert.equal(range?.firstCursor?.turnIndex, 0);
  assert.equal(range?.hasMore, false);
}
