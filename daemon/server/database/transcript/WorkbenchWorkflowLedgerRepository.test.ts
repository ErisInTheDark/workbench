/*
 * No production exports. Tests the workflow ledger keeps Workbench filings, only successful switches, user-visible agent messages,
 * successful messages to the parent, successful settles, completed compactions and own unfiltered recalls, in transcript order across turns, anchored by
 * the latest successful mode and process document list set before its window.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { WORKBENCH_TURN_END_MARKER } from "workbench-shared/workbench/thread/thread-recovery-message";
import type { WorkbenchTranscriptAtomicObservation } from "./workbench-transcript-types.ts";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchTranscriptRepository from "./WorkbenchTranscriptRepository.ts";
import WorkbenchWorkflowLedgerRepository from "./WorkbenchWorkflowLedgerRepository.ts";

type FixtureItem = Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }>["item"];

function seedThread(database: Database.Database, threadId: string) {
  database.prepare("INSERT OR IGNORE INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
  database.prepare("INSERT OR IGNORE INTO workbench_harnesses(id) VALUES ('codex')").run();
  database.prepare(`INSERT INTO workbench_threads
    (id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES (?, ?, 'C:/project', 'thread', 1, 1, 1, 1)`).run(threadId, testProjectIds.project);
}

function settleTurn(database: Database.Database, threadId: string, turnIndex: number, items: FixtureItem[]) {
  const turnId = `${threadId}-${turnIndex}`;
  database.prepare(`INSERT INTO thread_turns
    (id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
    VALUES (?, ?, ?, 'codex', 'C:/project', ?, 'completed', ?)`).run(turnId, threadId, turnIndex, threadId, turnIndex + 1);
  database.prepare("INSERT INTO thread_turn_materializations(turn_id, thread_id, materialized_at) VALUES (?, ?, ?)").run(turnId, threadId, turnIndex + 1);
  new WorkbenchTranscriptRepository(database).settle(items.map((item): WorkbenchTranscriptAtomicObservation => ({
    kind: "item", lifecycle: "completed", observedAt: turnIndex + 1, item,
    threadId: WorkbenchThreadIdSchema.parse(threadId), turnId: WorkbenchTurnIdSchema.parse(turnId),
  })));
}

const WINDOW = 4;

/** Enough user-visible messages to fill a WINDOW-row ledger, pushing earlier calls out of it. */
function filler(): FixtureItem[] {
  return Array.from({ length: WINDOW }, (_, index) => ({
    type: "agentMessage", id: `m${index}`, text: "Working.", phase: "commentary", memoryCitation: null, delivery: null, questions: null,
  }));
}

function call(id: string, tool: string, args: object, options: { failed?: boolean; server?: string } = {}): FixtureItem {
  return {
    type: "mcpToolCall", id, server: options.server ?? "wb", tool, arguments: args,
    status: options.failed ? "failed" : "completed",
    result: options.failed ? null : { content: [{ type: "text", text: "ok" }], structuredContent: null, _meta: null },
    error: options.failed ? { message: "Not entered." } : null,
    durationMs: 1, appContext: null, pluginId: null, readOnlyHint: false,
  };
}

test("the ledger keeps Workbench proofs and successful mode switches in order across turns, including refused thread_state proofs", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    seedThread(database, "other");
    settleTurn(database, "thread", 0, [
      call("plan", "proof_of_work", { proofs: { "plan.result": "done" } }),
      call("rejected", "mode_set", { mode: "Brief" }, { failed: true }),
      call("foreign", "mode_set", { mode: "Brief" }, { server: "someone" }),
      call("done", "task_completed", {}),
    ]);
    settleTurn(database, "thread", 1, [call("brief", "mode_set", { mode: "Brief" }), call("late", "proof_of_work", { notApplicable: ["plan.verify"] })]);
    settleTurn(database, "thread", 2, [
      call("refused", "thread_state", { proofs: { "review.coverage": "ok" }, mode: "Review" }, { failed: true }),
      call("review", "thread_state", { mode: "Review", status: "completed" }),
    ]);
    settleTurn(database, "other", 0, [call("elsewhere", "mode_set", { mode: "Review" })]);

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database).read("thread"), [
      { kind: "proof", proof: { proofs: { "plan.result": "done" } } },
      { kind: "mode", mode: "Brief" },
      { kind: "proof", proof: { notApplicable: ["plan.verify"] } },
      { kind: "proof", proof: { proofs: { "review.coverage": "ok" } } },
      { kind: "mode", mode: "Review" },
    ]);
  } finally { database.close(); }
});

