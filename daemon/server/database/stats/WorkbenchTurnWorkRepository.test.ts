/*
 * No production exports. Node tests protect which turns get their work and edited files recorded, that each is recorded
 * once per rule, and paced walking.
 */
import assert from "node:assert/strict";
import test from "node:test";

import Database from "better-sqlite3";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchTurnWorkRepository from "./WorkbenchTurnWorkRepository.ts";

function createDatabase() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
  database.prepare("INSERT INTO workbench_harnesses(id) VALUES ('codex')").run();
  database.prepare(`INSERT INTO workbench_threads
    (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('thread', ?, 'C:/project', 'thread', 1, 1, 1, 1)`).run(testProjectIds.project);
  return database;
}

function turn(
  database: Database.Database, turnId: string, turnIndex: number, state: string, endedAt: number | null, startedAt: number | null = null,
) {
  database.prepare(`INSERT INTO thread_turns
    (id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at, started_at, ended_at)
    VALUES (?, 'thread', ?, 'codex', 'C:/project', 'thread', ?, 1000, ?, ?)`).run(turnId, turnIndex, state, startedAt, endedAt);
}

const recorded = (database: Database.Database) => database.prepare(`
  SELECT work.turn_id, mode.mode, mode.work_ms FROM thread_turn_work work
  JOIN thread_turn_mode_work mode ON mode.turn_id = work.turn_id ORDER BY work.turn_id, mode.position
`).all();

test("an ended turn's work is recorded once; live and expired turns are left alone", () => {
  const database = createDatabase();
  try {
    turn(database, "ended", 0, "completed", 61_000);
    turn(database, "expired", 1, "completed", 5_000);
    turn(database, "live", 2, "inProgress", null);
    database.prepare("INSERT INTO thread_turn_payload_retention(turn_id, expired_at) VALUES ('expired', 1)").run();
    const owner = new WorkbenchTurnWorkRepository(database);
    const step = owner.recordPending(0, 10, 9);
    assert.deepEqual([step.recorded, step.done], [1, true]);
    assert.deepEqual(recorded(database), [{ turn_id: "ended", mode: null, work_ms: 60_000 }]);
    assert.equal(owner.recordPending(0, 10, 9).recorded, 0);
    assert.equal(owner.record(["ended"], 9), 0);
    assert.equal(recorded(database).length, 1);
  } finally { database.close(); }
});

test("a turn created long before it started only worked from its start", () => {
  const database = createDatabase();
  try {
    turn(database, "queued", 0, "completed", 61_000, 50_000);
    new WorkbenchTurnWorkRepository(database).recordPending(0, 10, 9);
    assert.deepEqual(recorded(database), [{ turn_id: "queued", mode: null, work_ms: 11_000 }]);
  } finally { database.close(); }
});

test("work measured by an older rule is measured again while the turn's items remain", () => {
  const database = createDatabase();
  try {
    turn(database, "stale", 0, "completed", 61_000);
    turn(database, "gone", 1, "completed", 61_000);
    for (const turnId of ["stale", "gone"]) {
      database.prepare("INSERT INTO thread_turn_work(turn_id, user_inputs, recorded_at, work_version) VALUES (?, 0, 1, 1)").run(turnId);
      database.prepare("INSERT INTO thread_turn_mode_work(turn_id, position, mode, work_ms) VALUES (?, 0, NULL, 999999)").run(turnId);
    }
    database.prepare("INSERT INTO thread_turn_payload_retention(turn_id, expired_at) VALUES ('gone', 1)").run();
    assert.equal(new WorkbenchTurnWorkRepository(database).recordPending(0, 10, 9).recorded, 1);
    assert.deepEqual(recorded(database), [
      { turn_id: "gone", mode: null, work_ms: 999_999 }, { turn_id: "stale", mode: null, work_ms: 60_000 },
    ]);
  } finally { database.close(); }
});

