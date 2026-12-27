/* No exports. Tests protect app-state persistence and migration backup lifecycle. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { captureTestOutput } from "../../../test/capture-test-output.mts";

import Database from "better-sqlite3";
import { processLogPrefix } from "workbench-shared/process/process-log";
import {
  insertRow,
  selectRows,
  updateRows,
} from "workbench-shared/database/workbench-database-statements";
import { applyWorkbenchDatabaseSchema } from "workbench-shared/database/schema/schema-history";

import WorkbenchAppStateRepository from "./WorkbenchAppStateRepository.ts";
import {
  APP_STATE_STORED_ATTACHMENT_URL, appStateSchema, appStateTables,
} from "workbench-shared/state/workbench-app-state-schema";
import { preserveWorkbenchDatabaseBackup } from "workbench-shared/database/workbench-database-migration";
import { DaemonIdSchema } from "workbench-shared/workbench/identity";

async function temporaryDatabase(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-app-state-");
  const directory = temporary.path;
  captureTestOutput(context, process.stdout, text =>
    text.startsWith(processLogPrefix("DB")));
  context.after(() => temporary.dispose());
  return path.join(directory, "state.sqlite3");
}

test("durable daemon registrations retain old scoped state when the attached daemon changes", async context => {
  const databasePath = await temporaryDatabase(context);
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    const original = await repository.start();
    const desktop = "4f29787d-5a30-4c4c-9d1f-224913a3468c";
    const laptop = "502902c0-9512-40be-bb06-c65d86ef2029";
    assert.equal(repository.registerDaemon(desktop, true), original);
    repository.commit(revision => [insertRow(appStateTables.projectPreferences, {
      daemon_registration_id: original, project_id: "old-project",
      key: "threadCodeBlockWrap", enabled: 1, boolean_value: 1,
      integer_value: null, text_value: null, deleted: 0, revision,
    })]);
    const remote = repository.registerDaemon(laptop, false);
    assert.equal(repository.registerDaemon(laptop, false), remote);
    assert.notEqual(remote, original);
    assert.equal(repository.registerDaemon(laptop, true), remote);
    assert.equal(repository.daemonRegistrationId, remote);
    assert.deepEqual(repository.readDaemonRegistrations().map(row => ({
      id: row.id, kind: row.kind, daemonId: row.daemonId,
    })).sort((left, right) => left.id.localeCompare(right.id)), [
      { id: original, kind: "remote", daemonId: desktop },
      { id: remote, kind: "local", daemonId: laptop },
    ].sort((left, right) => left.id.localeCompare(right.id)));
    assert.equal(repository.query(selectRows(appStateTables.projectPreferences, {
      where: { daemon_registration_id: original, project_id: "old-project" },
    }))[0]?.boolean_value, 1);
  } finally { await repository.close(); }
});

test("typed global and project preferences survive reopening and retain pre-upgrade settings", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 13 });
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','winter',0,1)").run();
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('fileOpenBehavior','vscode',0,1)").run();
  old.prepare("INSERT INTO daemon_registrations(id,kind,created_at,revision) VALUES ('retained','local',0,1)").run();
  old.prepare("INSERT INTO project_preferences(daemon_registration_id,project_id,key,enabled,boolean_value,deleted,revision) VALUES ('retained','alpha','threadCodeBlockWrap',1,1,0,2)").run();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  const daemon = await repository.start();
  try {
    repository.commit(revision => [
      insertRow(appStateTables.globalPreferences, {
        key: "threadCodeDetails", boolean_value: 1, integer_value: null, text_value: null, deleted: 0, revision,
      }),
      insertRow(appStateTables.projectPreferences, {
        key: "threadCodeDetails", boolean_value: 0, integer_value: null, text_value: null, deleted: 0, revision,
        enabled: 1, daemon_registration_id: daemon, project_id: "alpha",
      }),
      insertRow(appStateTables.globalPreferences, {
        key: "gitPeerSyncMode", boolean_value: null, integer_value: null, text_value: "rebase", deleted: 0, revision,
      }),
      insertRow(appStateTables.logicalProjectPreferences, {
        logical_project_id: "a7ed7187-325c-4d6e-a3fe-d99411829437", key: "gitPeerSyncMode",
        enabled: 1, boolean_value: null, integer_value: null, text_value: "merge", deleted: 0, revision,
      }),
      insertRow(appStateTables.globalPreferences, {
        key: "openSvgFilesWith", boolean_value: null, integer_value: null, text_value: "workbench", deleted: 0, revision,
      }),
      insertRow(appStateTables.logicalProjectPreferences, {
        logical_project_id: "a7ed7187-325c-4d6e-a3fe-d99411829437", key: "openOtherFilesWith",
        enabled: 1, boolean_value: null, integer_value: null, text_value: "none", deleted: 0, revision,
      }),
    ]);
    assert.throws(() => repository.commit(revision => [insertRow(appStateTables.globalPreferences, {
      key: "openMarkdownFilesWith", boolean_value: null, integer_value: null, text_value: "none", deleted: 0, revision,
    })]));
  } finally { await repository.close(); }
  const reopened = new WorkbenchAppStateRepository({ databasePath });
  await reopened.start();
  try {
    assert.equal(reopened.query(selectRows(appStateTables.globalPreferences, { where: { key: "theme" } }))[0]?.text_value, "winter");
    assert.equal(reopened.query(selectRows(appStateTables.globalPreferences, { where: { key: "threadCodeDetails" } }))[0]?.boolean_value, 1);
    assert.equal(reopened.query(selectRows(appStateTables.globalPreferences, { where: { key: "gitPeerSyncMode" } }))[0]?.text_value, "rebase");
    assert.equal(reopened.query(selectRows(appStateTables.globalPreferences, { where: { key: "fileOpenBehavior" } }))[0]?.text_value, "vscode");
    assert.equal(reopened.query(selectRows(appStateTables.globalPreferences, { where: { key: "openSvgFilesWith" } }))[0]?.text_value, "workbench");
    assert.equal(reopened.query(selectRows(appStateTables.logicalProjectPreferences, {
      where: { logical_project_id: "a7ed7187-325c-4d6e-a3fe-d99411829437", key: "openOtherFilesWith" },
    }))[0]?.text_value, "none");
    const syncOverride = reopened.query(selectRows(appStateTables.logicalProjectPreferences, {
      where: { logical_project_id: "a7ed7187-325c-4d6e-a3fe-d99411829437", key: "gitPeerSyncMode" },
    }))[0];
    assert.equal(syncOverride?.text_value, "merge");
    assert.equal(syncOverride?.enabled, 1);
    const project = reopened.query(selectRows(appStateTables.projectPreferences, { where: { key: "threadCodeDetails" } }))[0];
    assert.equal(project?.boolean_value, 0);
    assert.equal(project?.enabled, 1);
    assert.equal(project?.project_id, "alpha");
    const retained = reopened.query(selectRows(appStateTables.projectPreferences, { where: { key: "threadCodeBlockWrap" } }))[0];
    assert.equal(retained?.boolean_value, 1);
    assert.equal(retained?.enabled, 1);
    assert.equal(retained?.daemon_registration_id, "retained");
  } finally { await reopened.close(); }
});

test("favourite provider references retain standalone favourites across the upgrade", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 7 });
  old.prepare("INSERT INTO model_preferences(harness, model_id, favourite, deleted, revision) VALUES ('copilot', 'retained', 1, 0, 8)").run();
  const before = old.prepare("SELECT * FROM model_preferences").all();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    assert.deepEqual(repository.query(selectRows(appStateTables.modelPreferences)), before);
    assert.throws(() => repository.executeTransaction([
      insertRow(appStateTables.modelPreferences, { harness: "codex", model_id: "unadmitted", favourite: 1, deleted: 0, revision: 9 }),
    ]), /FOREIGN KEY/);
    const stored = new Database(databasePath, { readonly: true });
    try {
      assert.deepEqual(stored.prepare("SELECT id FROM workbench_harnesses").all(), [{ id: "copilot" }]);
      assert.deepEqual(stored.pragma("foreign_key_check"), []);
    } finally { stored.close(); }
  } finally { await repository.close(); }
});

test("model preferences upgrade v6 without losing existing preferences or the backup", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 6 });
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','winter',0,1)").run();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    assert.deepEqual(repository.query(selectRows(appStateTables.modelPreferences)), []);
    assert.equal(repository.query(selectRows(appStateTables.globalPreferences))[0]?.text_value, "winter");
    const backups = path.join(path.dirname(databasePath), "backups", path.basename(databasePath));
    const files = await fs.readdir(backups);
    assert.equal(files.length, 1);
    const backup = new Database(path.join(backups, files[0]!), { readonly: true });
    try {
      assert.equal(backup.pragma("user_version", { simple: true }), 6);
      assert.deepEqual(backup.prepare("SELECT text_value FROM global_preferences WHERE key='theme'").get(), { text_value: "winter" });
    } finally { backup.close(); }
  } finally { await repository.close(); }
});

test("logical project preferences upgrade alongside retained physical preferences", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 17 });
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','winter',0,1)").run();
  old.prepare("INSERT INTO daemon_registrations(id,kind,created_at,revision) VALUES ('retained','local',0,1)").run();
  old.prepare("INSERT INTO project_preferences(daemon_registration_id,project_id,key,enabled,text_value,deleted,revision) VALUES ('retained','folder','theme',1,'default',0,2)").run();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    assert.deepEqual(repository.query(selectRows(appStateTables.logicalProjectPreferences)), []);
    assert.equal(repository.query(selectRows(appStateTables.projectPreferences))[0]?.project_id, "folder");
    repository.commit(revision => [insertRow(appStateTables.logicalProjectPreferences, {
      logical_project_id: "112f7e1e-81b6-4c30-bdc0-f83475981001",
      key: "theme", enabled: 1, text_value: "magical-girl", boolean_value: null,
      integer_value: null, deleted: 0, revision,
    })]);
    assert.equal(repository.query(selectRows(appStateTables.logicalProjectPreferences))[0]?.text_value, "magical-girl");
    assert.equal(repository.query(selectRows(appStateTables.globalPreferences))[0]?.text_value, "winter");
  } finally { await repository.close(); }
});

test("model disclosure table upgrades v16 without disturbing existing app preferences", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 16 });
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','winter',0,1)").run();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    assert.deepEqual(repository.query(selectRows(appStateTables.modelGroupDisclosures)), []);
    assert.equal(repository.query(selectRows(appStateTables.globalPreferences))[0]?.text_value, "winter");
    const backupDirectory = path.join(path.dirname(databasePath), "backups", path.basename(databasePath));
    const backups = await fs.readdir(backupDirectory);
    assert.equal(backups.length, 1);
    const backup = new Database(path.join(backupDirectory, backups[0]!), { readonly: true });
    try {
      assert.equal(backup.pragma("user_version", { simple: true }), 16);
    } finally { backup.close(); }
  } finally { await repository.close(); }
});

test("stored draft images move into attachment chunks, keep inline ones, and the old blob tables retire", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 38 });
  old.prepare("INSERT INTO daemon_registrations(id,kind,created_at,revision) VALUES ('retained','local',0,1)").run();
  old.prepare("INSERT INTO composer_drafts(daemon_registration_id,project_id,thread_id,text,updated_at,deleted,revision) VALUES ('retained','project','thread','saved',1,0,2)").run();
  old.prepare("INSERT INTO composer_draft_attachments(daemon_registration_id,project_id,thread_id,id,url,position) VALUES ('retained','project','thread','stored','workbench:stored-image',0)").run();
  old.prepare("INSERT INTO composer_draft_attachments(daemon_registration_id,project_id,thread_id,id,url,position) VALUES ('retained','project','thread','inline','data:image/png;base64,YQ==',1)").run();
  old.prepare("INSERT INTO composer_draft_image_content(daemon_registration_id,project_id,thread_id,attachment_id,media_type,content) VALUES ('retained','project','thread','stored','image/webp',?)").run(Buffer.from([1, 2, 3]));
  old.prepare("INSERT INTO questionnaire_drafts(daemon_registration_id,project_id,thread_id,request_key,updated_at,deleted,revision) VALUES ('retained','project','thread','question',1,0,3)").run();
  old.prepare("INSERT INTO questionnaire_draft_attachments(daemon_registration_id,project_id,thread_id,request_key,key,url,position) VALUES ('retained','project','thread','question','answer','workbench:stored-image',0)").run();
  old.prepare("INSERT INTO questionnaire_draft_image_content(daemon_registration_id,project_id,thread_id,request_key,attachment_id,media_type,content) VALUES ('retained','project','thread','question','answer','image/png',?)").run(Buffer.from([9]));
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    const attachments = repository.query(selectRows(appStateTables.composerDraftAttachments, { orderBy: [{ column: "position" }] }));
    assert.deepEqual(attachments.map(row => [row.id, row.url, row.kind, row.media_type, row.bytes]), [
      ["stored", APP_STATE_STORED_ATTACHMENT_URL, "image", "image/webp", 3],
      ["inline", "data:image/png;base64,YQ==", "image", null, null],
    ]);
    assert.deepEqual(repository.query(selectRows(appStateTables.composerDraftAttachmentChunks))
      .map(row => [row.attachment_id, row.chunk_index, Buffer.from(row.content)]), [["stored", 0, Buffer.from([1, 2, 3])]]);
    const answer = repository.query(selectRows(appStateTables.questionnaireDraftAttachments))[0];
    assert.deepEqual([answer?.url, answer?.media_type, answer?.bytes], [APP_STATE_STORED_ATTACHMENT_URL, "image/png", 1]);
    assert.deepEqual(repository.query(selectRows(appStateTables.questionnaireDraftAttachmentChunks))
      .map(row => Buffer.from(row.content)), [Buffer.from([9])]);
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%draft_image_content'").all().length, 0);
    } finally { database.close(); }
  } finally { await repository.close(); }
});

test("thread docks become view docks keyed by their thread, and the old table retires", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 46 });
  old.prepare("INSERT INTO thread_docks(thread_id,tabs,open,edge,mode,width,height,deleted,revision) VALUES ('t1','>*/git',1,'bottom','theatre',500,300,0,7)").run();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    assert.deepEqual(repository.query(selectRows(appStateTables.viewDocks)).map(row => ({ ...row })), [
      { view: "thread:t1", tabs: ">*/git", open: 1, edge: "bottom", mode: "theatre", width: 500, height: 300, deleted: 0, revision: 7 },
    ]);
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE name = 'thread_docks'").all().length, 0);
    } finally { database.close(); }
  } finally { await repository.close(); }
});

