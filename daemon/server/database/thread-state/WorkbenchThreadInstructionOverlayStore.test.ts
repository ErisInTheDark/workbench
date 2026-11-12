/*
 * No production exports. Tests pinned instruction layers: base and prefix replace together keeping what the context was told, skills
 * merge per path, a fresh context forgets, and rows follow their thread.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchThreadInstructionOverlayStore from "./WorkbenchThreadInstructionOverlayStore.ts";

function withStore(run: (store: WorkbenchThreadInstructionOverlayStore, database: Database.Database) => void) {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
    database.prepare(`INSERT INTO workbench_threads
      (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('thread', ?, 'C:/project', 'thread', 1, 1, 1, 1)`).run(testProjectIds.project);
    run(new WorkbenchThreadInstructionOverlayStore(database), database);
  } finally { database.close(); }
}

test("what the agent's context was told survives prefix re-pins and clears only when a fresh context starts", () => withStore(store => {
  const prefix = () => store.execute({ kind: "read", threadId: "thread" })?.prefix;
  store.execute({ kind: "pinBase", threadId: "thread", layers: [], prefix: { hash: "one" }, at: 1 });
  store.execute({ kind: "noteSkills", threadId: "thread", skills: [{ name: "s" }], at: 2 });
  store.execute({ kind: "noteRevealedTools", threadId: "thread", tools: ["transcript_read"], at: 3 });
  store.execute({ kind: "pinBase", threadId: "thread", layers: [], prefix: { hash: "two" }, at: 4 });
  assert.deepEqual(prefix(), { hash: "two", knownSkills: [{ name: "s" }], revealedTools: ["transcript_read"] });
  store.execute({ kind: "freshContext", threadId: "thread", at: 5 });
  assert.deepEqual(prefix(), { hash: "two", refreezeSkills: true });
  store.execute({ kind: "pinBase", threadId: "thread", layers: [], prefix: { hash: "three" }, at: 6 });
  assert.deepEqual(prefix(), { hash: "three" });
}));

test("base pins replace with their prefix, skill pins merge per path, and a deleted thread takes its pins with it", () => withStore((store, database) => {
  {
    const layer = (name: string) => ({ checklists: [], modes: [{ name }] });

    assert.equal(store.execute({ kind: "read", threadId: "thread" }), null);
    store.execute({ kind: "pinSkills", threadId: "thread", skills: { a: layer("A1") }, at: 1 });
    store.execute({ kind: "pinBase", threadId: "thread", layers: [layer("Old")], prefix: { hash: "old" }, at: 2 });
    store.execute({ kind: "pinBase", threadId: "thread", layers: [layer("New")], prefix: { hash: "new" }, at: 3 });
    store.execute({ kind: "pinSkills", threadId: "thread", skills: { a: layer("A2"), b: layer("B") }, at: 4 });
    assert.deepEqual(store.execute({ kind: "read", threadId: "thread" }), {
      base: [layer("New")], skills: { a: layer("A2"), b: layer("B") }, prefix: { hash: "new" },
    });

    database.prepare("DELETE FROM workbench_threads WHERE id = 'thread'").run();
    assert.equal(store.execute({ kind: "read", threadId: "thread" }), null);
  }
}));
