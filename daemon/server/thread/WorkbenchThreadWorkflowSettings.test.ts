/*
 * No production exports. Tests stored workflow settings convert from the transcript once, writes keep converted lists, and guard ids
 * no call can match are dropped with one notice naming the full guard, never while the tool list is unreadable.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { ThreadWorkflowSettings } from "workbench-shared/workbench/thread/workflow-modes";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadWorkflowSettingsStore from "../database/thread-state/WorkbenchThreadWorkflowSettingsStore";
import WorkbenchThreadWorkflowSettings from "./WorkbenchThreadWorkflowSettings";

async function fixture(context: TestContext, legacy: ThreadWorkflowSettings, known: ReadonlySet<string> | null = new Set(["shell", "rg", "mcp_call", "subagent_create"])) {
  const temporary = await WorkbenchTemporaryDirectory.create("workflow-settings-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const threadId = new WorkbenchThreadIdentityRepository(database).observe({
    native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse("one") },
    projectId: testProjectIds.fixture, projectRoot: temporary.path,
    title: "one", createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId;
  const store = new WorkbenchThreadWorkflowSettingsStore(database);
  const notices: string[] = [];
  let legacyReads = 0;
  const settings = new WorkbenchThreadWorkflowSettings({
    store: async command => store.execute(command),
    readLegacy: async () => { legacyReads += 1; return legacy; },
    readKnownToolIds: async () => { if (!known) throw new Error("reloading"); return known; },
    notify: async (_threadId, text) => { notices.push(text); },
    log: () => {},
    now: () => 5,
  });
  return { settings, store, threadId, notices, legacyReads: () => legacyReads };
}

const gate = { tools: ["shell", "github/create_issue"], command: "gate" };
const climb = { tools: ["subagent_create", "mcp_call", "shell"], command: "node guards.mjs" };
const compaction = { tools: ["mcp_call"], command: "node compaction.mjs" };

test("a thread converts its transcript settings once, and a write naming one list keeps the other", async context => {
  const { settings, store, threadId, legacyReads } = await fixture(context, { processDocuments: ["notes.md"], guards: [gate] });
  assert.deepEqual(await settings.readProcessDocuments(threadId), ["notes.md"]);
  await settings.write(threadId, { guards: [] });
  assert.deepEqual(await settings.readGuards(threadId), []);
  assert.deepEqual(await settings.readProcessDocuments(threadId), ["notes.md"]);
  assert.equal(legacyReads(), 1);
  assert.deepEqual(store.execute({ kind: "read", threadId }).settings, { processDocuments: ["notes.md"], guards: [] });
});

test("a first write to an unconverted thread converts before applying", async context => {
  const { settings, threadId } = await fixture(context, { processDocuments: ["notes.md"], guards: [gate] });
  await settings.write(threadId, { guards: [] });
  assert.deepEqual(await settings.readProcessDocuments(threadId), ["notes.md"]);
});

test("guard ids no call can match are dropped once, with one notice naming each full guard and why", async context => {
  const { settings, store, threadId, notices } = await fixture(context, { processDocuments: [], guards: [climb, gate, compaction] });
  const [first, second] = await Promise.all([settings.readGuards(threadId), settings.readGuards(threadId)]);
  const expected = [{ tools: ["subagent_create", "shell"], command: "node guards.mjs" }, gate];
  assert.deepEqual(first, expected);
  assert.deepEqual(second, expected);
  assert.deepEqual(await settings.readGuards(threadId), expected);
  assert.deepEqual(store.execute({ kind: "read", threadId }).settings?.guards, expected, "dropped ids leave storage");
  assert.equal(notices.length, 1, "racing reads notify once");
  assert.match(notices[0]!, /guard `node guards\.mjs` on subagent_create, mcp_call, shell: dropped "mcp_call" only reaches other tools/u);
  assert.match(notices[0]!, /guard `node compaction\.mjs` on mcp_call: dropped/u);
  assert.doesNotMatch(notices[0]!, /`gate`/u);
});

test("guards stay untouched while the daemon's tool list cannot be read", async context => {
  const { settings, threadId, notices } = await fixture(context, { processDocuments: [], guards: [climb] }, null);
  assert.deepEqual(await settings.readGuards(threadId), [climb]);
  assert.equal(notices.length, 0);
});