test("user-visible agent messages join the ledger in order; blank text and the bare turn-end marker do not", () => {
  const database = new Database(":memory:");
  const message = (id: string, text: string, phase: "commentary" | "final_answer" = "commentary"): FixtureItem => ({
    type: "agentMessage", id, text, phase, memoryCitation: null, delivery: null, questions: null,
  });
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [
      message("before", "Looking around."),
      call("brief", "thread_state", { mode: "Brief" }),
      message("blank", " \n"),
      message("end", `\n${WORKBENCH_TURN_END_MARKER}\n`, "final_answer"),
    ]);
    settleTurn(database, "thread", 1, [message("plan", "The plan."), call("implement", "thread_state", { mode: "Implement" })]);

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database).read("thread"), [
      { kind: "message", audience: "user" }, { kind: "mode", mode: "Brief" },
      { kind: "message", audience: "user" }, { kind: "mode", mode: "Implement" },
    ]);
  } finally { database.close(); }
});

test("completed compactions and unfiltered recalls of the thread's own history join the ledger in order", () => {
  const database = new Database(":memory:");
  const compaction = (id: string): FixtureItem => ({ type: "contextCompaction", id, status: "completed" });
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [call("inspect", "thread_state", { mode: "Inspect" }), compaction("failed")]);
    database.prepare(`UPDATE thread_item_context_compactions SET state = 'failed', error_text = 'Compaction failed.'
      WHERE item_id IN (SELECT id FROM thread_items WHERE turn_id = 'thread-0')`).run();
    settleTurn(database, "thread", 1, [
      compaction("compacted"),
      call("filtered", "thread_recall", { kinds: ["plan"] }),
      call("foreign", "thread_recall", { threadId: "other" }),
      call("broken", "thread_recall", {}, { failed: true }),
      call("recall", "thread_recall", { before: "ref" }),
    ]);

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database).read("thread"), [
      { kind: "mode", mode: "Inspect" }, { kind: "compaction" }, { kind: "recall" },
    ]);
  } finally { database.close(); }
});

test("a mode entered before the ledger window still governs the thread, without reopening older proofs", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [
      call("plan", "proof_of_work", { proofs: { "plan.result": "done" } }),
      call("implement", "thread_state", { mode: "Implement" }),
    ]);
    settleTurn(database, "thread", 1, filler());

    const ledger = new WorkbenchWorkflowLedgerRepository(database, WINDOW).read("thread");
    assert.deepEqual([ledger.length, ledger[0], ledger.some(entry => entry.kind === "proof")], [WINDOW + 1, { kind: "mode", mode: "Implement" }, false]);
  } finally { database.close(); }
});

test("workflow calls run through mcp_call on server wb count in the ledger; other servers and unrelated tools do not", () => {
  const database = new Database(":memory:");
  const wrapped = (id: string, tool: string, args: object, options: { failed?: boolean; server?: string; target?: string } = {}) =>
    call(id, "mcp_call", { server: options.target ?? "wb", tool, arguments: args }, options);
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [
      wrapped("brief", "thread_state", { mode: "Brief", processDocuments: ["notes.md"], proofs: { "plan.result": "done" } }),
      wrapped("refused", "thread_state", { mode: "Implement", proofs: { "plan.verify": "ok" } }, { failed: true }),
      wrapped("recall", "thread_recall", {}),
      wrapped("parent", "message_agent", { parent: true, message: "plan", userVisibleSimpleVersion: "plan" }),
      wrapped("user-server", "thread_state", { mode: "Review" }, { target: "docs" }),
      wrapped("unrelated", "rg", { args: ["x"] }),
    ]);

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database).read("thread"), [
      { kind: "proof", proof: { proofs: { "plan.result": "done" } } },
      { kind: "processDocuments", paths: ["notes.md"] },
      { kind: "mode", mode: "Brief" },
      { kind: "proof", proof: { proofs: { "plan.verify": "ok" } } },
      { kind: "recall" },
      { kind: "message", audience: "parent" },
    ]);
  } finally { database.close(); }
});

