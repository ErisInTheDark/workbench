/* No exports. Protect the one-shot repair of Claude turn efforts recorded before Claude received them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../../../../database/workbench-database-schema";

test("upgrading records the medium Claude ran earlier turns at, leaving other providers and unset efforts alone", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.backgroundQuestionnaireItems.version });
    database.prepare("INSERT INTO workbench_harnesses(id) VALUES ('codex'), ('claude')").run();
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
    database.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('thread', ?, '/project', 'work', 3, 1, 1, 1)`).run(testProjectIds.project);
    const rows = [
      ["haiku", "claude", "claude-haiku-5-5", "xhigh"],
      ["sonnet", "claude", "claude-sonnet-5-5", "high"],
      ["medium", "claude", "claude-opus-5-5", "medium"],
      ["unset", "claude", "claude-opus-5-5", null],
      ["codex", "codex", "gpt-5.6", "xhigh"],
    ] as const;
    rows.forEach(([id, harness, model, effort], index) => {
      database.prepare(`INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
        VALUES (?, 'thread', ?, ?, '/project', ?, 'completed', 1)`).run(id, index, harness, `native-${harness}`);
      database.prepare(`INSERT INTO workbench_turn_profiles(turn_id, source, selection_kind, harness_id, model, reasoning_effort)
        VALUES (?, 'captured', 'custom', ?, ?, ?)`).run(id, harness, model, effort);
    });

    installWorkbenchDatabaseSchema(database);

    const efforts = database.prepare("SELECT turn_id, reasoning_effort FROM workbench_turn_profiles ORDER BY turn_id").all();
    assert.deepEqual(efforts, [
      { turn_id: "codex", reasoning_effort: "xhigh" },
      { turn_id: "haiku", reasoning_effort: "medium" },
      { turn_id: "medium", reasoning_effort: "medium" },
      { turn_id: "sonnet", reasoning_effort: "medium" },
      { turn_id: "unset", reasoning_effort: null },
    ]);
  } finally {
    database.close();
  }
});
