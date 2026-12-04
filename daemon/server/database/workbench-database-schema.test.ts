/* No production exports. Tests protect project/provider ownership, lossless upgrades and indexed thread-scoped item reads. */
import assert from "node:assert/strict";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { test } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema, workbenchDatabaseSchema } from "./workbench-database-schema.ts";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { applyWorkbenchDatabaseSchema } from "workbench-shared/database/schema/schema-history";

test("an empty database installs exactly the schema a full history replay produces", () => {
  const installed = new Database(":memory:");
  const replayed = new Database(":memory:");
  try {
    installWorkbenchDatabaseSchema(installed);
    applyWorkbenchDatabaseSchema(replayed, workbenchDatabaseSchema);
    const schema = (database: Database.Database) => ({
      objects: database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
      version: database.pragma("user_version", { simple: true }),
    });
    assert.deepEqual(schema(installed), schema(replayed));
  } finally {
    installed.close();
    replayed.close();
  }
});

test("thread-scoped item reads search an index instead of scanning every item, fresh or upgraded", () => {
  for (const targetVersion of [undefined, databaseReleases.threadItemThreadIndex.version - 1]) {
    const database = new Database(":memory:");
    try {
      if (targetVersion) installWorkbenchDatabaseSchema(database, { targetVersion });
      installWorkbenchDatabaseSchema(database);
      const plan = database.prepare("EXPLAIN QUERY PLAN SELECT * FROM thread_items WHERE thread_id = ?").all("thread")
        .map(row => (row as { detail: string }).detail).join("\n");
      assert.match(plan, /SEARCH thread_items USING INDEX/u, `${targetVersion ?? "fresh"}: ${plan}`);
    } finally {
      database.close();
    }
  }
});

/** `scoped` seeds a profile as releases before library-only agents stored it. */
function insertProfile(database: Database.Database, id: string, harness: string, scoped = false) {
  database.prepare(`
    INSERT INTO workbench_composer_profiles
      (id, name, harness, model, ${scoped ? "scope_kind, " : ""}created_at, updated_at)
    VALUES (?, 'retained profile', ?, 'retained-model', ${scoped ? "'global', " : ""}1, 2)
  `).run(id, harness);
}

test("upgrading to library-only agents deletes project profiles and clears only project agent choices", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.libraryAgentsOnly.version - 1 });
    const project = testProjectIds.project;
    database.exec(`
      INSERT INTO workbench_projects(id) VALUES ('${project}');
      INSERT INTO workbench_harnesses(id) VALUES ('codex');
      INSERT INTO workbench_composer_profiles
        (id, name, harness, model, scope_kind, scope_project_id, agent_path, agent_source, created_at, updated_at)
      VALUES ('library', 'kept', 'codex', 'model', 'global', NULL, 'library:agents/lily.md', 'library', 1, 2),
        ('plain', 'kept', 'codex', 'model', 'global', NULL, NULL, NULL, 3, 4),
        ('scoped', 'gone', 'codex', 'model', 'project', '${project}', '.agents/agents/local.md', 'project', 5, 6);
      INSERT INTO workbench_project_thread_profiles (project_id, selection_kind, harness_id, model, agent_path, agent_source)
      VALUES ('${project}', 'custom', 'codex', 'project-model', '.agents/agents/local.md', 'project');
      INSERT INTO workbench_project_task_slice_profiles (project_id, selection_kind, harness_id, model, agent_path, agent_source)
      VALUES ('${project}', 'custom', 'codex', 'slice-model', 'library:agents/lily.md', 'library');
    `);
    installWorkbenchDatabaseSchema(database);
    const columns = (table: string) => (database.pragma(`table_info(${table})`) as Array<{ name: string }>).map(({ name }) => name);
    for (const table of [
      "workbench_composer_profiles", "workbench_thread_profiles", "workbench_project_thread_profiles", "workbench_turn_profiles",
      "workbench_thread_drafts", "workbench_project_task_slice_profiles", "workbench_voice_settings",
    ]) assert.equal(columns(table).includes("agent_source"), false, table);
    assert.equal(columns("workbench_composer_profiles").some(name => name.startsWith("scope_")), false);
    assert.deepEqual(database.prepare("SELECT id, agent_path, created_at FROM workbench_composer_profiles ORDER BY id").all(), [
      { id: "library", agent_path: "library:agents/lily.md", created_at: 1 }, { id: "plain", agent_path: null, created_at: 3 },
    ]);
    assert.deepEqual(database.prepare("SELECT model, agent_path FROM workbench_project_thread_profiles").all(),
      [{ model: "project-model", agent_path: null }]);
    assert.deepEqual(database.prepare("SELECT model, agent_path FROM workbench_project_task_slice_profiles").all(),
      [{ model: "slice-model", agent_path: "library:agents/lily.md" }]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("retiring stale projections preserves canonical state and foreign-key integrity", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: 33 });
    database.exec(`
      INSERT INTO workbench_projects(id) VALUES ('local:///retained');
      INSERT INTO workbench_harnesses(id) VALUES ('codex');
      INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('canonical', 'local:///retained', '/retained', 'current title', 3, 1, 2, 3);
      INSERT INTO workbench_thread_state_threads
        (id, project_id, thread_kind, visibility, title, archived, pinned, snoozed, provider_observed, created_at, updated_at, activity_at)
      VALUES ('stale', 'local:///retained', 'topLevel', 'visible', 'old title', 0, 0, 0, 1, 1, 2, 3);
      INSERT INTO workbench_thread_state_provider_identities
        (project_id, harness_id, provider_thread_id, thread_id)
      VALUES ('local:///retained', 'codex', 'native', 'stale');
    `);
    const before = database.prepare("SELECT * FROM workbench_threads").all();
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.retireLegacyImportReceipts.version });
    assert.deepEqual(database.prepare("SELECT * FROM workbench_threads").all(), before);
    assert.deepEqual(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'workbench_thread_state_*'").all(), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
  } finally { database.close(); }
});