test("a mode entered through mcp_call before the ledger window still governs the thread", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [
      call("old", "thread_state", { mode: "Inspect" }),
      call("implement", "mcp_call", { server: "wb", tool: "thread_state", arguments: { mode: "Implement" } }),
      call("user-server", "mcp_call", { server: "docs", tool: "thread_state", arguments: { mode: "Review" } }),
    ]);
    settleTurn(database, "thread", 1, filler());

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database, WINDOW).read("thread")[0], { kind: "mode", mode: "Implement" });
  } finally { database.close(); }
});

test("process documents listed before the ledger window stay listed, directly or through mcp_call; refused listings never anchor", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "direct");
    seedThread(database, "wrapped");
    settleTurn(database, "direct", 0, [
      call("old", "thread_state", { processDocuments: ["old.md"] }),
      call("listed", "thread_state", { mode: "Implement", processDocuments: ["notes.md", "status.md"], proofs: { "plan.result": "done" } }),
      call("refused", "thread_state", { processDocuments: ["tracked.md"] }, { failed: true }),
    ]);
    settleTurn(database, "direct", 1, filler());
    settleTurn(database, "wrapped", 0, [call("listed", "mcp_call", { server: "wb", tool: "thread_state", arguments: { processDocuments: ["notes.md"] } })]);
    settleTurn(database, "wrapped", 1, filler());

    const repository = new WorkbenchWorkflowLedgerRepository(database, WINDOW);
    assert.deepEqual(repository.read("direct").filter(entry => entry.kind !== "message"), [
      { kind: "mode", mode: "Implement" }, { kind: "processDocuments", paths: ["notes.md", "status.md"] },
    ]);
    assert.deepEqual(repository.read("wrapped").filter(entry => entry.kind !== "message"), [
      { kind: "processDocuments", paths: ["notes.md"] },
    ]);
  } finally { database.close(); }
});

test("a list cleared before the ledger window stays cleared, and legacy alwaysEditable listings anchor too", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "cleared");
    seedThread(database, "legacy");
    settleTurn(database, "cleared", 0, [call("listed", "thread_state", { processDocuments: ["notes.md"] }), call("clear", "thread_state", { processDocuments: [] })]);
    settleTurn(database, "cleared", 1, filler());
    settleTurn(database, "legacy", 0, [call("listed", "thread_state", { alwaysEditable: ["notes.md"] })]);
    settleTurn(database, "legacy", 1, filler());

    const documents = (threadId: string) => new WorkbenchWorkflowLedgerRepository(database, WINDOW).read(threadId).filter(entry => entry.kind === "processDocuments");
    assert.deepEqual(documents("cleared"), [{ kind: "processDocuments", paths: [] }]);
    assert.deepEqual(documents("legacy"), [{ kind: "processDocuments", paths: ["notes.md"] }]);
  } finally { database.close(); }
});

test("successful settles and settling stops join the ledger, directly or through mcp_call; plain and failed ones do not", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [
      call("open", "thread_state", { mode: "Implement" }),
      call("settle", "subagent_settle", { names: ["posy"], handover: true }),
      call("stop", "subagent_stop", { names: ["posy"] }),
      call("blocked", "subagent_settle", { names: ["posy"] }, { failed: true }),
      call("stop-settle", "mcp_call", { server: "wb", tool: "subagent_stop", arguments: { names: ["posy"], settle: true } }),
    ]);

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database).read("thread"), [
      { kind: "mode", mode: "Implement" }, { kind: "settle" }, { kind: "settle" },
    ]);
  } finally { database.close(); }
});

test("messages to the parent join the ledger in order; sibling and failed messages do not", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database);
    seedThread(database, "thread");
    settleTurn(database, "thread", 0, [
      call("brief", "thread_state", { mode: "Brief" }),
      call("sibling", "message_agent", { name: "mira", message: "hi", userVisibleSimpleVersion: "hi" }),
      call("dropped", "message_agent", { parent: true, message: "plan", userVisibleSimpleVersion: "plan" }, { failed: true }),
      call("plan", "message_agent", { parent: true, message: "plan", userVisibleSimpleVersion: "plan" }),
      call("implement", "thread_state", { mode: "Implement" }),
    ]);

    assert.deepEqual(new WorkbenchWorkflowLedgerRepository(database).read("thread"), [
      { kind: "mode", mode: "Brief" }, { kind: "message", audience: "parent" }, { kind: "mode", mode: "Implement" },
    ]);
  } finally { database.close(); }
});
