/*
 * No exports. Tests protect shared workspace reads, browser isolation, seed refresh, failure cleanup and disposal.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { captureTestOutput } from "../../../test/capture-test-output.mts";
import Database from "better-sqlite3";

import { applyWorkbenchDatabaseSchema } from "workbench-shared/database/schema/schema-history";
import { appStateSchema } from "workbench-shared/state/workbench-app-state-schema";
import { projectWorkbenchClientStateRows } from "workbench-shared/state/workbench-client-state-projection";
import type { WorkbenchClientStateRecord } from "workbench-shared/state/workbench-client-state";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import { processLogPrefix } from "workbench-shared/process/process-log";
import { preserveWorkbenchDatabaseBackup } from "workbench-shared/database/workbench-database-migration";
import { testProjectIds } from "workbench-shared/workbench/test-identities";

import WorkbenchAppStateRepository from "./WorkbenchAppStateRepository.ts";
import WorkbenchAppStateController from "./WorkbenchAppStateController.ts";
import WorkbenchBrowserStateRegistry from "./WorkbenchBrowserStateRegistry.ts";

const BROWSER_A = "10000000-0000-4000-8000-000000000001";
const BROWSER_B = "20000000-0000-4000-8000-000000000002";
const BROWSER_C = "30000000-0000-4000-8000-000000000003";
const BROWSER_D = "40000000-0000-4000-8000-000000000004";

test("connections sharing browser state share workspace projection until its revision changes", async context => {
  const { registry } = await fixture(context);
  const bind = context.mock.method(WorkbenchAppStateController.prototype, "bindDaemons");
  const reads = await Promise.all(Array.from({ length: 3 }, () => registry.readWorkspaceBrowser(undefined, [])));
  assert.equal(bind.mock.callCount(), 1, "simultaneous connections must not repeat binding and projection");
  assert.deepEqual(reads[1], reads[0]);
  assert.deepEqual(reads[2], reads[0]);
  await registry.readWorkspaceBrowser(undefined, []);
  assert.equal(bind.mock.callCount(), 1, "an unchanged revision needs no new workspace projection");

  await registry.mutateBrowser(undefined, { action: "put", record: {
    kind: "lastProjectSelection", selectedProjectIds: [LogicalProjectIdSchema.parse(testProjectIds.project)],
  } });
  const next = await registry.readWorkspaceBrowser(undefined, []);
  assert.ok(next.revision > reads[0]!.revision);
  assert.deepEqual(records(next).find(record => record.kind === "lastProjectSelection")?.selectedProjectIds,
    [testProjectIds.project]);
  assert.equal(bind.mock.callCount(), 2);
});

test("shared workspace reads isolate browser identities and adopt changed bindings", async context => {
  const { registry } = await fixture(context);
  await Promise.all([registry.readWorkspaceBrowser(BROWSER_A, []), registry.readWorkspaceBrowser(BROWSER_B, [])]);
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: {
    kind: "lastProjectSelection", selectedProjectIds: [],
  } });
  assert.deepEqual(records(await registry.readWorkspaceBrowser(BROWSER_A, []))
    .find(record => record.kind === "lastProjectSelection")?.selectedProjectIds, []);
  assert.equal(records(await registry.readWorkspaceBrowser(BROWSER_B, []))
    .some(record => record.kind === "lastProjectSelection"), false);

  const daemonId = DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2029");
  const source = { daemonId, attachedLocal: false };
  const bound = await registry.readWorkspaceBrowser(BROWSER_A, [source]);
  const registration = bound.registrations?.find(item => item.daemonId === daemonId);
  assert.ok(registration);
  const adopted = await registry.readWorkspaceBrowser(BROWSER_A, [{
    ...source, aliases: [{ alias: "old/path", projectId: testProjectIds.project }],
  }]);
  assert.deepEqual(adopted.projectAliases?.find(item => item.daemonRegistrationId === registration.id)?.aliases,
    [{ alias: "old/path", projectId: testProjectIds.project }]);
});

test("failed shared workspace reads can retry and closed stores cannot serve retained snapshots", async context => {
  const { registry } = await fixture(context);
  // dxlint-ignore es-unbound-method -- rebound by bind.apply
  const bind = WorkbenchAppStateController.prototype.bindDaemons;
  let fail = true;
  context.mock.method(WorkbenchAppStateController.prototype, "bindDaemons", function (
    this: WorkbenchAppStateController, ...args: Parameters<typeof bind>
  ) {
    if (fail) { fail = false; return Promise.reject(new Error("binding unavailable")); }
    return bind.apply(this, args);
  });
  await assert.rejects(registry.readWorkspaceBrowser(undefined, []), /binding unavailable/);
  const recovered = await registry.readWorkspaceBrowser(undefined, []);
  assert.equal(recovered.kind, "snapshot");
  await registry.close();
  await assert.rejects(registry.readWorkspaceBrowser(undefined, []), /registry is closed/);
});

test("a superseded workspace read cannot discard a newer revision after failing", async context => {
  const { registry } = await fixture(context);
  const entered = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Awaited<ReturnType<WorkbenchAppStateController["bindDaemons"]>>>();
  // dxlint-ignore es-unbound-method -- rebound by original.apply
  const original = WorkbenchAppStateController.prototype.bindDaemons;
  let first = true;
  const bind = context.mock.method(WorkbenchAppStateController.prototype, "bindDaemons", function (
    this: WorkbenchAppStateController, ...args: Parameters<typeof original>
  ) {
    if (first) {
      first = false;
      entered.resolve();
      return stalled.promise;
    }
    return original.apply(this, args);
  });
  const retired = assert.rejects(registry.readWorkspaceBrowser(undefined, []), /old binding failed/);
  await entered.promise;
  await registry.mutateBrowser(undefined, { action: "put", record: {
    kind: "lastProjectSelection", selectedProjectIds: [],
  } });
  const current = await registry.readWorkspaceBrowser(undefined, []);
  stalled.reject(new Error("old binding failed"));
  await retired;
  const retained = await registry.readWorkspaceBrowser(undefined, []);
  assert.deepEqual(retained, current);
  assert.deepEqual(records(retained).find(record => record.kind === "lastProjectSelection")?.selectedProjectIds, []);
  assert.equal(bind.mock.callCount(), 2);
});

test("retirement cancels an opening browser store without treating cancellation as failed disposal", async context => {
  const { registry, shared } = await fixture(context);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const backup = shared.backupTo.bind(shared);
  context.mock.method(shared, "backupTo", async (destination: string) => {
    entered.resolve();
    await release.promise;
    return backup(destination);
  });
  const reading = registry.readBrowser(BROWSER_A);
  const rejected = assert.rejects(reading, /registry is closed/);
  await entered.promise;
  const closing = registry.close();
  release.resolve();
  await Promise.all([closing, rejected]);
});

test("voice enabled preference remains browser-local and survives reopening", async context => {
  const { directory, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await registry.readBrowser(BROWSER_B);
  const record = { kind: "globalPreference" as const, preference: { key: "voiceInputEnabled" as const, value: false } };
  await registry.mutateBrowser(BROWSER_A, { action: "put", record });
  assert.ok(records(await registry.readBrowser(BROWSER_A)).some(item => item.kind === "globalPreference" && item.preference.key === "voiceInputEnabled" && item.preference.value === false));
  assert.ok(!records(await registry.readBrowser(BROWSER_B)).some(item => item.kind === "globalPreference" && item.preference.key === "voiceInputEnabled"));
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    assert.ok(records(await reopened.readBrowser(BROWSER_A)).some(item => item.kind === "globalPreference" && item.preference.key === "voiceInputEnabled" && item.preference.value === false));
  } finally { await reopened.close(); }
});

test("logical project preference seeds a later browser without becoming a per-browser draft", async context => {
  const { registry } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  const logicalProjectId = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981001");
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: {
    kind: "logicalProjectPreference", logicalProjectId,
    preference: { key: "theme", enabled: true, value: "winter" },
  } });
  const read = records(await registry.readBrowser(BROWSER_B));
  assert.ok(read.some(record => record.kind === "logicalProjectPreference"
    && record.logicalProjectId === logicalProjectId && record.preference.key === "theme"
    && record.preference.value === "winter"));
});

test("gone logical projects leave shared and dormant browser stores when those stores next open", async context => {
  const { directory, registry, shared } = await fixture(context);
  const live = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981001");
  const gone = LogicalProjectIdSchema.parse("a12f7e1e-81b6-4c30-bdc0-f83475981002");
  for (const logicalProjectId of [live, gone]) {
    for (const browser of [undefined, BROWSER_A]) await registry.mutateBrowser(browser, { action: "put", record: {
      kind: "logicalProjectPreference", logicalProjectId, preference: { key: "theme", enabled: true, value: "winter" },
    } });
  }
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    await reopened.forgetLogicalProjects(new Set([live]));
    for (const browser of [undefined, BROWSER_A]) {
      assert.deepEqual(records(await reopened.readBrowser(browser)).flatMap(record =>
        record.kind === "logicalProjectPreference" ? [record.logicalProjectId] : []), [live]);
    }
  } finally { await reopened.close(); }
});

test("last project selection survives browser reopening without seeding another browser", async context => {
  const { directory, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  const first = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981001");
  const second = LogicalProjectIdSchema.parse("a12f7e1e-81b6-4c30-bdc0-f83475981002");
  const record = { kind: "lastProjectSelection" as const, selectedProjectIds: [second, first] };
  await registry.mutateBrowser(BROWSER_A, { action: "put", record });

  assert.deepEqual(records(await registry.readBrowser(BROWSER_A))
    .find(item => item.kind === "lastProjectSelection"), record);
  assert.equal(records(await registry.readBrowser(BROWSER_B))
    .some(item => item.kind === "lastProjectSelection"), false);

  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, {
    browserStateDirectoryPath: path.join(directory, "browser-state"),
  });
  reopened.start();
  try {
    assert.deepEqual(records(await reopened.readBrowser(BROWSER_A))
      .find(item => item.kind === "lastProjectSelection"), record);
  } finally { await reopened.close(); }
});

test("model group disclosures persist independently across browser reopening", async context => {
  const { directory, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await registry.readBrowser(BROWSER_B);
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: {
    kind: "modelGroupDisclosure", groupId: "provider:codex", open: false,
  } });
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: {
    kind: "modelGroupDisclosure", groupId: "provider:opencode:opencode-go", open: false,
  } });
  const disclosures = async (owner: WorkbenchBrowserStateRegistry, browser: string) =>
    records(await owner.readBrowser(browser))
      .filter(record => record.kind === "modelGroupDisclosure")
      .sort((a, b) => a.groupId.localeCompare(b.groupId));
  assert.deepEqual(await disclosures(registry, BROWSER_B), []);
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    assert.deepEqual(await disclosures(reopened, BROWSER_A), [
      { kind: "modelGroupDisclosure", groupId: "provider:codex", open: false },
      { kind: "modelGroupDisclosure", groupId: "provider:opencode:opencode-go", open: false },
    ]);
    await reopened.mutateBrowser(BROWSER_A, { action: "put", record: {
      kind: "modelGroupDisclosure", groupId: "provider:codex", open: true,
    } });
    assert.deepEqual(await disclosures(reopened, BROWSER_A), [
      { kind: "modelGroupDisclosure", groupId: "provider:codex", open: true },
      { kind: "modelGroupDisclosure", groupId: "provider:opencode:opencode-go", open: false },
    ]);
  } finally { await reopened.close(); }
});

test("hidden limit allowances persist per browser across reopening until shown again", async context => {
  const { directory, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await registry.readBrowser(BROWSER_B);
  const fable = { kind: "hiddenLimitAllowance", harness: "claude", models: "fable" } as const;
  const sonnet = { kind: "hiddenLimitAllowance", harness: "claude", models: "sonnet" } as const;
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: fable });
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: sonnet });
  const hidden = async (owner: WorkbenchBrowserStateRegistry, browser: string) =>
    records(await owner.readBrowser(browser))
      .filter(record => record.kind === "hiddenLimitAllowance")
      .sort((a, b) => a.models.localeCompare(b.models));
  assert.deepEqual(await hidden(registry, BROWSER_B), []);
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    assert.deepEqual(await hidden(reopened, BROWSER_A), [fable, sonnet]);
    await reopened.mutateBrowser(BROWSER_A, { action: "delete", identity: fable });
    assert.deepEqual(await hidden(reopened, BROWSER_A), [sonnet]);
    await reopened.mutateBrowser(BROWSER_A, { action: "put", record: fable });
    assert.deepEqual(await hidden(reopened, BROWSER_A), [fable, sonnet]);
  } finally { await reopened.close(); }
});

test("folded project folders persist per browser across reopening until unfolded", async context => {
  const { directory, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await registry.readBrowser(BROWSER_B);
  const wb = ProjectIdSchema.parse("wb");
  const tower = { kind: "foldedProjectFolder", folder: { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002"), projectId: wb } } as const;
  const noisybox = { kind: "foldedProjectFolder", folder: { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001"), projectId: wb } } as const;
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: tower });
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: noisybox });
  const folded = async (owner: WorkbenchBrowserStateRegistry, browser: string) =>
    records(await owner.readBrowser(browser))
      .filter(record => record.kind === "foldedProjectFolder")
      .sort((a, b) => a.folder.daemonId.localeCompare(b.folder.daemonId));
  assert.deepEqual(await folded(registry, BROWSER_B), []);
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    assert.deepEqual(await folded(reopened, BROWSER_A), [noisybox, tower]);
    await reopened.mutateBrowser(BROWSER_A, { action: "delete", identity: tower });
    assert.deepEqual(await folded(reopened, BROWSER_A), [noisybox]);
  } finally { await reopened.close(); }
});

test("committed browser-state writes notify both tabs of that browser without waking another browser", async context => {
  const { registry } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await registry.readBrowser(BROWSER_B);
  const first: number[] = [];
  const second: number[] = [];
  const other: number[] = [];
  const releaseFirst = registry.subscribeBrowser(BROWSER_A, revision => first.push(revision));
  const releaseSecond = registry.subscribeBrowser(BROWSER_A, revision => second.push(revision));
  const releaseOther = registry.subscribeBrowser(BROWSER_B, revision => other.push(revision));
  try {
    const saved = await registry.mutateBrowser(BROWSER_A, { action: "put", record: {
      kind: "globalPreference", preference: { key: "theme", value: "winter" },
    } });
    assert.deepEqual(first, [saved.revision]);
    assert.deepEqual(second, [saved.revision]);
    assert.deepEqual(other, []);
  } finally {
    releaseFirst();
    releaseSecond();
    releaseOther();
  }
});

test("a remote registration's project remap notifies its browser after commit", async context => {
  const { registry } = await fixture(context);
  const { registrationId } = await registry.registerBrowserDaemon(BROWSER_A,
    DaemonIdSchema.parse("d9f2d4e2-e58d-4b8c-b11d-9ff66db3f212"), false);
  const revisions: number[] = [];
  const release = registry.subscribeBrowser(BROWSER_A, revision => revisions.push(revision));
  try {
    const saved = await registry.remapBrowserProjects(BROWSER_A, {
      daemonRegistrationId: registrationId,
      aliases: [{ alias: "old", projectId: testProjectIds.project }],
    });
    assert.deepEqual(revisions, [saved.revision]);
  } finally { release(); }
});

test("project aliases reach open stores and dormant stores before their next read", async context => {
  const { directory, registry, shared } = await fixture(context);
  const projectId = ProjectIdSchema.parse("remote://example.test/owner/repo");
  for (const browser of [BROWSER_A, BROWSER_B]) {
    const owner = await registry.readBrowser(browser);
    await registry.mutateBrowser(browser, { action: "put", record: {
      kind: "composerDraft", daemonRegistrationId: owner.daemonRegistrationId, projectId: "old", threadId: browser,
      value: { text: browser, updatedAt: 1, attachments: [] },
    } });
  }
  const owner = await registry.readBrowser(BROWSER_A);
  await registry.remapBrowserProjects(BROWSER_A, {
    daemonRegistrationId: owner.daemonRegistrationId, aliases: [{ alias: "old", projectId }],
  });
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    const owner = await reopened.readBrowser(BROWSER_A);
    await reopened.remapBrowserProjects(BROWSER_A, {
      daemonRegistrationId: owner.daemonRegistrationId, aliases: [
        { alias: "old", projectId: testProjectIds.project },
        { alias: projectId, projectId: testProjectIds.project },
      ],
    });
    for (const browser of [BROWSER_A, BROWSER_B]) {
      const drafts = records(await reopened.readBrowser(browser)).filter(record => record.kind === "composerDraft");
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0]!.projectId, testProjectIds.project);
      assert.equal(drafts[0]!.value.text, browser);
    }
  } finally { await reopened.close(); }
});

test("model favourites remain browser-local, provider-specific and durable", async (context) => {
  const { directory, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await registry.readBrowser(BROWSER_B);
  const preference = { kind: "modelPreference" as const, harness: "codex" as const, modelId: "same-model", favourite: false };
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: preference });
  await registry.mutateBrowser(BROWSER_A, { action: "put", record: { ...preference, harness: "copilot", favourite: true } });
  const readModels = async (owner: WorkbenchBrowserStateRegistry, browser: string) =>
    records(await owner.readBrowser(browser)).filter(record => record.kind === "modelPreference");
  assert.deepEqual(await readModels(registry, BROWSER_B), []);
  assert.deepEqual(await readModels(registry, BROWSER_A), [preference, { ...preference, harness: "copilot", favourite: true }]);
  await registry.close();
  const reopened = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath: path.join(directory, "browser-state") });
  reopened.start();
  try {
    assert.deepEqual(await readModels(reopened, BROWSER_A), [preference, { ...preference, harness: "copilot", favourite: true }]);
    await reopened.mutateBrowser(BROWSER_A, { action: "put", record: { ...preference, favourite: true } });
    assert.equal((await readModels(reopened, BROWSER_A))[0]?.favourite, true);
    await reopened.mutateBrowser(BROWSER_A, { action: "delete", identity: { kind: "modelPreference", harness: "codex", modelId: "same-model" } });
    assert.deepEqual(await readModels(reopened, BROWSER_A), [{ ...preference, harness: "copilot", favourite: true }]);
  } finally {
    await reopened.close();
  }
});

function records(response: Awaited<ReturnType<WorkbenchBrowserStateRegistry["readBrowser"]>>) {
  return projectWorkbenchClientStateRows(response.rows).flatMap((change) => (
    change.change === "upsert" ? [change.record] : []
  ));
}

function globalPreference(
  values: readonly WorkbenchClientStateRecord[],
  key: Extract<WorkbenchClientStateRecord, { kind: "globalPreference" }>["preference"]["key"],
): Extract<WorkbenchClientStateRecord, { kind: "globalPreference" }> | undefined {
  return values.find((record): record is Extract<WorkbenchClientStateRecord, { kind: "globalPreference" }> => (
    record.kind === "globalPreference" && record.preference.key === key
  ));
}

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-browser-state-");
  const directory = temporary.path;
  const shared = new WorkbenchAppStateRepository({
    databasePath: path.join(directory, "app-state.sqlite3"),
  });
  await shared.start();
  const diagnostics: string[] = [];
  const registry = new WorkbenchBrowserStateRegistry(shared, {
    browserStateDirectoryPath: path.join(directory, "browser-state"),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  registry.start();
  context.after(async () => {
    await registry.close();
    await shared.close();
    await temporary.dispose();
  });
  return { diagnostics, directory, registry, shared };
}

test("opening an existing browser database backs it up before upgrading", async (context) => {
  const { directory, registry } = await fixture(context);
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB")));
  const browserDirectory = path.join(directory, "browser-state");
  await fs.mkdir(browserDirectory);
  const databasePath = path.join(browserDirectory, `${BROWSER_A}.sqlite3`);
  const old = new Database(databasePath);
  applyWorkbenchDatabaseSchema(old, appStateSchema, { targetVersion: 1 });
  old.prepare("INSERT INTO global_preferences(key,text_value,deleted,revision) VALUES ('theme','retained',0,1)").run();
  old.close();
  assert.equal(globalPreference(records(await registry.readBrowser(BROWSER_A)), "theme")?.preference.value, "retained");
  const backups = path.join(browserDirectory, "backups", path.basename(databasePath));
  const files = await fs.readdir(backups).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  assert.equal(files.length, 1, "lazy browser opening must preserve its pre-upgrade database");
  const backup = new Database(path.join(backups, files[0]!), { readonly: true, fileMustExist: true });
  try {
    assert.equal(backup.pragma("user_version", { simple: true }), 1);
    assert.deepEqual(backup.prepare("SELECT text_value FROM global_preferences WHERE key='theme'").get(), { text_value: "retained" });
  } finally {
    backup.close();
  }
});

test("late browser rollback reports progress with the opening browser identity", async context => {
  const { directory, shared } = await fixture(context);
  captureTestOutput(context, process.stdout, text => text.startsWith(processLogPrefix("DB"))
    || text.startsWith("[database] restored schema "));
  const browserDirectory = path.join(directory, "browser-state");
  await fs.mkdir(browserDirectory);
  const databasePath = path.join(browserDirectory, `${BROWSER_A}.sqlite3`);
  const candidate = new Database(databasePath);
  try {
    applyWorkbenchDatabaseSchema(candidate, appStateSchema);
    await preserveWorkbenchDatabaseBackup(candidate, path.join(browserDirectory, "backups", path.basename(databasePath)));
    candidate.pragma(`user_version = ${appStateSchema.currentVersion + 1}`);
  } finally { candidate.close(); }
  const events: Array<{ browserStateId: string; level: string; message: string }> = [];
  const registry = new WorkbenchBrowserStateRegistry(shared, {
    browserStateDirectoryPath: browserDirectory,
    onDatabaseDiagnostic: (browserStateId, level, message) => { events.push({ browserStateId, level, message }); },
  });
  registry.start();
  try {
    await registry.readBrowser(BROWSER_A);
    assert.ok(events.some(event => event.browserStateId === BROWSER_A
      && event.level === "info" && event.message.includes("restored schema")));
  } finally { await registry.close(); }
});

test("UUID databases clone, diverge, reopen, and share one coalesced first open", async (context) => {
  const { directory, registry, shared } = await fixture(context);
  await registry.mutate({
    action: "put",
    record: { kind: "globalPreference", preference: { key: "theme", value: "winter" } },
  });
  await Promise.all([registry.readBrowser(BROWSER_A), registry.readBrowser(BROWSER_A)]);
  await registry.readBrowser(BROWSER_B);
  await registry.mutateBrowser(BROWSER_A, {
    action: "put",
    record: { kind: "globalPreference", preference: { key: "theme", value: "magical-girl" } },
  });
  await registry.mutateBrowser(BROWSER_A, {
    action: "put",
    record: { kind: "globalPreference", preference: { key: "transcriptProjectionMode", value: "sqlite" } },
  });

  assert.equal(globalPreference(records(await registry.readBrowser(BROWSER_A)), "theme")?.preference.value, "magical-girl");
  assert.equal(globalPreference(records(await registry.readBrowser(BROWSER_A)), "transcriptProjectionMode")?.preference.value, "sqlite");
  assert.equal(globalPreference(records(await registry.readBrowser(BROWSER_B)), "theme")?.preference.value, "winter");
  assert.deepEqual(
    (await fs.readdir(path.join(directory, "browser-state"))).filter((name) => name === `${BROWSER_A}.sqlite3`),
    [`${BROWSER_A}.sqlite3`],
  );

  await registry.close();
  await assert.rejects(registry.readBrowser(BROWSER_A), /registry is closed/u);
  const reopened = new WorkbenchBrowserStateRegistry(shared, {
    browserStateDirectoryPath: path.join(directory, "browser-state"),
  });
  reopened.start();
  assert.equal(globalPreference(records(await reopened.readBrowser(BROWSER_A)), "theme")?.preference.value, "magical-girl");
  assert.equal(globalPreference(records(await reopened.readBrowser(BROWSER_A)), "transcriptProjectionMode")?.preference.value, "sqlite");
  await reopened.close();
});

test("portable settings refresh the seed, drafts do not, and new browsers wait for the seed", async (context) => {
  const { registry } = await fixture(context);
  const browserAState = await registry.readBrowser(BROWSER_A);
  await registry.mutateBrowser(BROWSER_A, {
    action: "put",
    record: { kind: "globalPreference", preference: { key: "editorSpellCheck", value: true } },
  });
  const browserC = records(await registry.readBrowser(BROWSER_C));
  assert.equal(globalPreference(browserC, "editorSpellCheck")?.preference.value, true);

  await registry.mutateBrowser(BROWSER_A, {
    action: "put",
    record: {
      daemonRegistrationId: browserAState.daemonRegistrationId,
      kind: "composerDraft",
      projectId: "project",
      threadId: "thread",
      value: { attachments: [], text: "private draft", updatedAt: 10 },
    },
  });
  const browserD = records(await registry.readBrowser(BROWSER_D));
  assert.equal(browserD.some((record) => record.kind === "composerDraft"), false);
});

test("browsers cannot write app-wide preferences into any store", async context => {
  const { registry } = await fixture(context);
  const appWide = [
    { key: "appPort", value: 43_210 },
    { key: "reactDevelopmentMode", value: true },
    { key: "userAway", value: true },
  ] as const;
  for (const browserStateId of [BROWSER_A, undefined]) {
    for (const preference of appWide) {
      await assert.rejects(registry.mutateBrowser(browserStateId, {
        action: "put", record: { kind: "globalPreference", preference },
      }), /app-wide/u);
      await assert.rejects(registry.mutateBrowser(browserStateId, {
        action: "delete", identity: { kind: "globalPreference", key: preference.key },
      }), /app-wide/u);
    }
  }
  const browserA = records(await registry.readBrowser(BROWSER_A));
  for (const { key } of appWide) {
    assert.equal(globalPreference(browserA, key), undefined);
    assert.equal(registry.readGlobalPreference(key), null);
  }
});

test("remote daemon preferences keep their registration and do not become the local seed", async context => {
  const { registry } = await fixture(context);
  const registered = await registry.registerBrowserDaemon(
    BROWSER_A, "502902c0-9512-40be-bb06-c65d86ef2029", false);
  const remote = registered.registrationId;
  const local = (await registry.readBrowser(BROWSER_A)).daemonRegistrationId;
  assert.notEqual(remote, local);
  await registry.mutateBrowser(BROWSER_A, {
    action: "put",
    record: { kind: "sidebarPreference", daemonRegistrationId: remote,
      projectId: "same-id", preference: { key: "threadsOpen", value: false } },
  });
  const first = records(await registry.readBrowser(BROWSER_A))
    .filter(record => record.kind === "sidebarPreference");
  assert.equal(first[0]?.daemonRegistrationId, remote);
  const second = records(await registry.readBrowser(BROWSER_B))
    .filter(record => record.kind === "sidebarPreference");
  assert.equal(second.length, 0);
});

test("missing IDs use shared state and invalid IDs never create browser storage", async (context) => {
  const { directory, registry } = await fixture(context);
  await registry.mutateBrowser(undefined, {
    action: "put",
    record: { kind: "globalPreference", preference: { key: "composerSpellCheck", value: true } },
  });
  assert.equal(
    globalPreference(records(await registry.readBrowser(undefined)), "composerSpellCheck")?.preference.value,
    true,
  );

  await assert.rejects(registry.readBrowser("../../escape"), /ID is invalid/u);
  await assert.rejects(fs.access(path.join(directory, "browser-state")), /ENOENT/u);
});

test("seed failures are diagnosed without rolling back browser commits", async (context) => {
  const { diagnostics, registry, shared } = await fixture(context);
  await registry.readBrowser(BROWSER_A);
  await shared.close();
  await registry.mutateBrowser(BROWSER_A, {
    action: "put",
    record: { kind: "globalPreference", preference: { key: "theme", value: "magical-girl" } },
  });
  assert.equal(globalPreference(records(await registry.readBrowser(BROWSER_A)), "theme")?.preference.value, "magical-girl");
  await registry.close();
  assert.match(diagnostics[0] ?? "", /seed refresh failed/u);
});

test("failed clones never promote partial browser databases", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-browser-state-failure-");
  const directory = temporary.path;
  class FailingBackupRepository extends WorkbenchAppStateRepository {
    override async backupTo(destinationPath: string) {
      await fs.writeFile(destinationPath, "partial", "utf8");
      throw new Error("backup failed");
    }
  }
  const shared = new FailingBackupRepository({
    databasePath: path.join(directory, "app-state.sqlite3"),
  });
  await shared.start();
  const browserStateDirectoryPath = path.join(directory, "browser-state");
  const registry = new WorkbenchBrowserStateRegistry(shared, { browserStateDirectoryPath });
  registry.start();
  context.after(async () => {
    await registry.close();
    await shared.close();
    await temporary.dispose();
  });

  await assert.rejects(registry.readBrowser(BROWSER_A), /backup failed/u);
  assert.deepEqual(await fs.readdir(browserStateDirectoryPath), []);
});
