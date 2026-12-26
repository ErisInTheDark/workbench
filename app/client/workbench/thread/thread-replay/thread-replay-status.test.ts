/*
 * No exports. Protect the replayed status row's best guesses: Workbench calls fold into claims, proposals, todos and
 * questionnaire waits as they happen, timed facts appear at their own times, and the real facts stand at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyTranscriptSnapshotRows,
  type WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { ThreadRuntimeSchema, WorkbenchThreadSidebarEntrySchema } from "workbench-shared/workbench/thread/thread-state";
import { readReplayCalls, ReplayStatusFold, type ReplayStatusTurn, type ReplayThreadFacts } from "./thread-replay-status";

const THREAD = "00000000-0000-4000-8001-000000000001";

type StoredCall = readonly [tool: string, args: object, text: string, start: number, end: number];

/** Workbench calls in turns of 900ms from 100 on, one list per turn; the first turn ends at 1000. */
function storedThread(...turnCalls: (readonly StoredCall[])[]): WorkbenchTranscriptSnapshot {
  const rows = emptyTranscriptSnapshotRows();
  turnCalls.flat().forEach(([tool, args, text, start, end], index) => {
    const id = index + 1;
    const publicId = `00000000-0000-4000-8000-${id.toString(16).padStart(12, "0")}`;
    const turn = `turn${Math.floor((start - 100) / 900)}`;
    rows.threadItems.push({ created_at: start, id, item_position: index, public_id: publicId, thread_id: THREAD, turn_id: turn, type: "operation", updated_at: end });
    rows.itemIdentities.push({ id: publicId, thread_id: THREAD });
    rows.threadItemOperations.push({ item_id: id, item_type: "operation", source_kind: "tool", source_revision: 1 });
    rows.threadOperationToolSources.push({
      duration_ms: end - start, item_id: id, item_type: "operation", source_kind: "tool", source_revision: 1,
      state: "completed", tool_kind: "callable", tool_name: tool,
    });
    rows.threadOperationCallableToolSources.push({
      app_action_name: null, app_connector_id: null, app_link_id: null, app_name: null, app_resource_uri: null,
      arguments_json: JSON.stringify(args), callable_kind: "mcp", error_text: null, item_id: id,
      legacy_resource_uri: null, namespace: null, plugin_id: null, provider_metadata_json: null, read_only_hint: null,
      server_name: "wb", source_revision: 1, state: "completed", success: null, tool_call_group_id: null, tool_kind: "callable", tool_name: tool,
    });
    rows.threadCallableMcpResults.push({ callable_kind: "mcp", item_id: id, meta_json: null, source_revision: 1, structured_content_json: null });
    rows.threadCallableMcpResultContent.push({ content_index: 0, content_kind: "text", item_id: id, opaque_json: null, source_revision: 1, text });
  });
  const turns = Math.max(1, turnCalls.length);
  return {
    hasPreviousTurns: false,
    loadedTurnIds: Array.from({ length: turns }, (_, index) => `turn${index}`),
    rows,
    thread: {
      activity_at: 1, archived: 0, created_at: 1, id: THREAD, identity_origin: "workbench", next_turn_index: turns, pinned: 0,
      project_id: "project", project_root: "C:/project", snoozed: 0, title: "Thread", transcript_content_version: 1, updated_at: 1,
    },
    turns: Array.from({ length: turns }, (_, index) => ({
      created_at: 100 + index * 900, duration_ms: 900, ended_at: 1000 + index * 900, harness_id: "claude", id: `turn${index}`,
      identity_origin: "workbench", native_location: "C:/project", native_thread_id: THREAD, native_turn_id: `turn${index}`,
      started_at: 100 + index * 900, state: "completed", thread_id: THREAD, turn_index: index,
    })),
  };
}

function finalFacts(runtime: object = {}): ReplayThreadFacts {
  const entry = WorkbenchThreadSidebarEntrySchema.parse({
    entryKind: "thread", provider: "claude", title: "Thread", activityAt: 1, threadId: THREAD,
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "completed", reason: "agentCompleted", settled: false, agent: { agentStatus: "completed" } },
  });
  if (entry.entryKind === "draft") throw new Error("The fixture entry is a thread.");
  return { entry, runtime: ThreadRuntimeSchema.parse({ tokenUsage: null, ...runtime }) };
}

/** The started turns of `stored` at `at`, as the replay hands them to its fold. */
function turnsAt(stored: WorkbenchTranscriptSnapshot, at: number): ReplayStatusTurn[] {
  const calls = readReplayCalls(stored);
  return stored.turns.filter(turn => (turn.started_at ?? 0) <= at).map(turn => ({
    calls: calls.filter(call => call.turnId === turn.id), ended: turn.ended_at !== null && turn.ended_at <= at,
  }));
}

