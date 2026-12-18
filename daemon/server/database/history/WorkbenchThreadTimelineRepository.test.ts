/*
 * No production exports. Protect one bounded classified read of a thread's work and its live activity facts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import { SUBAGENT_SHELL_POLICY_STOP_MARKER } from "../../lib/workbench/subagent/subagent-shell-policy";
import WorkbenchThreadTimelineRepository from "./WorkbenchThreadTimelineRepository";
import { analyseThreadTimeline } from "../../transcript/thread-timeline";
import WorkbenchTurnProfileRepository from "../thread-state/WorkbenchTurnProfileRepository";

function itemPublicId(id: number) {
  return `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
}

test("timeline excludes genuine Workbench waits including deferred calls, not namesakes", () => {
  const { addTurn, call, db } = fixture();
  try {
    addTurn("turn", 0, "completed", 5_000);
    call(1, "turn", 0, 100, "subagent_wait", { server: "wb", completedAt: 1_000 });
    call(2, "turn", 1, 1_000, "mcp_call", {
      server: "wb", completedAt: 2_000,
      args: { server: "wb", tool: "git_arc_wait", arguments: {} },
    });
    call(3, "turn", 2, 2_000, "request_user_input", { server: "other", completedAt: 3_000 });
    call(4, "turn", 3, 3_000, "shell_wait", { server: "wb", completedAt: 4_000 });
    call(5, "turn", 4, 4_000, "mcp_call", {
      server: "wb", completedAt: 5_000,
      args: { server: "other", tool: "git_arc_wait", arguments: {} },
    });
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null })!;
    assert.deepEqual(facts.events.flatMap(event => event.call ? [Boolean(event.call.longWait)] : []), [true, true, false, true, false]);
    assert.equal(Reflect.get(analyseThreadTimeline(facts), "timing")?.waitMs, 2_900);
  } finally { db.close(); }
});

test("interaction timing recovers expired wait durations without counting the tool twice", () => {
  const { addTurn, call, db, questionnaire } = fixture();
  try {
    addTurn("turn", 0, "completed", 5_000);
    call(1, "turn", 0, 100, "request_user_input", { server: "wb" });
    db.prepare("UPDATE thread_item_timelines SET started_at = NULL, completed_at = 100, first_seen_at = 100, last_seen_at = 100 WHERE item_id = 1").run();
    questionnaire(2, "turn", 1, 100);
    db.prepare("UPDATE thread_item_interactions SET resolved_at = 4_000 WHERE item_id = 2").run();
    call(3, "turn", 2, 4_500, "read");
    const analysis = analyseThreadTimeline(new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null })!);
    assert.equal(analysis.timing.waitMs, 3_900);
    assert.equal(analysis.timing.unmeasuredWaits, 0);
    assert.equal(analysis.timing.workMs, 600);
  } finally { db.close(); }
});

test("a context window is the run of turns sharing one provider session, counted back from the current one", () => {
  const { addTurn, call, db } = fixture();
  try {
    addTurn("t0", 0, "completed", 1_000, "first");
    addTurn("t1", 1, "completed", 1_000, "first");
    addTurn("t2", 2, "completed", 1_000, "second");
    addTurn("t3", 3, "completed", 1_000, "second");
    ["t0", "t1", "t2", "t3"].forEach((turn, index) => call(index + 1, turn, 0, 100 * (index + 1), "read", { modelResponse: `r${index}` }));
    db.prepare(`INSERT INTO thread_turn_model_responses(turn_id, model_response, input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens)
      VALUES ('t2', 'r2', 9000, 8000, 500, 40)`).run();
    const repository = new WorkbenchThreadTimelineRepository(db);
    const current = repository.read("thread", { since: null, until: null, window: 0 })!;
    assert.deepEqual(current.window, { index: 0, firstTurnIndex: 2, lastTurnIndex: 3 });
    assert.deepEqual(current.events.map(event => event.turnId), ["t2", "t3"]);
    assert.deepEqual(current.responses.map(response => response.usage), [
      { inputTokens: 9_000, cachedInputTokens: 8_000, cacheWriteInputTokens: 500, outputTokens: 40 },
    ]);
    assert.deepEqual(repository.read("thread", { since: null, until: null, window: 1 })!.events.map(event => event.turnId), ["t0", "t1"]);
    assert.throws(() => repository.read("thread", { since: null, until: null, window: 2 }),
      (error: Error) => error.name === "HistoryQueryError" && /has 2 context windows/u.test(error.message));
  } finally { db.close(); }
});

function fixture() {
  const db = new Database(":memory:");
  installWorkbenchDatabaseSchema(db);
  db.pragma("foreign_keys = ON");
  db.prepare("INSERT INTO workbench_harnesses(id) VALUES ('claude')").run();
  db.prepare("INSERT INTO workbench_projects (id) VALUES (?)").run(testProjectIds.project);
  db.prepare(`INSERT INTO workbench_threads(id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at)
    VALUES ('thread', ?, '/project', 'Lovage', 3, 1, 1, 1)`).run(testProjectIds.project);
  const addTurn = (id: string, index: number, state = "completed", endedAt: number | null = 1_000, session = `native-${index}`) => {
    db.prepare(`INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at, ended_at)
      VALUES (?, 'thread', ?, 'claude', '/', ?, ?, 1, ?)`).run(id, index, session, state, endedAt);
  };
  const addItem = (id: number, turn: string, type: string, position: number, createdAt: number) => {
    const publicId = itemPublicId(id);
    db.prepare("INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES (?, 'thread')").run(publicId);
    db.prepare(`INSERT INTO thread_items(id, public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
      VALUES (?, ?, 'thread', ?, ?, ?, ?, ?)`).run(id, publicId, turn, position, type, createdAt, createdAt);
    return id;
  };
  const timeline = (id: number, startedAt: number | null, completedAt: number | null, response: string | null) => {
    db.prepare(`INSERT INTO thread_item_timelines(item_id, started_at, completed_at, first_seen_at, last_seen_at, model_response)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, startedAt, completedAt, startedAt ?? completedAt, completedAt, response);
  };
  const call = (id: number, turn: string, position: number, at: number, tool: string, options: {
    args?: object; completedAt?: number; durationMs?: number; modelResponse?: string | null; namespace?: string;
    server?: string; state?: string; success?: number | null;
  } = {}) => {
    addItem(id, turn, "operation", position, at);
    db.prepare("INSERT INTO thread_item_operations(item_id, source_kind, source_revision) VALUES (?, 'tool', 0)").run(id);
    db.prepare("INSERT INTO thread_operation_tool_sources(item_id, source_revision, tool_kind, state, tool_name) VALUES (?, 0, 'callable', ?, ?)")
      .run(id, options.state ?? "completed", tool);
    db.prepare(`INSERT INTO thread_operation_callable_tool_sources(item_id, source_revision, state, tool_name, callable_kind, namespace, server_name, arguments_json, success)
      VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, options.state ?? "completed", tool, options.server ? "mcp" : "dynamic",
      options.namespace ?? null, options.server ?? null, JSON.stringify(options.args ?? {}), options.success ?? null,
    );
    timeline(id, at, options.completedAt ?? at + 100, options.modelResponse ?? null);
    return id;
  };
  const shell = (id: number, turn: string, position: number, at: number, options: {
    actions?: Array<{ kind: string; name?: string; path?: string }>; durationMs?: number; errorText?: string; state?: string;
  } = {}) => {
    addItem(id, turn, "operation", position, at);
    db.prepare("INSERT INTO thread_item_operations(item_id, source_kind, source_revision) VALUES (?, 'process', 0)").run(id);
    db.prepare(`INSERT INTO thread_operation_process_sources(item_id, source_revision, state, command, cwd, duration_ms, error_text)
      VALUES (?, 0, ?, 'pnpm test', 'C:/project', ?, ?)`).run(id, options.state ?? "completed", options.durationMs ?? 100, options.errorText ?? null);
    (options.actions ?? []).forEach((action, index) => {
      db.prepare(`INSERT INTO thread_process_command_actions(item_id, action_index, action_kind, command, name, path)
        VALUES (?, ?, ?, 'read', ?, ?)`).run(id, index, action.kind, action.name ?? null, action.path ?? null);
    });
    timeline(id, at, options.state === "inProgress" ? null : at + (options.durationMs ?? 100), null);
    return id;
  };
  const fileChange = (id: number, turn: string, position: number, at: number, paths: readonly string[], state = "completed") => {
    addItem(id, turn, "fileChange", position, at);
    db.prepare("INSERT INTO thread_item_file_changes(item_id, state) VALUES (?, ?)").run(id, state);
    paths.forEach((path, index) => {
      db.prepare("INSERT INTO thread_file_changes(item_id, change_index, path, change_kind, diff) VALUES (?, ?, ?, 'update', '')")
        .run(id, index, path);
    });
    timeline(id, at, at + 50, null);
    return id;
  };
  const compaction = (id: number, turn: string, position: number, at: number) => {
    addItem(id, turn, "contextCompaction", position, at);
    db.prepare("INSERT INTO thread_item_context_compactions(item_id, state) VALUES (?, 'completed')").run(id);
    return id;
  };
  const questionnaire = (id: number, turn: string, position: number, at: number, state = "answered") => {
    addItem(id, turn, "questionnaire", position, at);
    db.prepare(`INSERT INTO thread_item_interactions(item_id, item_type, thread_id, request_key, request_id, title, summary, submit_label, state, resolved_at)
      VALUES (?, 'questionnaire', 'thread', 'key', 'id', 'Title', 'Summary', 'Submit', ?, ?)`).run(id, state, at);
    return id;
  };
  const userMessage = (id: number, turn: string, position: number, at: number, kind: "initial" | "steer" = "initial", text = "hi") => {
    addItem(id, turn, "userMessage", position, at);
    db.prepare("INSERT INTO thread_item_user_messages(item_id, input_kind, delivery_state) VALUES (?, ?, 'delivered')").run(id, kind);
    db.prepare("INSERT INTO thread_user_message_parts(item_id, part_index, part_type, text) VALUES (?, 0, 'text', ?)").run(id, text);
    return id;
  };
  const output = (id: number, turn: string, position: number, at: number, name: string, namespace: string, body: string) => {
    addItem(id, turn, "functionCallOutput", position, at);
    db.prepare(`INSERT INTO thread_item_tool_outputs(item_id, item_type, name, namespace, body_kind, body_text)
      VALUES (?, 'functionCallOutput', ?, ?, 'text', ?)`).run(id, name, namespace, body);
    timeline(id, at, at, null);
    return id;
  };
  const assistant = (id: number, turn: string, position: number, at: number, text = "done") => {
    addItem(id, turn, "assistantMessage", position, at);
    db.prepare(`INSERT INTO thread_item_assistant_messages(item_id, state, phase, text) VALUES (?, 'completed', 'finalAnswer', ?)`).run(id, text);
    timeline(id, at, at + 500, null);
    return id;
  };
  const context = (used: number, window: number) => {
    db.prepare(`INSERT INTO thread_context_usage(thread_id, state, model_context_window, last_input_tokens,
      last_cached_input_tokens, last_cache_write_input_tokens, last_output_tokens, last_reasoning_output_tokens,
      last_total_tokens, total_input_tokens, total_cached_input_tokens, total_cache_write_input_tokens,
      total_output_tokens, total_reasoning_output_tokens, total_tokens)
      VALUES ('thread', 'reported', ?, ?, 0, 0, 0, 0, ?, ?, 0, 0, 0, 0, ?)`).run(window, used, used, used, used);
  };
  const usage = (turn: string, model: string | null, total: number) => {
    db.prepare(`INSERT INTO thread_turn_usage(turn_id, model, cumulative_input_tokens, cumulative_cached_input_tokens,
      cumulative_cache_write_input_tokens, cumulative_output_tokens, cumulative_reasoning_output_tokens,
      cumulative_total_tokens, usage_data_version, usage_observed_at)
      VALUES (?, ?, ?, 0, 0, 0, 0, ?, 2, 1)`).run(turn, model, total, total);
  };
  const expired = (turn: string) => {
    db.prepare("INSERT INTO thread_turn_payload_retention(turn_id, expired_at) VALUES (?, 5)").run(turn);
  };
  return {
    addItem, addTurn, assistant, call, compaction, context, db, expired, fileChange, output, questionnaire, shell, usage, userMessage,
  };
}

test("one bounded read classifies provider reads, edits, shells and file changes", () => {
  const { addTurn, call, db, fileChange, shell } = fixture();
  try {
    addTurn("turn", 0);
    call(1, "turn", 0, 100, "Read", { args: { file_path: "C:/project/a.ts", limit: 40, offset: 40 }, modelResponse: "msg-1", namespace: "claude" });
    call(2, "turn", 1, 200, "Edit", { args: { file_path: "C:/project/a.ts" }, modelResponse: "msg-1", namespace: "claude" });
    call(3, "turn", 2, 300, "rg", { args: { pattern: "usageDelta" }, modelResponse: "msg-1", namespace: "claude" });
    shell(4, "turn", 3, 400, { actions: [{ kind: "read", name: "read", path: "C:/project/b.ts" }] });
    shell(5, "turn", 4, 500, { actions: [{ kind: "unknown" }] });
    fileChange(6, "turn", 5, 600, ["C:/project/c.ts"]);
    call(7, "turn", 6, 700, "read", { args: { filePath: "C:/project/d.ts" }, namespace: "opencode" });
    shell(8, "turn", 7, 800, { actions: [{ kind: "read", name: "read", path: "a.ts" }, { kind: "unknown" }] });
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    const calls = facts.events.flatMap(event => event.call ? [event.call] : []);
    assert.deepEqual(calls.map(call => [call.tool, call.activity]), [
      ["Read", "read"], ["Edit", "edit"], ["rg", "tool"], ["read", "read"], ["shell", "shell"], ["patch", "edit"],
      ["read", "read"], ["shell", "shell"],
    ]);
    assert.deepEqual(calls[0]?.paths, ["C:/project/a.ts"]);
    assert.equal(calls[0]?.range, "40-80", "a bounded read keeps the range it named");
    assert.deepEqual(calls[5]?.paths, ["C:/project/c.ts"]);
    assert.deepEqual(calls[6]?.paths, ["C:/project/d.ts"]);
    assert.deepEqual(facts.events.filter(event => event.call).map(event => event.modelResponse),
      ["msg-1", "msg-1", "msg-1", null, null, null, null, null]);
    assert.equal(facts.truncated, false);
  } finally { db.close(); }
});

test("a wb rm call counts as a file edit only on a wb server, never on an unrelated mcp server", () => {
  const { addTurn, call, db } = fixture();
  try {
    addTurn("turn", 0);
    call(1, "turn", 0, 100, "rm", { args: { paths: ["C:/project/a.ts"] }, server: "wb" });
    call(2, "turn", 1, 200, "rm", { args: { paths: ["C:/project/b.ts"] }, server: "other" });
    call(3, "turn", 2, 300, "rm", { args: { paths: ["C:/project/c.ts"] }, server: "wbex" });
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.deepEqual(facts.events.flatMap(event => event.call ? [event.call.activity] : []), [
      "edit", "tool", "edit",
    ]);
  } finally { db.close(); }
});

test("mode switches split phases only when they applied, and re-selecting the current mode is not a switch", () => {
  const { addTurn, call, compaction, db } = fixture();
  try {
    addTurn("turn", 0);
    call(1, "turn", 0, 100, "thread_state", { args: { mode: "Inspect" }, server: "wb" });
    call(2, "turn", 1, 200, "thread_state", { args: { mode: "Inspect" }, server: "wb" });
    call(3, "turn", 2, 300, "thread_state", { args: { mode: "Review" }, server: "wb", state: "failed" });
    call(4, "turn", 3, 400, "mcp_call", {
      args: { arguments: { mode: "Brief" }, server: "wb", tool: "thread_state" }, server: "wb",
    });
    call(5, "turn", 4, 500, "unrelated", { args: {}, server: "other" });
    compaction(6, "turn", 5, 600);
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.deepEqual(facts.events.filter(event => event.kind === "mode").map(event => event.label),
      ["mode Inspect", "mode Brief"], "a refused switch never renames a phase, and neither does a repeated one");
    assert.equal(facts.compactions, 1);
  } finally { db.close(); }
});

test("phases start at turns, including compaction continuation, and mode switches, not mid-turn inputs", () => {
  const { addTurn, call, compaction, db, output, questionnaire, userMessage } = fixture();
  try {
    addTurn("turn", 0);
    db.prepare("UPDATE thread_turns SET created_at = 100 WHERE id = 'turn'").run();
    userMessage(1, "turn", 0, 100);
    userMessage(2, "turn", 1, 200, "steer");
    output(3, "turn", 2, 300, "agent_message", "workbench",
      `Notice: Agent "Hazel" has sent you a message.\n<wb:agent-message from="Hazel" thread="other">hello</wb:agent-message>`);
    questionnaire(4, "turn", 3, 400);
    db.prepare("UPDATE thread_item_interactions SET resolved_at = 450 WHERE item_id = 4").run();
    questionnaire(5, "turn", 4, 500, "cancelled");
    compaction(6, "turn", 5, 600);
    db.prepare(`INSERT INTO thread_item_context_compaction_handoffs(item_id, handoff_text, delivered_at)
      VALUES (6, 'handoff', 700)`).run();
    output(7, "turn", 6, 800, "agent_message", "workbench", "mid-turn sibling update");
    addTurn("next", 1, "completed", 1_300);
    db.prepare("UPDATE thread_turns SET created_at = 710 WHERE id = 'next'").run();
    output(8, "next", 0, 710, "agent_message", "workbench", "compaction handoff starts a new turn");
    call(9, "next", 1, 1_100, "thread_state", { args: { mode: "Implement" }, server: "wb" });
    addTurn("last", 2, "completed", 1_600);
    db.prepare("UPDATE thread_turns SET created_at = 1400 WHERE id = 'last'").run();
    userMessage(10, "last", 0, 1_400);
    call(11, "last", 1, 1_500, "Read", { namespace: "claude" });
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.deepEqual(analyseThreadTimeline(facts).phases.map(phase => phase.startedAt), [100, 710, 1_100, 1_400],
      "handoff delivery and the turn it opens are one boundary, not two");
    const handoffWindow = new WorkbenchThreadTimelineRepository(db).read("thread", { since: 650, until: null, window: null });
    assert.ok(handoffWindow);
    assert.deepEqual(analyseThreadTimeline(handoffWindow).phases.map(phase => phase.startedAt), [710, 1_100, 1_400],
      "the new turn stays in the window even when its original compaction item predates the window");
    const bounded = new WorkbenchThreadTimelineRepository(db).read("thread", { since: 800, until: null, window: null });
    assert.ok(bounded);
    assert.deepEqual(analyseThreadTimeline(bounded).phases.map(phase => phase.startedAt), [800, 1_100, 1_400],
      "a mid-turn window does not invent a new turn or pull an earlier boundary into the window");
  } finally { db.close(); }
});

test("model output bounds the window without starting a phase", () => {
  const { addTurn, assistant, call, db } = fixture();
  try {
    addTurn("turn", 0);
    call(1, "turn", 0, 100, "Read", { args: { file_path: "a.ts" }, namespace: "claude" });
    assistant(2, "turn", 1, 900);
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.deepEqual(facts.events.map(event => event.kind), ["call", "output"]);
    assert.equal(facts.events[1]?.endsAt, 1_400, "final model work carries its own end");
  } finally { db.close(); }
});

test("a measured duration fills a completed-only observation instead of a zero-width span", () => {
  const { addTurn, db } = fixture();
  try {
    addTurn("turn", 0);
    // A completed-only observation can land with no start; the tool source still measured the call.
    db.prepare(`INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES (?, 'thread')`).run(itemPublicId(1));
    db.prepare(`INSERT INTO thread_items(id, public_id, thread_id, turn_id, item_position, type, created_at, updated_at)
      VALUES (1, ?, 'thread', 'turn', 0, 'operation', 200, 200)`).run(itemPublicId(1));
    db.prepare("INSERT INTO thread_item_operations(item_id, source_kind, source_revision) VALUES (1, 'tool', 0)").run();
    db.prepare("INSERT INTO thread_operation_tool_sources(item_id, source_revision, tool_kind, state, tool_name, duration_ms) VALUES (1, 0, 'callable', 'completed', 'Edit', 30)")
      .run();
    db.prepare(`INSERT INTO thread_operation_callable_tool_sources(item_id, source_revision, state, tool_name, callable_kind, namespace, arguments_json)
      VALUES (1, 0, 'completed', 'Edit', 'dynamic', 'claude', '{"file_path":"b.ts"}')`).run();
    db.prepare(`INSERT INTO thread_item_timelines(item_id, started_at, completed_at, first_seen_at, last_seen_at)
      VALUES (1, NULL, 200, 200, 200)`).run();
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    const edit = facts.events.find(event => event.position === 1)?.call;
    assert.ok(edit);
    assert.equal(edit.endedAt - edit.startedAt, 30, "a known duration beats a zero-width observation");
  } finally { db.close(); }
});

test("a running call in a live turn measures to this read, while a settled turn's row stays put", () => {
  const { addTurn, db, shell } = fixture();
  try {
    addTurn("settled", 0, "completed");
    shell(1, "settled", 0, 100, { state: "inProgress", durationMs: 0 });
    addTurn("live", 1, "inProgress");
    shell(2, "live", 0, 200, { state: "inProgress", durationMs: 0 });
    const before = Date.now();
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    const settled = facts.events.find(event => event.position === 1)?.call;
    const live = facts.events.find(event => event.position === 2)?.call;
    assert.equal(settled?.endedAt, 100, "a stale settled row never grows to now");
    assert.ok((live?.endedAt ?? 0) >= before, "a live turn's running call is current work");
    const over = new WorkbenchThreadTimelineRepository(db).readTurn("live");
    assert.equal(over?.events[0]?.call?.endedAt, 200, "one turn read as over never grows its unfinished call to now");
  } finally { db.close(); }
});

test("a live turn's work runs to this read, while an unended settled turn and a turn read as over never grow", () => {
  const { addTurn, db, shell } = fixture();
  try {
    addTurn("stopped", 0, "interrupted", null);
    shell(1, "stopped", 0, 100);
    addTurn("live", 1, "inProgress", null);
    shell(2, "live", 0, 200);
    db.prepare(`INSERT INTO thread_turn_model_responses(turn_id, model_response, requested_at, first_output_at, completed_at)
      VALUES ('live', 'r1', 150, 190, NULL)`).run();
    const before = Date.now();
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    const [stopped, live] = facts.turns;
    assert.equal(stopped?.endedAt, 1, "a settled turn without an end never grows to now");
    assert.ok((live?.endedAt ?? 0) >= before, "a live turn is current work");
    assert.deepEqual(facts.responses, [{ completedAt: null, firstOutputAt: 190, modelResponse: "r1", requestedAt: 150, turnId: "live", usage: null }]);
    assert.equal(new WorkbenchThreadTimelineRepository(db).readTurn("live")?.turns[0]?.endedAt, 1);
  } finally { db.close(); }
});

test("a denied edit attempt is not an applied edit, so it never becomes the last edit", () => {
  const { addTurn, call, db, fileChange } = fixture();
  try {
    addTurn("turn", 0);
    call(1, "turn", 0, 100, "Edit", { args: { file_path: "a.ts" }, namespace: "claude", state: "failed", success: 0 });
    fileChange(2, "turn", 1, 200, ["C:/project/b.ts"], "declined");
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.deepEqual(facts.events.flatMap(event => event.call ? [event.call.activity] : []), ["tool", "tool"]);
    const activity = new WorkbenchThreadTimelineRepository(db).readActivity("thread");
    assert.equal(activity.lastEditAt, null, "a refused edit never reads as a real change");
  } finally { db.close(); }
});

test("activity reports a live turn's running calls and the newest edit", () => {
  const { addTurn, call, compaction, db, shell } = fixture();
  try {
    addTurn("settled", 0, "completed");
    shell(1, "settled", 0, 100, { state: "inProgress", durationMs: 0 });
    addTurn("live", 1, "inProgress");
    shell(2, "live", 0, 200, { state: "inProgress", durationMs: 0 });
    call(3, "live", 1, 300, "Edit", { args: { file_path: "C:/project/a.ts" }, completedAt: 400, namespace: "claude" });
    compaction(4, "live", 2, 500);
    call(5, "live", 3, 600, "mcp_call", { server: "wb", state: "inProgress", args: { server: "wb", tool: "git_arc_wait", arguments: {} } });
    call(6, "live", 4, 700, "subagent_wait", { server: "wb", state: "inProgress" });
    const activity = new WorkbenchThreadTimelineRepository(db).readActivity("thread");
    assert.deepEqual(activity.runningCalls, [
      { itemId: itemPublicId(2), kind: "shell", label: "pnpm test", since: 200 },
      { itemId: itemPublicId(5), kind: "tool", label: "git_arc_wait", since: 600 },
      { itemId: itemPublicId(6), kind: "tool", label: "subagent_wait", since: 700 },
    ], "a live turn's unfinished calls are current work, deferred calls named by their target");
    assert.equal(activity.lastEditAt, 400);
  } finally { db.close(); }
});

test("activity reports the mode last entered and the newest message to the parent, ignoring failed calls", () => {
  const { addTurn, call, db } = fixture();
  try {
    addTurn("turn", 0);
    const activity = () => new WorkbenchThreadTimelineRepository(db).readActivity("thread");
    assert.deepEqual([activity().mode, activity().lastParentMessageAt], [null, null]);
    call(1, "turn", 0, 100, "thread_state", { server: "wb", args: { mode: "Inspect" }, completedAt: 110 });
    call(2, "turn", 1, 200, "message_agent", { server: "wb", args: { parent: true, message: "brief" }, completedAt: 210 });
    call(3, "turn", 2, 300, "mcp_call", { server: "wb", args: { server: "wb", tool: "thread_state", arguments: { mode: "Implement" } }, completedAt: 310 });
    call(4, "turn", 3, 400, "thread_state", { server: "wb", args: { mode: "Review" }, completedAt: 410, state: "failed" });
    call(5, "turn", 4, 500, "message_agent", { server: "wb", args: { name: "sibling", message: "hi" }, completedAt: 510 });
    call(6, "turn", 5, 600, "thread_state", { server: "wb", args: { proofs: { "plan.result": "x" } }, completedAt: 610 });

    assert.deepEqual(activity().mode, { name: "Implement", since: 310 }, "a refused switch and a proof-only call leave the mode");
    assert.equal(activity().lastParentMessageAt, 210, "messages to siblings are not reports to the parent");
  } finally { db.close(); }
});

test("a newest edit is found even behind many more recent reads", () => {
  const { addTurn, call, db } = fixture();
  try {
    addTurn("turn", 0);
    call(1, "turn", 0, 100, "Edit", { args: { file_path: "a.ts" }, completedAt: 150, namespace: "claude" });
    for (let index = 0; index < 80; index += 1) {
      call(100 + index, "turn", index + 1, 200 + index, "Read", { args: { file_path: "b.ts" }, namespace: "claude" });
    }
    const activity = new WorkbenchThreadTimelineRepository(db).readActivity("thread");
    assert.equal(activity.lastEditAt, 150, "a page of reads can never hide the newest edit");
  } finally { db.close(); }
});

test("activity reports a live turn waiting on its newest model response's first output", () => {
  const { addTurn, db } = fixture();
  try {
    const response = (turn: string, id: string, requestedAt: number, firstOutputAt: number | null, completedAt: number | null) => {
      db.prepare(`INSERT INTO thread_turn_model_responses(turn_id, model_response, requested_at, first_output_at, completed_at)
        VALUES (?, ?, ?, ?, ?)`).run(turn, id, requestedAt, firstOutputAt, completedAt);
    };
    const modelWait = () => new WorkbenchThreadTimelineRepository(db).readActivity("thread").modelWait;
    addTurn("settled", 0, "interrupted");
    response("settled", "s1", 50, null, null);
    assert.equal(modelWait(), null, "a settled turn's unanswered response is history, not current waiting");
    addTurn("live", 1, "inProgress", null);
    response("live", "r1", 100, 120, 200);
    response("live", "r2", 300, null, null);
    assert.deepEqual(modelWait(), { since: 300 });
    const repository = new WorkbenchThreadTimelineRepository(db);
    assert.equal(repository.read("thread", { since: null, until: null, window: null })?.modelWait?.since, 300,
      "the timeline of current work reports the same wait");
    assert.equal(repository.read("thread", { since: null, until: 250, window: null })?.modelWait, null,
      "a read bounded in the past is history, never a current wait");
    db.prepare("UPDATE thread_turn_model_responses SET first_output_at = 340 WHERE model_response = 'r2'").run();
    assert.equal(modelWait(), null, "first output ends the wait");
    response("live", "r0", 10, null, null);
    assert.equal(modelWait(), null, "an older unanswered response never outranks the newest one");
  } finally { db.close(); }
});

test("activity never reports a command a settled turn left in progress", () => {
  const { addTurn, db, shell } = fixture();
  try {
    addTurn("settled", 0, "completed");
    shell(1, "settled", 0, 100, { state: "inProgress", durationMs: 0 });
    assert.deepEqual(new WorkbenchThreadTimelineRepository(db).readActivity("thread").runningCalls, []);
  } finally { db.close(); }
});

test("activity for an unknown thread is empty rather than a failure", () => {
  const { db } = fixture();
  try {
    assert.deepEqual(new WorkbenchThreadTimelineRepository(db).readActivity("missing"), {
      lastEditAt: null, lastParentMessageAt: null, mode: null, modelWait: null, runningCalls: [],
    });
    assert.equal(new WorkbenchThreadTimelineRepository(db).read("missing", { since: null, until: null, window: null }), null);
  } finally { db.close(); }
});

test("header facts come from the thread, its first turn and its latest context measurement", () => {
  const { addTurn, call, context, db, usage } = fixture();
  try {
    addTurn("turn", 0, "completed", 900);
    call(1, "turn", 0, 100, "Read", { args: { file_path: "a.ts" }, modelResponse: "msg-1", namespace: "claude" });
    context(141_000, 200_000);
    usage("turn", "claude-sonnet-4-5", 1_000);
    db.prepare("UPDATE thread_turn_usage SET model_is_mixed = 1 WHERE turn_id = 'turn'").run();
    const profile = { kind: "profile" as const, profileId: "deliberate", settings: {
      harness: "claude", model: "selected", reasoningEffort: "high",
      serviceTier: null, agentPath: null, contextWindowTokens: 1_000_000,
    } };
    new WorkbenchTurnProfileRepository(db).record("thread", "turn", profile);
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.equal(facts.title, "Lovage");
    assert.equal(facts.harness, "claude");
    assert.deepEqual(facts.context, { used: 141_000, window: 200_000 });
    assert.equal(facts.turns[0]?.usage?.totalTokens, 1_000);
    assert.equal(facts.turns[0]?.endedAt, 900);
    assert.deepEqual(facts.turns[0]?.profile, profile);
    assert.equal(facts.turns[0]?.profileSource, "captured");
    assert.equal(facts.turns[0]?.model, "claude-sonnet-4-5", "usage keeps its own observed billing model");
    assert.equal(facts.turns[0]?.modelIsMixed, true, "a rerouted turn is not a clean run of its last model");
  } finally { db.close(); }
});

test("the window reports expired turns and only reads usage for turns it shows", () => {
  const { addTurn, call, db, expired, usage } = fixture();
  try {
    addTurn("older", 0, "completed", 200);
    usage("older", "claude-sonnet-4-5", 500);
    expired("older");
    addTurn("visible", 1, "completed", 900);
    call(1, "visible", 0, 800, "Read", { args: { file_path: "a.ts" }, namespace: "claude" });
    usage("visible", "claude-sonnet-4-5", 1_000);
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: 700, until: null, window: null });
    assert.ok(facts);
    assert.equal(facts.expiredTurns, 1);
    assert.deepEqual(facts.turns.map(turn => turn.turnId), ["visible"], "a bounded window never prices turns it does not show");
    assert.equal(facts.baselineUsage?.totalTokens, 500, "the last turn before the window is the pricing baseline");
  } finally { db.close(); }
});

test("usage preserves an expired turn between visible turns instead of pricing its tokens as the next model", () => {
  const { addTurn, call, db, expired, usage } = fixture();
  try {
    addTurn("first", 0, "completed", 1_000);
    addTurn("missing", 1, "completed", 2_000);
    addTurn("last", 2, "completed", 3_000);
    call(1, "first", 0, 100, "Read", { namespace: "claude" });
    call(2, "last", 0, 2_100, "Read", { namespace: "claude" });
    usage("first", "first-model", 100);
    usage("missing", "other-model", 200);
    usage("last", "last-model", 300);
    expired("missing");
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.deepEqual(facts.turns.map(turn => turn.turnId), ["first", "missing", "last"]);
  } finally { db.close(); }
});

test("native non-callable tools remain visible as calls", () => {
  const { addItem, addTurn, db } = fixture();
  try {
    addTurn("turn", 0);
    addItem(1, "turn", "operation", 0, 100);
    db.prepare("INSERT INTO thread_item_operations(item_id, source_kind, source_revision) VALUES (1, 'tool', 0)").run();
    db.prepare(`INSERT INTO thread_operation_tool_sources(item_id, source_revision, tool_kind, state, tool_name, duration_ms)
      VALUES (1, 0, 'collaboration', 'completed', 'spawn_agent', 50)`).run();
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.equal(facts.events.filter(event => event.call).length, 1);
  } finally { db.close(); }
});

test("the bounded window retains the newest work and reports omitted older items", () => {
  const { addTurn, assistant, db } = fixture();
  try {
    addTurn("turn", 0);
    const count = 5_000;
    db.transaction(() => {
      for (let id = 1; id <= count; id += 1) assistant(id, "turn", id - 1, id);
    })();
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.equal(facts.truncated, true);
    assert.ok(facts.events.length > 0 && facts.events.length < count);
    assert.ok(facts.events[0]!.position > 1);
    assert.equal(facts.events.at(-1)!.position, count);
  } finally { db.close(); }
});

test("policy stops are read from the recorded execution error, not guessed", () => {
  const { addTurn, db, shell } = fixture();
  try {
    addTurn("turn", 0);
    shell(1, "turn", 0, 100, { errorText: `${SUBAGENT_SHELL_POLICY_STOP_MARKER} after 30s (rule: default).`, state: "timedOut" });
    const facts = new WorkbenchThreadTimelineRepository(db).read("thread", { since: null, until: null, window: null });
    assert.ok(facts);
    assert.equal(facts.events[0]?.call?.stoppedByPolicy, true);
  } finally { db.close(); }
});
