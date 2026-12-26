/*
 * No exports. Protect what a replayed transcript holds at a moment: nothing before it started, unfinished items live
 * until they end, and the stored transcript whole once everything has.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyTranscriptSnapshotRows,
  type WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { composeWorkbenchTranscriptWindow } from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import { projectWorkbenchTranscript } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { replayTurnCut, replayTurnsOf, replayTurnTexts, shiftReplayEnvelope, shiftReplayTurn } from "./transcript-replay";

const MESSAGE = "11111111-1111-4111-8111-111111111111";
const COMMAND = "22222222-2222-4222-8222-222222222222";

/** One turn from 100 to 300: a message streaming 120-200, then a command running 150-250 whose row was touched again long after. */
function storedThread(): WorkbenchTranscriptSnapshot {
  const rows = emptyTranscriptSnapshotRows();
  rows.threadItems.push(
    { created_at: 120, id: 1, item_position: 0, public_id: MESSAGE, thread_id: "thread", turn_id: "turn", type: "assistantMessage", updated_at: 200 },
    { created_at: 150, id: 2, item_position: 1, public_id: COMMAND, thread_id: "thread", turn_id: "turn", type: "operation", updated_at: 90_000 },
  );
  rows.itemIdentities.push({ id: MESSAGE, thread_id: "thread" }, { id: COMMAND, thread_id: "thread" });
  rows.threadItemAssistantMessages.push({ item_id: 1, item_type: "assistantMessage", phase: "finalAnswer", state: "completed", text: "hello world" });
  rows.threadItemOperations.push({ item_id: 2, item_type: "operation", source_kind: "process", source_revision: 1 });
  rows.threadOperationProcessSources.push({
    command: "pnpm test", cwd: "C:/project", duration_ms: 100, error_text: null, exit_code: 0, item_id: 2, item_type: "operation",
    output_text: "all green", plugin_id: null, process_id: null, script_path: null, source_kind: "process", source_revision: 1, state: "completed",
  });
  return {
    hasPreviousTurns: false,
    loadedTurnIds: ["turn"],
    rows,
    thread: {
      activity_at: 1, archived: 0, created_at: 1, id: "thread", identity_origin: "workbench", next_turn_index: 1, pinned: 0,
      project_id: "project", project_root: "C:/project", snoozed: 0, title: "Thread", transcript_content_version: 1, updated_at: 1,
    },
    turns: [{
      created_at: 100, duration_ms: 200, ended_at: 300, harness_id: "claude", id: "turn", identity_origin: "workbench",
      native_location: "C:/project", native_thread_id: "thread", native_turn_id: "turn", started_at: 100, state: "completed",
      thread_id: "thread", turn_index: 0,
    }],
  };
}

const storedTurn = () => replayTurnsOf(storedThread())[0];

/** The stored turn at `at`, composed as one snapshot, its times moved by `shift`. */
function cutAt(at: number, shift = 0): WorkbenchTranscriptSnapshot {
  const stored = storedThread();
  const cut = replayTurnCut(storedTurn(), at);
  const turns = cut ? [shiftReplayTurn(cut.turn, shift)] : [];
  const envelopes = (cut?.envelopes ?? []).map(envelope => shiftReplayEnvelope(envelope, shift));
  return { ...composeWorkbenchTranscriptWindow({ ...stored, turns }, envelopes, { hasPreviousItems: false }), loadedTurnIds: turns.map(turn => turn.id) };
}

test("a replay holds nothing that had not started, and its open turn stays open", () => {
  assert.equal(replayTurnCut(storedTurn(), 50), null);
  const started = cutAt(110);
  assert.equal(started.turns[0]?.state, "inProgress");
  assert.equal(started.turns[0]?.ended_at, null);
  assert.deepEqual(started.rows.threadItems, []);
});

test("unfinished items replay live, with their text and results held back, and still project", () => {
  const cut = cutAt(160);
  assert.equal(cut.rows.threadItemAssistantMessages[0]?.state, "streaming");
  assert.equal(cut.rows.threadItemAssistantMessages[0]?.text, "");
  const command = cut.rows.threadOperationProcessSources[0];
  assert.equal(command?.state, "inProgress");
  assert.equal(command?.output_text, "");
  assert.equal(command?.exit_code, null);
  assert.ok(projectWorkbenchTranscript(cut).success);
});

test("live text streams in proportion to how far through its item the moment is", () => {
  const texts = replayTurnTexts(storedTurn(), 160);
  const message = texts.find(text => text.itemId === MESSAGE);
  assert.equal(message?.text, "hello world");
  assert.equal(message?.progress, 0.5);
  assert.ok(texts.some(text => text.itemId === COMMAND && text.field === "commandExecutionOutput"));
});

test("an item touched after its turn ended finishes with the turn", () => {
  assert.equal(cutAt(300).rows.threadOperationProcessSources[0]?.state, "completed");
  assert.ok(storedTurn().moments.every(moment => moment <= 300));
});

test("once the turn has ended the replay is the stored transcript", () => {
  const stored = storedThread();
  const cut = cutAt(300);
  assert.deepEqual(cut.rows.threadItems, stored.rows.threadItems);
  assert.deepEqual(cut.rows.threadItemAssistantMessages, stored.rows.threadItemAssistantMessages);
  assert.deepEqual(cut.rows.threadOperationProcessSources, stored.rows.threadOperationProcessSources);
  assert.deepEqual(cut.turns, stored.turns);
});

test("moving times keeps which items a moment holds", () => {
  const cut = cutAt(160, 1_000);
  assert.deepEqual(cut.rows.threadItems.map(item => item.created_at), [1_120, 1_150]);
  assert.equal(cut.turns[0]?.started_at, 1_100);
});