test("v21 composer drafts survive the reference table upgrade", async context => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 21 });
  old.prepare("INSERT INTO daemon_registrations(id,kind,created_at,revision) VALUES ('retained','local',0,1)").run();
  old.prepare(
    "INSERT INTO composer_drafts(daemon_registration_id,project_id,thread_id,text,updated_at,deleted,revision) "
    + "VALUES ('retained','project','thread','saved',1,0,2)",
  ).run();
  old.close();

  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await repository.start();
    assert.equal(repository.query(selectRows(appStateTables.composerDrafts))[0]?.text, "saved");
    assert.deepEqual(repository.query(selectRows(appStateTables.composerDraftReferences)), []);
  } finally { await repository.close(); }
});

test("app startup preserves its pre-upgrade database even when closed during opening", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 1 });
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','retained',0,1)").run();
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    const started = repository.start();
    const closed = repository.close();
    await started;
    await closed;
    const directory = path.join(path.dirname(databasePath), "backups", path.basename(databasePath));
    const files = await fs.readdir(directory).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    assert.equal(files.length, 1, "startup must preserve one pre-upgrade backup");
    const backup = new Database(path.join(directory, files[0]!), { readonly: true, fileMustExist: true });
    try {
      assert.equal(backup.pragma("user_version", { simple: true }), 1);
      assert.deepEqual(backup.prepare("SELECT text_value FROM global_preferences WHERE key='theme'").get(), { text_value: "retained" });
    } finally {
      backup.close();
    }
  } finally {
    await repository.close();
  }
});