test("re-recording a turn replaces its edited files with the ones its items show", () => {
  const database = createDatabase();
  try {
    turn(database, "patched", 0, "completed", 61_000);
    database.prepare("INSERT INTO thread_turn_work(turn_id, user_inputs, recorded_at, work_version) VALUES ('patched', 0, 1, 2)").run();
    database.prepare("INSERT INTO thread_turn_mode_work(turn_id, position, mode, work_ms) VALUES ('patched', 0, NULL, 1)").run();
    database.prepare("INSERT INTO thread_turn_mode_edits(turn_id, position, path) VALUES ('patched', 0, 'stale.ts')").run();
    database.prepare("INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES ('item', 'thread')").run();
    database.prepare(`INSERT INTO thread_items(id, public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
      VALUES (1, 'item', 'thread', 'patched', 0, 'fileChange', 2000, 2000)`).run();
    database.prepare("INSERT INTO thread_item_file_changes(item_id, state) VALUES (1, 'completed')").run();
    for (const [index, path] of ["C:\\project\\a.ts", "C:\\project\\b.ts"].entries()) {
      database.prepare("INSERT INTO thread_file_changes(item_id, change_index, path, change_kind, diff) VALUES (1, ?, ?, 'update', '')").run(index, path);
    }
    assert.equal(new WorkbenchTurnWorkRepository(database).recordPending(0, 10, 9).recorded, 1);
    assert.deepEqual(
      database.prepare("SELECT position, path FROM thread_turn_mode_edits ORDER BY path").all(),
      [{ position: 0, path: "C:/project/a.ts" }, { position: 0, path: "C:/project/b.ts" }],
    );
  } finally { database.close(); }
});

test("a step reports the oldest turn still running, so a later walk can start there", () => {
  const database = createDatabase();
  try {
    turn(database, "running", 1, "inProgress", null);
    turn(database, "done", 0, "completed", 2_000);
    const step = new WorkbenchTurnWorkRepository(database).recordPending(0, 10, 9);
    assert.equal(step.recorded, 1);
    assert.equal(step.firstLive, database.prepare("SELECT rowid FROM thread_turns WHERE id = 'running'").pluck().get());
  } finally { database.close(); }
});

test("a turn its thread moved past is recorded though its state never left running", () => {
  const database = createDatabase();
  try {
    turn(database, "abandoned", 0, "inProgress", null);
    turn(database, "next", 1, "completed", 2_000);
    const step = new WorkbenchTurnWorkRepository(database).recordPending(0, 10, 9);
    assert.deepEqual([step.recorded, step.firstLive], [2, null]);
  } finally { database.close(); }
});

test("a live turn of a settled thread is recorded, since nothing will end it", () => {
  const database = createDatabase();
  try {
    turn(database, "stuck", 0, "inProgress", null);
    database.prepare(`INSERT INTO workbench_thread_states
      (thread_id, thread_kind, title, activity_at, provider_observed)
      VALUES ('thread', 'topLevel', 'thread', 1, 1)`).run();
    database.prepare("INSERT INTO workbench_thread_retention(thread_id, settled_at) VALUES ('thread', 1)").run();
    assert.equal(new WorkbenchTurnWorkRepository(database).recordPending(0, 10, 9).recorded, 1);
  } finally { database.close(); }
});

test("paced steps continue from the returned cursor until no turn is left", () => {
  const database = createDatabase();
  try {
    for (const index of [0, 1, 2]) turn(database, `turn-${index}`, index, "completed", 2_000);
    const owner = new WorkbenchTurnWorkRepository(database);
    const first = owner.recordPending(0, 2, 9);
    assert.deepEqual([first.recorded, first.done], [2, false]);
    const second = owner.recordPending(first.cursor, 2, 9);
    assert.deepEqual([second.recorded, second.done], [1, true]);
    assert.equal(database.prepare("SELECT COUNT(*) FROM thread_turn_work").pluck().get(), 3);
  } finally { database.close(); }
});
