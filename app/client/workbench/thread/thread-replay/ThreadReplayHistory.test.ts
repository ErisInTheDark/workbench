/*
 * No exports. Protect how a replay loads a long thread: by turn id rather than page boundaries (every read lists the
 * whole turn list), only as far back as row credit needs, and each turn once even when asked for twice at the same time.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyTranscriptSnapshotRows,
  type WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import ThreadReplayHistory from "./ThreadReplayHistory";

const THREAD = "00000000-0000-4000-8001-000000000001";
const TURNS = 30;

/** The daemon's read: every turn listed, the requested ones (or the newest) loaded with one user message each. */
function read(turnIds: readonly string[] | null): WorkbenchTranscriptSnapshot {
  const turns = Array.from({ length: TURNS }, (_, index) => ({
    created_at: index * 10, duration_ms: 5, ended_at: index * 10 + 5, harness_id: "claude", id: `turn${index}`,
    identity_origin: "workbench" as const, native_location: "C:/project", native_thread_id: THREAD, native_turn_id: `turn${index}`,
    started_at: index * 10, state: "completed" as const, thread_id: THREAD, turn_index: index,
  }));
  const loaded = turnIds ?? [`turn${TURNS - 1}`];
  const rows = emptyTranscriptSnapshotRows();
  for (const turnId of loaded) {
    const index = Number(turnId.slice(4));
    const publicId = `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`;
    rows.threadItems.push({ created_at: index * 10 + 1, id: index + 1, item_position: 0, public_id: publicId, thread_id: THREAD, turn_id: turnId, type: "userMessage", updated_at: index * 10 + 1 });
    rows.itemIdentities.push({ id: publicId, thread_id: THREAD });
  }
  return {
    hasPreviousTurns: true, loadedTurnIds: [...loaded], rows, turns,
    thread: {
      activity_at: 1, archived: 0, created_at: 1, id: THREAD, identity_origin: "workbench", next_turn_index: TURNS, pinned: 0,
      project_id: "project", project_root: "C:/project", snoozed: 0, title: "Thread", transcript_content_version: 1, updated_at: 1,
    },
  };
}

function history() {
  const requests: string[][] = [];
  const loaded = new ThreadReplayHistory(read(null), turnIds => {
    requests.push(turnIds);
    return Promise.resolve(read(turnIds));
  });
  return { loaded, requests };
}

const loadedIndexes = (loaded: ThreadReplayHistory) =>
  loaded.turns.flatMap((_, index) => loaded.at(index) ? [index] : []);

test("the first read keeps the newest turn and lists every turn", () => {
  const { loaded } = history();
  assert.equal(loaded.turns.length, TURNS);
  assert.deepEqual(loadedIndexes(loaded), [TURNS - 1]);
});

test("loading history reaches back by turn until it holds the row credit", async () => {
  const { loaded, requests } = history();
  await loaded.ensureHistory(5, 3);
  assert.deepEqual(loadedIndexes(loaded), [0, 1, 2, 3, 4, 5, TURNS - 1]);
  assert.ok(requests.flat().every(id => id !== `turn${TURNS - 1}`));
  await loaded.ensureHistory(20, 3);
  assert.deepEqual(loadedIndexes(loaded).filter(index => index > 5 && index < TURNS - 1), [12, 13, 14, 15, 16, 17, 18, 19, 20]);
});

test("a turn asked for twice at once is read once", async () => {
  const { loaded, requests } = history();
  await Promise.all([loaded.ensure([10, 11]), loaded.ensure([11])]);
  assert.deepEqual(requests, [["turn10", "turn11"]]);
  assert.ok(loaded.at(11)?.items.length);
});