test("app migration cannot run before the branch retains its rollback checkpoint", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 1 });
  old.close();
  const repository = new WorkbenchAppStateRepository({ databasePath });
  try {
    await assert.rejects(repository.start(() => {
      throw new Error("app checkpoint was not retained");
    }), /app checkpoint was not retained/u);
  } finally {
    await repository.close();
  }
  const inspection = new Database(databasePath, { readonly: true });
  try { assert.equal(inspection.pragma("user_version", { simple: true }), 1); }
  finally { inspection.close(); }
});

test("the retained app repository restores schema, data and registration before a later reload", async context => {
  const databasePath = await temporaryDatabase(context);
  const repository = new WorkbenchAppStateRepository({ databasePath });
  const registration = await repository.start();
  await repository.close();
  const candidate = new Database(databasePath);
  let checkpoint: string;
  try {
    candidate.exec("CREATE TABLE rollback_evidence(legacy TEXT); INSERT INTO rollback_evidence VALUES ('retained')");
    checkpoint = await preserveWorkbenchDatabaseBackup(candidate, path.join(path.dirname(databasePath), "rollback"));
    candidate.exec("DROP TABLE rollback_evidence; CREATE TABLE candidate_only(value TEXT)");
    const version = candidate.pragma("user_version", { simple: true }) as number;
    candidate.pragma(`user_version = ${version + 1}`);
  } finally { candidate.close(); }
  try {
    assert.equal(await repository.resume(checkpoint), registration);
    const inspection = new Database(databasePath, { readonly: true });
    try {
      assert.deepEqual(inspection.prepare("SELECT legacy FROM rollback_evidence").all(), [{ legacy: "retained" }]);
      assert.equal(inspection.prepare("SELECT name FROM sqlite_schema WHERE name = 'candidate_only'").get(), undefined);
    } finally { inspection.close(); }
    await repository.close();
    assert.equal(await repository.resume(), registration);
  } finally { await repository.close(); }
});

