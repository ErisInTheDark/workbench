/*
 * No production exports. Protect immutable turn attribution, native-history inheritance, the latest profile per provider and
 * thread isolation.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import { profileRow } from "./composer-profile-storage";
import WorkbenchTurnProfileRepository from "./WorkbenchTurnProfileRepository";

function profile(model: string, effort = "high"): WorkbenchComposerProfileTargetSelection {
  return {
    kind: "profile", profileId: "mutable-definition",
    settings: {
      harness: "codex", model, reasoningEffort: effort, serviceTier: "fast",
      agentPath: "agents/test.md", agentSource: "project", contextWindowTokens: 200_000,
    },
  };
}

function fixture() {
  const database = new Database(":memory:");
  installWorkbenchDatabaseSchema(database);
  database.pragma("foreign_keys = ON");
  database.prepare("INSERT INTO workbench_harnesses(id) VALUES ('codex'), ('claude')").run();
  database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
  for (const id of ["thread", "other"]) {
    database.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES (?, ?, '/project', 'work', 3, 1, 1, 1)`).run(id, testProjectIds.project);
    database.prepare(`INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed)
      VALUES (?, 'topLevel', 'work', 1, 1)`).run(id);
  }
  const turn = (id: string, index: number, threadId = "thread", harness = "codex") => {
    database.prepare(`INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
      VALUES (?, ?, ?, ?, '/project', ?, 'completed', 1)`).run(id, threadId, index, harness, `native-${threadId}-${harness}`);
  };
  const current = (selection: WorkbenchComposerProfileTargetSelection, threadId = "thread") => {
    const row = { thread_id: threadId, ...profileRow(selection) };
    const columns = Object.keys(row);
    database.prepare(`INSERT OR REPLACE INTO workbench_thread_profiles (${columns.join(", ")})
      VALUES (${columns.map(column => `@${column}`).join(", ")})`).run(row);
  };
  return { database, repository: new WorkbenchTurnProfileRepository(database), turn, current };
}

test("captured profiles survive changed thread settings and reject conflicting admission or ownership", () => {
  const { database, repository, turn, current } = fixture();
  try {
    turn("first", 0);
    turn("second", 1);
    const first = profile("first");
    repository.record("thread", "first", first);
    current(profile("next", "low"));
    const second: WorkbenchComposerProfileTargetSelection = { kind: "custom", settings: profile("second").settings };
    repository.record("thread", "second", second);
    repository.record("thread", "first", first);
    assert.deepEqual(repository.read("thread", ["first", "second"]), [
      { turnId: "first", profile: first, profileSource: "captured" },
      { turnId: "second", profile: second, profileSource: "captured" },
    ]);
    assert.throws(() => repository.record("thread", "first", profile("changed")), /cannot change/u);
    assert.throws(() => repository.record("other", "first", first), /does not belong/u);
    assert.throws(() => repository.record("thread", "first", {
      ...first, settings: { ...first.settings, harness: "claude" },
    }), /does not belong/u);
    assert.deepEqual(repository.read("other", ["first"]), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("history imports inherit the first later snapshot before current settings, independent of input order", () => {
  const { database, repository, turn, current } = fixture();
  try {
    for (const [index, id] of ["first", "middle", "captured", "last"].entries()) turn(id, index);
    turn("foreign", 0, "other");
    current(profile("current", "low"));
    current(profile("foreign"), "other");
    repository.record("thread", "captured", profile("historical"));
    repository.fillImported("thread", ["first", "last", "middle", "foreign"]);
    current(profile("changed-current"));
    repository.fillImported("thread", ["middle", "first", "last", "captured"]);
    assert.deepEqual(repository.read("thread", ["first", "middle", "captured", "last"]).map(snapshot => [
      snapshot.turnId, snapshot.profile.settings.model, snapshot.profileSource,
    ]), [
      ["first", "historical", "inherited"], ["middle", "historical", "inherited"],
      ["captured", "historical", "captured"], ["last", "current", "inherited"],
    ]);
    repository.record("thread", "first", profile("actual-admission"));
    repository.fillImported("thread", ["first"]);
    assert.equal(repository.read("thread", ["first"])[0]?.profileSource, "captured",
      "late actual admission replaces only an inherited snapshot, never the reverse");
    assert.equal(repository.read("thread", ["first"])[0]?.profile.settings.model, "actual-admission");
    assert.deepEqual(repository.read("other", ["foreign"]), [], "an import never fills another thread");
  } finally { database.close(); }
});

test("the latest applied profile is per provider and per thread", () => {
  const { database, repository, turn } = fixture();
  try {
    turn("codex-old", 0);
    turn("codex-new", 1);
    turn("claude", 2, "thread", "claude");
    turn("foreign", 3, "other");
    repository.record("thread", "codex-old", profile("old"));
    repository.record("thread", "codex-new", profile("new"));
    const claude: WorkbenchComposerProfileTargetSelection = { kind: "custom", settings: { ...profile("opus").settings, harness: "claude" } };
    repository.record("thread", "claude", claude);
    repository.record("other", "foreign", profile("foreign"));
    assert.equal(repository.latest("thread", "codex")?.settings.model, "new", "a later turn on another provider never hides it");
    assert.deepEqual(repository.latest("thread", "claude"), claude);
    assert.equal(repository.latest("thread", "opencode"), null);
  } finally { database.close(); }
});

test("missing profile evidence stays unknown until an import has a saved selection; reads never fill it", () => {
  const { database, repository, turn, current } = fixture();
  try {
    turn("old", 0);
    repository.fillImported("thread", ["old"]);
    assert.deepEqual(repository.read("thread", ["old"]), []);
    current(profile("available"));
    assert.deepEqual(repository.read("thread", ["old"]), [], "ordinary reads have no migration side effects");
    repository.fillImported("thread", ["old", "old"]);
    assert.deepEqual(repository.read("thread", ["old"]), [
      { turnId: "old", profile: profile("available"), profileSource: "inherited" },
    ]);
  } finally { database.close(); }
});
