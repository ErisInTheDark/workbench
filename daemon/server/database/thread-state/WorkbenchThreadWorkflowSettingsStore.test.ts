/* No production exports. Tests protect stored workflow settings round trips, seeds that never overwrite, partial writes and guard compare-and-set. */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadWorkflowSettingsStore from "./WorkbenchThreadWorkflowSettingsStore";

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workflow-settings-store-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const threadId = new WorkbenchThreadIdentityRepository(database).observe({
    native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse("one") },
    projectId: testProjectIds.fixture, projectRoot: temporary.path,
    title: "one", createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId;
  return { store: new WorkbenchThreadWorkflowSettingsStore(database), threadId };
}

const gate = { tools: ["shell", "github/create_issue"], command: "gate" };
const lanes = { tools: ["subagent_create"], command: "lanes" };

test("a thread stores nothing until written, then reads back its lists in order", async context => {
  const { store, threadId } = await fixture(context);
  assert.equal(store.execute({ kind: "read", threadId }).settings, null);
  store.execute({ kind: "write", threadId, processDocuments: ["b.md", "a.md"], guards: [gate, lanes], at: 2 });
  assert.deepEqual(store.execute({ kind: "read", threadId }).settings, { processDocuments: ["b.md", "a.md"], guards: [gate, lanes] });
});

test("a write replaces only the lists it names, and an empty list clears", async context => {
  const { store, threadId } = await fixture(context);
  assert.deepEqual(store.execute({ kind: "write", threadId, guards: [gate], at: 2 }).settings, { processDocuments: [], guards: [gate] });
  store.execute({ kind: "write", threadId, processDocuments: ["notes.md"], at: 3 });
  assert.deepEqual(store.execute({ kind: "write", threadId, guards: [], at: 4 }).settings, { processDocuments: ["notes.md"], guards: [] });
});

test("a seed converts only a thread with nothing stored", async context => {
  const { store, threadId } = await fixture(context);
  assert.deepEqual(store.execute({ kind: "seed", threadId, settings: { processDocuments: ["old.md"], guards: [gate] }, at: 2 }).settings,
    { processDocuments: ["old.md"], guards: [gate] });
  store.execute({ kind: "write", threadId, guards: [lanes], at: 3 });
  assert.deepEqual(store.execute({ kind: "seed", threadId, settings: { processDocuments: [], guards: [] }, at: 4 }).settings,
    { processDocuments: ["old.md"], guards: [lanes] }, "a later seed never overwrites stored settings");
});

test("a guard replacement applies once when callers race on the same guards", async context => {
  const { store, threadId } = await fixture(context);
  store.execute({ kind: "write", threadId, processDocuments: ["notes.md"], guards: [gate, lanes], at: 2 });
  const first = store.execute({ kind: "replaceGuards", threadId, expected: [gate, lanes], next: [lanes], at: 3 });
  const second = store.execute({ kind: "replaceGuards", threadId, expected: [gate, lanes], next: [lanes], at: 3 });
  assert.equal(first.replaced, true);
  assert.equal(second.replaced, false);
  assert.deepEqual(second.settings, { processDocuments: ["notes.md"], guards: [lanes] });
});