test("the local daemon registration remains stable across app restarts", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const first = new WorkbenchAppStateRepository({ databasePath, now: () => 10 });
  const firstId = await first.start();
  await first.close();

  const second = new WorkbenchAppStateRepository({ databasePath, now: () => 20 });
  const secondId = await second.start();
  await second.close();

  assert.equal(secondId, firstId);
});

test("remembered daemons survive restarts and a peer or daemon keeps only its newest identity", async context => {
  const databasePath = await temporaryDatabase(context);
  const daemonA = DaemonIdSchema.parse("4f29787d-5a30-4c4c-9d1f-224913a3468c");
  const daemonB = DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2029");
  const first = new WorkbenchAppStateRepository({ databasePath });
  await first.start();
  first.rememberDaemon({ daemonId: daemonA, peerNodeId: "velvet-node", hostname: "velvet" });
  first.rememberDaemon({ daemonId: daemonB, peerNodeId: "velvet-node", hostname: "velvet" });
  first.rememberDaemon({ daemonId: daemonB, peerNodeId: "moved-node", hostname: "moved" });
  await first.close();

  const second = new WorkbenchAppStateRepository({ databasePath });
  await second.start();
  try {
    assert.deepEqual(second.readKnownDaemons(), [{ daemonId: daemonB, peerNodeId: "moved-node", hostname: "moved" }]);
  } finally { await second.close(); }
});