test("upgrading moves schema 58 held steers out of the transcript and keeps delivered steers in place", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.threadSkills.version });
    database.exec(`
      INSERT INTO workbench_projects(id) VALUES ('${testProjectIds.project}');
      INSERT INTO workbench_harnesses(id) VALUES ('claude');
      INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('thread', '${testProjectIds.project}', '/retained', 'title', 3, 1, 2, 3);
      INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
      VALUES ('turn', 'thread', 0, 'claude', '/retained', 'native', 'completed', 1);
      INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES ('held', 'thread'), ('delivered', 'thread');
      INSERT INTO thread_items(id, public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
      VALUES (1, 'held', 'thread', 'turn', 0, 'userMessage', 4, 5), (2, 'delivered', 'thread', 'turn', 1, 'userMessage', 6, 7);
      INSERT INTO thread_item_user_messages(item_id, delivery_state, client_id, error_text, input_kind)
      VALUES (1, 'failed', 'held-client', 'lost', 'steer'), (2, 'delivered', 'delivered-client', NULL, 'steer');
      INSERT INTO thread_user_message_parts(item_id, part_index, part_type, text)
      VALUES (1, 0, 'text', 'held text'), (2, 0, 'text', 'delivered text');
      INSERT INTO thread_item_timelines(item_id, first_seen_at) VALUES (1, 4);
    `);
    installWorkbenchDatabaseSchema(database);
    assert.deepEqual(database.prepare(`
      SELECT public_id, thread_id, turn_id, entry_key, client_id, state, error_text, attempted_at, resolved_at FROM thread_held_steers
    `).all(), [{
      public_id: "held", thread_id: "thread", turn_id: "turn", entry_key: "held", client_id: "held-client",
      state: "failed", error_text: "lost", attempted_at: 4, resolved_at: 5,
    }]);
    assert.deepEqual(database.prepare("SELECT part_index, part_type, text FROM thread_held_steer_parts").all(), [
      { part_index: 0, part_type: "text", text: "held text" },
    ]);
    assert.deepEqual(database.prepare("SELECT public_id, item_position FROM thread_items").all(), [{ public_id: "delivered", item_position: 1 }]);
    assert.deepEqual(database.prepare("SELECT item_id, delivery_state FROM thread_item_user_messages").all(), [{ item_id: 2, delivery_state: "delivered" }]);
    assert.deepEqual(database.prepare("SELECT item_id, text FROM thread_user_message_parts").all(), [{ item_id: 2, text: "delivered text" }]);
    assert.deepEqual(database.prepare("SELECT item_id FROM thread_item_timelines").all(), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("upgrading to thread-keyed identity drops stored providers and folds native claim owners into their one thread", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.threadIdentityKeys.version - 1 });
    database.exec(`
      INSERT INTO workbench_projects(id) VALUES ('${testProjectIds.project}');
      INSERT INTO workbench_harnesses(id) VALUES ('codex'), ('opencode');
      INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
      VALUES ('canon', '${testProjectIds.project}', '/repo', 'Canon', 3, 1, 2, 3),
        ('twin-a', '${testProjectIds.project}', '/repo', 'Twin A', 3, 1, 2, 3),
        ('twin-b', '${testProjectIds.project}', '/repo', 'Twin B', 3, 1, 2, 3);
      INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
      VALUES ('t1', 'canon', 0, 'codex', '/repo', 'native-canon', 'completed', 1),
        ('t2', 'twin-a', 0, 'codex', '/repo', 'native-shared', 'completed', 1),
        ('t3', 'twin-b', 0, 'codex', '/other', 'native-shared', 'completed', 1);
      INSERT INTO workbench_thread_legacy_aliases(alias, thread_id) VALUES ('legacy-canon', 'canon');
      INSERT INTO workbench_thread_states(thread_id, thread_kind, harness_id, title, activity_at, provider_observed)
      VALUES ('canon', 'topLevel', 'codex', 'Canon', 3, 1);
      INSERT INTO workbench_thread_git_observations(id, thread_id, observation_kind, has_value) VALUES ('observation', 'canon', 'arc', 1);
      INSERT INTO workbench_thread_git_entries(id, observation_id, observation_kind, has_value, entry_kind, entry_index,
        checkpoint_commit, intent_name, intent_description, updated_at, phase, harness, thread_id, repo_root, root_id)
      VALUES ('summary', 'observation', 'arc', 1, 'summary', 0, 'commit', 'intent', '', 'now', 'active', NULL, NULL, NULL, NULL),
        ('member', 'observation', 'arc', 1, 'member', 0, 'commit', 'intent', '', 'now', 'active', 'codex', 'canon', '/repo', 'root');
      INSERT INTO workbench_thread_vis_sessions(id, thread_id, harness, cwd, project_id, path, started_at)
      VALUES ('vis', 'canon', 'codex', '/repo', '${testProjectIds.project}', 'mockup.md', 1);
      INSERT INTO git_claim_thread_file_days(project_id, root_id, harness_id, thread_id, claimed_path, claimed_day)
      VALUES ('${testProjectIds.project}', 'root', 'codex', 'native-canon', 'a.ts', 1),
        ('${testProjectIds.project}', 'root', 'codex', 'canon', 'a.ts', 1),
        ('${testProjectIds.project}', 'root', 'codex', 'legacy-canon', 'a.ts', 2),
        ('${testProjectIds.project}', 'root', 'codex', 'native-shared', 'a.ts', 1),
        ('${testProjectIds.project}', 'root', 'opencode', 'native-canon', 'a.ts', 1);
      INSERT INTO git_claim_sessions(project_id, root_id, harness_id, thread_id, claimed_path, claimed_at, released_at)
      VALUES ('${testProjectIds.project}', 'root', 'codex', 'native-canon', 'a.ts', 1, NULL),
        ('${testProjectIds.project}', 'root', 'codex', 'canon', 'a.ts', 2, NULL),
        ('${testProjectIds.project}', 'root', 'codex', 'native-canon', 'b.ts', 1, 5);
      INSERT INTO git_claim_imports(project_id, root_id, repository_root, workspace_root, checkpoint_ref, checkpoint_commit,
        thread_id, observed_at, state, updated_at, harness_id)
      VALUES ('${testProjectIds.project}', 'root', '/repo', '/repo', 'ref', 'commit', 'native-canon', 1, 'completed', 2, 'codex');
    `);
    installWorkbenchDatabaseSchema(database);
    const columns = (table: string) => (database.pragma(`table_info(${table})`) as Array<{ name: string }>).map(({ name }) => name);
    for (const [table, column] of [
      ["workbench_thread_states", "harness_id"], ["workbench_subagent_relationship_metadata", "harness_id"],
      ["workbench_thread_git_entries", "harness"], ["workbench_thread_vis_sessions", "harness"],
      ["git_claim_sessions", "harness_id"], ["git_claim_thread_file_days", "harness_id"],
    ] as const) assert.equal(columns(table).includes(column), false, `${table}.${column}`);
    assert.deepEqual(database.prepare("SELECT thread_id, title FROM workbench_thread_states").all(), [{ thread_id: "canon", title: "Canon" }]);
    assert.deepEqual(database.prepare("SELECT id, thread_id FROM workbench_thread_git_entries ORDER BY id").all(),
      [{ id: "member", thread_id: "canon" }, { id: "summary", thread_id: null }]);
    assert.deepEqual(database.prepare("SELECT id, thread_id, path FROM workbench_thread_vis_sessions").all(), [{ id: "vis", thread_id: "canon", path: "mockup.md" }]);
    // A native owner one thread admits becomes that thread and collapses into its rows; an ambiguous or unbound one stays as stored.
    assert.deepEqual(database.prepare("SELECT thread_id, claimed_day FROM git_claim_thread_file_days ORDER BY thread_id, claimed_day").all(), [
      { thread_id: "canon", claimed_day: 1 }, { thread_id: "canon", claimed_day: 2 },
      { thread_id: "native-canon", claimed_day: 1 }, { thread_id: "native-shared", claimed_day: 1 },
    ]);
    assert.deepEqual(database.prepare("SELECT thread_id, claimed_path, released_at FROM git_claim_sessions ORDER BY claimed_path").all(), [
      { thread_id: "canon", claimed_path: "a.ts", released_at: null }, { thread_id: "canon", claimed_path: "b.ts", released_at: 5 },
    ]);
    // Import receipts retire with the history import itself; the claim facts they produced stay above.
    assert.equal(database.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('git_claim_imports', 'thread_usage_imports')").pluck().get(), 0);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("project overrides require a retained project owner", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    const admit = database.prepare("INSERT INTO workbench_projects(id) VALUES (?)");
    for (const invalid of ["old-relative-path", "legacy://old-path", "local://", "remote://", "workspace://"]) {
      assert.throws(() => admit.run(invalid), /CHECK/);
    }
    const insert = database.prepare("INSERT INTO codex_sandbox_network_project_overrides(project_id, enabled) VALUES (?, 1)");
    assert.throws(() => insert.run("local:///missing"), /FOREIGN KEY/);
    const owner = testProjectIds.project;
    admit.run(owner);
    insert.run(owner);
    assert.throws(() => database.prepare("DELETE FROM workbench_projects WHERE id = ?").run(owner), /FOREIGN KEY/);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("matching remote keys may belong to distinct concrete owners while historical owners lack metadata", () => {
  const database = new Database(":memory:");
  try {
    installWorkbenchDatabaseSchema(database);
    const insert = database.prepare("INSERT INTO workbench_projects(id, identity_key) VALUES (?, ?)");
    insert.run(testProjectIds.project, "remote://example.test/owner/repo");
    insert.run(testProjectIds.other, "remote://example.test/owner/repo");
    assert.throws(() => insert.run(testProjectIds.foreign, "not-an-identity"), /CHECK/);
    insert.run(testProjectIds.foreign, null);
    assert.throws(() => database.prepare(`UPDATE workbench_projects SET kind = 'git', name = 'repo',
      relative_path = 'repo', icon_source_key = 'generation' WHERE id = ?`).run(testProjectIds.foreign), /CHECK/);
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 3);
  } finally { database.close(); }
});

