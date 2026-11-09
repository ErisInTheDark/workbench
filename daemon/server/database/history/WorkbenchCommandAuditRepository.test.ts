/*
 * Exports: none. Behaviour tests for shell command audits over stored transcript rows: which rows count as commands, ranking,
 * scope, windows, patterns and trend buckets.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchCommandAuditRepository from "./WorkbenchCommandAuditRepository";

const HOUR = 3_600_000;

function fixture() {
  const db = new Database(":memory:");
  installWorkbenchDatabaseSchema(db);
  db.pragma("foreign_keys = ON");
  db.prepare("INSERT INTO workbench_harnesses(id) VALUES ('codex')").run();
  for (const [index, id] of ["wb-one", "wb-two"].entries()) {
    const projectId = index === 0 ? testProjectIds.project : testProjectIds.other;
    db.prepare("INSERT INTO workbench_projects (id) VALUES (?)").run(projectId);
    db.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at, archived)
      VALUES (?, ?, ?, ?, 3, 1, 1, 1, 0)`).run(id, projectId, `/project-${index}`, id);
    db.prepare(`INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
      VALUES (?, ?, 0, 'codex', '/', ?, 'completed', 1)`).run(`${id}-turn`, id, `native-${index}`);
  }
  let next = 0;
  const operation = (thread: string, createdAt: number, sourceKind: "tool" | "process") => {
    const id = ++next;
    const publicId = `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
    db.prepare("INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES (?, ?)").run(publicId, thread);
    db.prepare(`INSERT INTO workbench_transcript_item_source_aliases(turn_id, source_kind, reference, component_kind, component_index, thread_id, item_identity_id)
      VALUES (?, 'stable', ?, 'item', 0, ?, ?)`).run(`${thread}-turn`, `source-${id}`, thread, publicId);
    db.prepare(`INSERT INTO thread_items(id, public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'operation', ?, ?)`).run(id, publicId, thread, `${thread}-turn`, id, createdAt, createdAt);
    db.prepare("INSERT INTO thread_item_operations(item_id, source_kind, source_revision) VALUES (?, ?, 0)").run(id, sourceKind);
    return id;
  };
  const shell = (thread: string, createdAt: number, command: string, durationMs: number | null, server = "wb") => {
    const id = operation(thread, createdAt, "tool");
    const state = durationMs === null ? "inProgress" : "completed";
    db.prepare(`INSERT INTO thread_operation_tool_sources(item_id, source_revision, tool_kind, state, tool_name, duration_ms)
      VALUES (?, 0, 'callable', ?, 'shell', ?)`).run(id, state, durationMs);
    db.prepare(`INSERT INTO thread_operation_callable_tool_sources(item_id, source_revision, state, tool_name, callable_kind, server_name, arguments_json)
      VALUES (?, 0, ?, 'shell', 'mcp', ?, ?)`).run(id, state, server, JSON.stringify({ command }));
  };
  const process = (thread: string, createdAt: number, command: string, durationMs: number) => {
    const id = operation(thread, createdAt, "process");
    db.prepare(`INSERT INTO thread_operation_process_sources(item_id, source_revision, state, command, cwd, duration_ms)
      VALUES (?, 0, 'failed', ?, '/', ?)`).run(id, command, durationMs);
  };
  return { db, shell, process, audit: new WorkbenchCommandAuditRepository(db) };
}

test("finished Workbench shells and native process runs rank by run time within the selected threads and window", () => {
  const { db, shell, process, audit } = fixture();
  try {
    shell("wb-one", 10, "pnpm test", 5_000);
    process("wb-one", 20, "Get-ChildItem -Recurse", 9_000);
    shell("wb-one", 30, "still running", null);
    shell("wb-one", 40, "other server shell", 99_000, "elsewhere");
    shell("wb-two", 50, "other thread", 50_000);
    shell("wb-one", 5_000, "after the window", 70_000);
    const longest = { view: "longest" as const, pattern: null, since: null, until: 1_000, offset: 0, limit: 10 };
    const page = audit.read({ threadIds: ["wb-one"] }, longest);
    assert.deepEqual(page.rows.map(row => [row.command, row.durationMs, row.state]), [
      ["Get-ChildItem -Recurse", 9_000, "failed"], ["pnpm test", 5_000, "completed"],
    ]);
    assert.deepEqual(audit.read({ threadIds: ["wb-one"] }, { ...longest, offset: 1, limit: 1 }).rows.map(row => row.command), ["pnpm test"]);
    assert.deepEqual(audit.read({ threadIds: ["wb-one"] }, { ...longest, since: 15 }).rows.map(row => row.command), ["Get-ChildItem -Recurse"]);
    assert.deepEqual(audit.read({ projectId: testProjectIds.other }, longest).rows.map(row => row.threadId), ["wb-two"]);
    assert.deepEqual(audit.read({ threadIds: [] }, longest).rows, []);
  } finally { db.close(); }
});

test("a pattern matches commands case-insensitively and trend buckets sum each window from the asker's local midnight", () => {
  const { db, shell, audit } = fixture();
  try {
    const zoneOffsetMs = 13 * HOUR;
    const midnight = 100 * 24 * HOUR - zoneOffsetMs;
    shell("wb-one", midnight + HOUR, "PNPM TEST --filter a", 2_000);
    shell("wb-one", midnight + 2 * HOUR, "pnpm test", 4_000);
    shell("wb-one", midnight - HOUR, "pnpm test", 1_000);
    shell("wb-one", midnight + 3 * HOUR, "pnpm typecheck", 60_000);
    const trend = audit.read({ threadIds: ["wb-one"] }, {
      view: "trend", pattern: "pnpm test", since: null, until: midnight + 24 * HOUR, bucketMs: 24 * HOUR, zoneOffsetMs,
    });
    assert.deepEqual(trend.buckets, [
      { start: midnight, count: 2, sumMs: 6_000, minMs: 2_000, maxMs: 4_000 },
      { start: midnight - 24 * HOUR, count: 1, sumMs: 1_000, minMs: 1_000, maxMs: 1_000 },
    ]);
  } finally { db.close(); }
});