for (const rejectCheckpoint of [false, true]) {
  test(`app startup recovers a newer database before serving (reject checkpoint: ${rejectCheckpoint})`, async context => {
    const databasePath = await temporaryDatabase(context);
    const repository = new WorkbenchAppStateRepository({ databasePath });
    const registration = await repository.start();
    await repository.close();
    const candidate = new Database(databasePath);
    const backups = path.join(path.dirname(databasePath), "backups", path.basename(databasePath));
    try {
      candidate.exec("CREATE TABLE recovery_evidence(value TEXT); INSERT INTO recovery_evidence VALUES ('original')");
      await preserveWorkbenchDatabaseBackup(candidate, backups);
      candidate.exec("UPDATE recovery_evidence SET value = 'failed-upgrade'");
      candidate.pragma(`user_version = ${appStateSchema.currentVersion + 1}`);
    } finally { candidate.close(); }
    let archive = "";
    const diagnostics: string[] = [];
    repository.configureDiagnostics((level, message) => {
      if (level === "info") diagnostics.push(message);
    });
    try {
      const opening = repository.start(archivePath => {
        archive = archivePath;
        if (rejectCheckpoint) throw new Error("recovery checkpoint rejected");
      });
      if (rejectCheckpoint) await assert.rejects(opening, /recovery checkpoint rejected/);
      else assert.equal(await opening, registration);
      assert.ok(diagnostics.some(message => message.includes("backup")));
      if (!rejectCheckpoint) assert.ok(diagnostics.some(message => message.includes("restored schema")));
      assert.equal(path.dirname(archive), path.join(backups, "failed-upgrades"));
      const inspection = new Database(databasePath, { readonly: true });
      const archived = new Database(archive, { readonly: true });
      try {
        assert.deepEqual(inspection.prepare("SELECT value FROM recovery_evidence").get(), {
          value: rejectCheckpoint ? "failed-upgrade" : "original",
        });
        assert.deepEqual(archived.prepare("SELECT value FROM recovery_evidence").get(), { value: "failed-upgrade" });
      } finally { inspection.close(); archived.close(); }
    } finally { await repository.close(); }
  });
}