const lastEnd = (stored: WorkbenchTranscriptSnapshot) => stored.turns.at(-1)?.ended_at ?? 0;

function statusAt(stored: WorkbenchTranscriptSnapshot, at: number, final = finalFacts(), fold = new ReplayStatusFold()) {
  const turns = turnsAt(stored, at);
  return fold.facts({ at, ended: at >= lastEnd(stored), final, turns, working: turns.some(turn => !turn.ended) });
}

const ARC_START = "arc start active\nref abc\nintent work\nclaimed-count 2\nadded 2\na.ts\nb.ts\nend arc";
const ARC_RELEASE = "arc claims active\nref def\nclaimed-count 1\nremoved 1\na.ts\nend arc";

test("claims follow the arc results replayed so far", () => {
  const stored = storedThread([
    ["git_arc_start", {}, ARC_START, 200, 210],
    ["git_arc_claims", { removePaths: ["a.ts"] }, ARC_RELEASE, 400, 410],
  ]);
  assert.equal(statusAt(stored, 150).entry.gitArc ?? null, null);
  assert.deepEqual(statusAt(stored, 300).entry.gitArc?.claimedPaths, ["a.ts", "b.ts"]);
  assert.deepEqual(statusAt(stored, 500).entry.gitArc?.claimedPaths, ["b.ts"]);
});

test("a proposal appears once its call answered and leaves when rescinded", () => {
  const stored = storedThread([
    ["git_arc_propose", { title: "fix x" }, "Proposal ready 6311f4e0-4d96-41ed-a8e7-0419d662e1e1", 200, 210],
    ["git_arc_rescind", { proposalId: "6311f4e0-4d96-41ed-a8e7-0419d662e1e1" }, "rescinded", 400, 410],
  ]);
  assert.equal(statusAt(stored, 205).entry.gitArc ?? null, null);
  const proposed = statusAt(stored, 300).entry.gitArc?.proposals;
  assert.deepEqual(proposed?.map(proposal => [proposal.proposalId, proposal.status, proposal.summary?.title]),
    [["6311f4e0-4d96-41ed-a8e7-0419d662e1e1", "proposed", "fix x"]]);
  assert.deepEqual(statusAt(stored, 500).entry.gitArc?.proposals, []);
});

test("todos are rebuilt from the todo calls, including ones removed later", () => {
  const stored = storedThread([
    ["todo", { text: "Fix it", required: true }, "#1 required\nFix it", 200, 210],
    ["todo_remove", { ids: [1] }, "Removed todo 1:\n\n#1 required\nFix it", 400, 410],
  ]);
  const final = finalFacts({ todos: [] });
  assert.deepEqual(statusAt(stored, 300, final).runtime?.todos?.map(todo => todo.text), ["Fix it"]);
  assert.deepEqual(statusAt(stored, 500, final).runtime?.todos, []);
});

test("a questionnaire the agent waits on makes the thread wait on the user with that questionnaire", () => {
  const stored = storedThread([["request_user_input", {
    questions: [{ id: "plan", question: "approve?", options: [{ label: "yes", description: "go" }] }],
  }, "answered", 200, 600]]);
  const waiting = statusAt(stored, 300).entry;
  assert.equal(waiting.lifecycle.kind, "needsAttention");
  assert.equal(waiting.pendingQuestionnaire?.request.questions[0]?.question, "approve?");
  assert.equal(statusAt(stored, 700).entry.lifecycle.kind, "working");
});

test("a fold carried forward through ended turns answers as a fresh one", () => {
  const stored = storedThread(
    [["git_arc_start", {}, ARC_START, 200, 210], ["todo", { text: "Fix it" }, "#1 optional\nFix it", 300, 310]],
    [["git_arc_claims", { removePaths: ["a.ts"] }, ARC_RELEASE, 1200, 1210]],
  );
  const final = finalFacts({ todos: [] });
  const carried = new ReplayStatusFold();
  for (const at of [250, 1100, 1250, 1500]) {
    const facts = statusAt(stored, at, final, carried);
    assert.deepEqual(facts, statusAt(stored, at, final), `at ${at}`);
  }
  assert.deepEqual(statusAt(stored, 1500, final, carried).entry.gitArc?.claimedPaths, ["b.ts"]);
});

test("timed facts appear at their own times and the real facts stand at the end", () => {
  const stored = storedThread([]);
  const final = finalFacts({ skills: [{ name: "vis", path: "skills/vis", source: "user", activatedAt: 500 }] });
  assert.deepEqual(statusAt(stored, 300, final).runtime?.skills, []);
  assert.equal(statusAt(stored, 600, final).runtime?.skills?.length, 1);
  assert.equal(statusAt(stored, 1000, final), final);
});