test("profile providers are durable references rather than a fixed product enum", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    assert.throws(() => insertProfile(database, "unadmitted", "codex"), /FOREIGN KEY/);
    database.prepare("INSERT INTO workbench_harnesses(id) VALUES (?)").run("future-provider");
    insertProfile(database, "profile", "future-provider");
    assert.equal((database.prepare("SELECT harness FROM workbench_composer_profiles WHERE id = ?").get("profile") as { harness: string }).harness, "future-provider");
    assert.throws(() => database.prepare("DELETE FROM workbench_harnesses WHERE id = ?").run("future-provider"), /FOREIGN KEY/);
  } finally { database.close(); }
});

test("upgrading standalone profiles backfills provider identity without changing profile data", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: 30 });
    insertProfile(database, "profile", "opencode", true);
    const before = database.prepare("SELECT * FROM workbench_composer_profiles").all();
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.providerReferences.version });
    assert.deepEqual(database.prepare("SELECT * FROM workbench_composer_profiles").all(), before);
    assert.deepEqual(database.prepare("SELECT id FROM workbench_harnesses").all(), [{ id: "opencode" }]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("provider upgrade preserves every legacy reference owner and its dependent data", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: 30 });
    database.exec(`
      INSERT INTO workbench_thread_state_threads
        (id, project_id, thread_kind, visibility, title, archived, pinned, snoozed, provider_observed, created_at, updated_at, activity_at)
      VALUES ('thread', 'project', 'topLevel', 'visible', 'retained', 0, 0, 0, 1, 1, 2, 3);
      INSERT INTO workbench_thread_state_provider_identities
        (project_id, harness_id, provider_thread_id, thread_id)
      VALUES ('project', 'opencode', 'native', 'thread');
      INSERT INTO workbench_thread_state_subagent_parents
        (id, project_id, harness_id, parent_thread_id, next_direct_subagent_index, legacy_id)
      VALUES ('parent', 'project', 'copilot', 'thread', 4, 'retained-parent');
      INSERT INTO workbench_thread_state_profiles (thread_id, selection_kind, harness_id, model)
      VALUES ('thread', 'custom', 'opencode', 'retained-model');
      INSERT INTO workbench_thread_state_project_profiles (project_id, selection_kind, harness_id, model)
      VALUES ('project', 'custom', 'copilot', 'project-model');
      INSERT INTO workbench_thread_state_drafts
        (draft_id, project_id, harness_id, prompt, model, pinned, snoozed, client_updated_at, created_at, updated_at)
      VALUES ('draft', 'project', 'opencode', 'important unsent input', 'draft-model', 1, 0, 5, 1, 5);
      INSERT INTO workbench_thread_state_draft_attachments (draft_id, attachment_index, opaque_json)
      VALUES ('draft', 0, '{"url":"retained-asset"}');
      INSERT INTO git_claim_thread_file_days
        (project_id, root_id, harness_id, thread_id, claimed_path, claimed_day)
      VALUES ('project', 'root', 'copilot', 'thread', 'src/file.ts', 1);
      INSERT INTO git_claim_imports
        (project_id, root_id, repository_root, workspace_root, checkpoint_ref, checkpoint_commit,
         harness_id, thread_id, observed_at, state, updated_at)
      VALUES ('project', 'root', '/repo', '/repo', 'retained-ref', 'retained-commit', 'opencode', 'thread', 1, 'completed', 2);
      INSERT INTO thread_usage_imports
        (project_id, harness_id, provider_thread_id, state, discovered_at, source_activity_at, updated_at)
      VALUES ('project', 'copilot', 'native', 'unavailable', 1, 2, 3);
    `);
    insertProfile(database, "profile", "codex", true);
    const tables = [
      "workbench_composer_profiles", "workbench_thread_state_provider_identities",
      "workbench_thread_state_subagent_parents", "workbench_thread_state_profiles",
      "workbench_thread_state_project_profiles", "workbench_thread_state_drafts",
      "workbench_thread_state_draft_attachments", "git_claim_thread_file_days",
      "git_claim_imports", "thread_usage_imports",
    ];
    const before = tables.map(table => database.prepare(`SELECT * FROM ${table}`).all());
    installWorkbenchDatabaseSchema(database, { targetVersion: 31 });
    installWorkbenchDatabaseSchema(database, { targetVersion: 31 });
    for (const [index, table] of tables.entries()) {
      assert.deepEqual(database.prepare(`SELECT * FROM ${table}`).all(), before[index], table);
    }
    assert.deepEqual(database.prepare("SELECT id FROM workbench_harnesses ORDER BY id").all(),
      [{ id: "codex" }, { id: "copilot" }, { id: "opencode" }]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});