test("repositories sharing one data root reopen the same app state", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-installation-state-");
  const directory = temporary.path;
  const dataRootPath = path.join(directory, "data");
  const first = new WorkbenchAppStateRepository({ dataRootPath });
  let second: WorkbenchAppStateRepository | null = null;
  try {
    const firstId = await first.start();
    first.executeTransaction([insertRow(appStateTables.globalPreferences, {
      key: "theme", text_value: "dark", deleted: 0, revision: 1,
    })]);
    await first.close();
    second = new WorkbenchAppStateRepository({ dataRootPath });
    assert.equal(await second.start(), firstId);
    assert.equal(second.query(selectRows(appStateTables.globalPreferences))[0]?.text_value, "dark");
  } finally {
    await Promise.all([first.close(), second?.close()]);
    await temporary.dispose();
  }
});

test("daemon-scoped state rejects an unknown app registration", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const repository = new WorkbenchAppStateRepository({ databasePath });
  await repository.start();
  assert.throws(() => repository.executeTransaction([
    insertRow(appStateTables.projectExpandedDirectories, {
      daemon_registration_id: "missing",
      deleted: 0,
      path: "src",
      project_id: "project",
      revision: 1,
    }),
  ]), /FOREIGN KEY constraint failed/u);
  await repository.close();
});

test("checked scalar families reject value columns that do not match their key", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const database = new Database(databasePath);
  applyWorkbenchDatabaseSchema(database, appStateSchema);
  assert.throws(() => database.prepare(`
    INSERT INTO global_preferences(
      key, boolean_value, integer_value, text_value, deleted, revision
    ) VALUES ('theme', 1, NULL, NULL, 0, 1)
  `).run(), /CHECK constraint failed/u);
  database.close();
});

