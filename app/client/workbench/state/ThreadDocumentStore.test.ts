/*
 * Exports:
 * - No production exports; Node tests cover exact-key document deletion and selection.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { ThreadPayload } from "workbench-shared/types";
import ThreadDocumentStore from "./ThreadDocumentStore.ts";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

function thread(harness: ThreadPayload["harness"]): ThreadPayload {
  return {
    agentNickname: null, agentPath: null, agentRole: null, browseResultEntries: [], createdAt: 1, cwd: "C:/repo",
    harness, id: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("same"), isDraft: false, model: null, name: null, path: null, preview: "", reasoningEffort: null,
    serviceTier: null, source: harness, status: "active", tokenUsage: null, turnHistory: [], turns: [], updatedAt: 1,
  };
}

test("a provider switch replaces the thread's one document under its unchanged key", () => {
  const store = ThreadDocumentStore();
  store.upsertDocument(thread("codex"), { select: true });
  store.upsertDocument(thread("copilot"), { select: true });
  assert.equal(store.getSelectedThreadKey(), "thread:same");
  assert.equal(store.getDocumentByThreadId("same")?.harness, "copilot");
  assert.equal(store.deleteDocumentKey("thread:same"), true);
  assert.equal(store.getSelectedThreadKey(), "");
  assert.equal(store.getDocumentByThreadId("same"), null);
});

test("one exact selected key coordinates selected document and snapshot", () => {
  const store = ThreadDocumentStore();
  const source = thread("codex");
  store.materializeFinalVisibleDocument("thread:same", source, { select: true });
  assert.equal(store.getSelectedThreadKey(), "thread:same");
  assert.equal(store.getSelectedDocument(), source);
  assert.equal(store.getSnapshot().selectedThreadKey, "thread:same");
});