test("obsolete pin placement is removed across scopes without losing other preferences", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 18 });
  old.prepare("INSERT INTO daemon_registrations(id,kind,created_at,revision) VALUES ('retained','local',0,1)").run();
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('selectedProjectPinPlacement','threads-section',0,1)").run();
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','winter',0,1)").run();
  old.prepare("INSERT INTO project_preferences(daemon_registration_id,project_id,key,enabled,text_value,deleted,revision) VALUES ('retained','folder','selectedProjectPinPlacement',1,'pinned-section',0,1)").run();
  old.prepare("INSERT INTO project_preferences(daemon_registration_id,project_id,key,enabled,text_value,deleted,revision) VALUES ('retained','folder','theme',1,'default',0,1)").run();
  old.prepare("INSERT INTO logical_project_preferences(logical_project_id,key,enabled,text_value,deleted,revision) VALUES ('112f7e1e-81b6-4c30-bdc0-f83475981001','selectedProjectPinPlacement',1,'threads-section',0,1)").run();
  old.prepare("INSERT INTO logical_project_preferences(logical_project_id,key,enabled,text_value,deleted,revision) VALUES ('112f7e1e-81b6-4c30-bdc0-f83475981001','theme',1,'magical-girl',0,1)").run();
  old.close();

  const repository = new WorkbenchAppStateRepository({ databasePath });
  await repository.start();
  await repository.close();

  const upgraded = new Database(databasePath);
  try {
    for (const [table, expectedTheme] of [
      ["global_preferences", "winter"],
      ["project_preferences", "default"],
      ["logical_project_preferences", "magical-girl"],
    ]) {
      assert.deepEqual(upgraded.prepare(`SELECT key,text_value,revision FROM ${table}`).all(), [
        { key: "theme", text_value: expectedTheme, revision: 1 },
      ]);
    }
    assert.throws(() => upgraded.prepare(
      "INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('selectedProjectPinPlacement','threads-section',0,2)",
    ).run(), /CHECK constraint failed/u);
    assert.throws(() => upgraded.prepare(
      "INSERT INTO project_preferences(daemon_registration_id,project_id,key,enabled,text_value,deleted,revision) VALUES ('retained','folder','selectedProjectPinPlacement',1,'threads-section',0,2)",
    ).run(), /CHECK constraint failed/u);
    assert.throws(() => upgraded.prepare(
      "INSERT INTO logical_project_preferences(logical_project_id,key,enabled,text_value,deleted,revision) VALUES ('112f7e1e-81b6-4c30-bdc0-f83475981001','selectedProjectPinPlacement',1,'threads-section',0,2)",
    ).run(), /CHECK constraint failed/u);
  } finally { upgraded.close(); }
});

test("dead live-activity disclosure is removed while proposal disclosure becomes storable", async (context) => {
  const databasePath = await temporaryDatabase(context);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 19 });
  old.prepare("INSERT INTO global_preferences(key,boolean_value,deleted,revision) VALUES ('threadLiveActivityOpen',1,0,1)").run();
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','winter',0,1)").run();
  old.close();

  const repository = new WorkbenchAppStateRepository({ databasePath });
  await repository.start();
  await repository.close();

  const upgraded = new Database(databasePath);
  try {
    assert.deepEqual(upgraded.prepare("SELECT key,text_value,revision FROM global_preferences").all(), [
      { key: "theme", text_value: "winter", revision: 1 },
    ]);
    upgraded.prepare("INSERT INTO global_preferences(key,boolean_value,deleted,revision) VALUES ('threadGitArcProposalsOpen',0,0,2)").run();
    assert.throws(() => upgraded.prepare(
      "INSERT INTO global_preferences(key,boolean_value,deleted,revision) VALUES ('threadLiveActivityOpen',1,0,3)",
    ).run(), /CHECK constraint failed/u);
  } finally { upgraded.close(); }
});

test("backup creates a complete independent app-state database", async (context) => {
  const sourcePath = await temporaryDatabase(context);
  const backupPath = path.join(path.dirname(sourcePath), "backup.sqlite3");
  const source = new WorkbenchAppStateRepository({ databasePath: sourcePath });
  await source.start();
  source.commit((revision) => [
    insertRow(appStateTables.globalPreferences, {
      boolean_value: 1,
      deleted: 0,
      integer_value: null,
      key: "composerSpellCheck",
      revision,
      text_value: null,
    }),
  ]);

  await source.backupTo(backupPath);
  const backup = new WorkbenchAppStateRepository({ databasePath: backupPath });
  await backup.start();
  assert.deepEqual(backup.currentVersion(), source.currentVersion());
  assert.equal(
    backup.query(selectRows(appStateTables.globalPreferences, {
      where: { key: "composerSpellCheck" },
    }))[0]?.boolean_value,
    1,
  );

  source.commit((revision) => [updateRows(
    appStateTables.globalPreferences,
    { boolean_value: 0, revision },
    { key: "composerSpellCheck" },
  )]);
  assert.equal(
    backup.query(selectRows(appStateTables.globalPreferences, {
      where: { key: "composerSpellCheck" },
    }))[0]?.boolean_value,
    1,
  );
  await backup.close();
  await source.close();
});
