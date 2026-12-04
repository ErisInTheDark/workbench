// @vitest-environment node

import assert from "node:assert/strict";
import { test } from "node:test";

import Database from "better-sqlite3";

import { NativeThreadIdSchema, NativeTurnIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchTranscriptRepository from "../transcript/WorkbenchTranscriptRepository.ts";
import type { WorkbenchTranscriptAtomicObservation } from "../transcript/workbench-transcript-types.ts";

type TurnState = Extract<WorkbenchTranscriptAtomicObservation, { kind: "turn" }>["state"];

const threadId = WorkbenchThreadIdSchema.parse("thread");

function createRepository() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  return { database, repository: new WorkbenchTranscriptRepository(database) };
}

const thread: WorkbenchTranscriptAtomicObservation = {
  kind: "thread", threadId, projectId: testProjectIds.project, projectRoot: "C:/project", title: "Thread",
  createdAt: 1, updatedAt: 1, activityAt: 1,
};

function turn(turnId: string, turnIndex: number, state: TurnState): WorkbenchTranscriptAtomicObservation {
  return {
    kind: "turn", threadId, turnId: WorkbenchTurnIdSchema.parse(turnId), turnIndex, harnessId: "codex", nativeLocation: "C:/project",
    nativeThreadId: NativeThreadIdSchema.parse("native-thread"), nativeTurnId: NativeTurnIdSchema.parse(turnId), state,
    createdAt: turnIndex + 2, startedAt: turnIndex + 2,
    ...(state === "inProgress" ? { endedAt: null, durationMs: null } : { endedAt: turnIndex + 3, durationMs: 1_000 }),
  };
}

function userMessage(turnId: string, id: string, text: string): WorkbenchTranscriptAtomicObservation {
  return {
    kind: "item", threadId, turnId: WorkbenchTurnIdSchema.parse(turnId), lifecycle: "completed", observedAt: 3,
    item: { clientId: `${id}-client`, content: [{ text, text_elements: [], type: "text" }], id, type: "userMessage" },
  };
}

function agentMessage(turnId: string, id: string, text: string): WorkbenchTranscriptAtomicObservation {
  return {
    kind: "item", threadId, turnId: WorkbenchTurnIdSchema.parse(turnId), lifecycle: "completed", observedAt: 4,
    item: { id, memoryCitation: null, phase: "commentary", text, delivery: null, questions: null, type: "agentMessage" },
  };
}

function questionnaire(turnId: string, itemId: string, ...answers: string[]): WorkbenchTranscriptAtomicObservation {
  return {
    kind: "questionnaire", observedAt: 5,
    entry: {
      insertAfterItemId: null, insertAfterItemIndex: null, itemId, requestKey: itemId, resolvedAt: 5,
      request: {
        id: itemId, submitLabel: "Submit", summary: "Choose", title: "Questionnaire",
        questions: [{
          allowOther: true, header: "Choice", id: "choice", isSecret: false, question: "Pick one",
          options: [{ label: "Approve", description: "Go ahead" }],
        }],
      },
      response: { answers: { choice: { answers } } },
      threadId, turnId: WorkbenchTurnIdSchema.parse(turnId),
    },
  };
}

function shown(moments: readonly ThreadMoment[]) {
  return moments.map(({ kind, summary }) => `${kind}: ${summary}`);
}

test("a settlement records the thread's key places once, however often their items settle again", () => {
  const { database, repository } = createRepository();
  try {
    const observations = [
      thread, turn("first", 0, "inProgress"),
      userMessage("first", "ask", "build the thing\nwith care"),
      agentMessage("first", "reply", "sure\n\n```md\n<plan>\nfenced\n</plan>\n```\n\n<plan>\n## real plan\n</plan>\n\n<plan>\nsecond plan\n</plan>"),
      userMessage("first", "steer", "actually, smaller"),
      questionnaire("first", "typed", "do it differently"),
      questionnaire("first", "picked", "Approve"),
      questionnaire("first", "picked-and-typed", "Approve", "but keep it small"),
    ];
    const settled = repository.settle(observations);
    const expected = [
      "userMessage: build the thing", "plan: real plan", "plan: second plan", "userSteer: actually, smaller",
      "questionnaireAnswer: do it differently", "questionnaireAnswer: but keep it small",
    ];
    assert.deepEqual(shown(repository.readMoments("thread")), expected);
    assert.deepEqual(shown(settled.changes?.[0]?.moments?.moments ?? []).sort(), [...expected].sort());

    const again = repository.settle(observations);
    assert.equal(again.changes?.[0]?.moments, undefined);
    assert.deepEqual(shown(repository.readMoments("thread")), expected);
  } finally {
    database.close();
  }
});

test("a rewritten message replaces its moments and reports the ones that went", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([thread, turn("first", 0, "inProgress"), agentMessage("first", "reply", "<plan>\nold plan\n</plan>")]);
    const [before] = repository.readMoments("thread");
    const settled = repository.settle([agentMessage("first", "reply", "no plan after all")]);
    assert.deepEqual(settled.changes?.[0]?.moments, { moments: [], removedIds: [before!.id] });
    assert.deepEqual(repository.readMoments("thread"), []);
  } finally {
    database.close();
  }
});

function endTurn(lifecycle: string | null, state: TurnState) {
  const { database, repository } = createRepository();
  try {
    repository.settle([thread, turn("first", 0, "inProgress"), userMessage("first", "ask", "go")]);
    if (lifecycle) {
      database.prepare(`
        INSERT INTO workbench_thread_lifecycle (thread_id, lifecycle_kind, reason, settled, agent_status, updated_at) VALUES ('thread', ${lifecycle}, 1)
      `).run();
    }
    repository.settle([turn("first", 0, state)]);
    return shown(repository.readMoments("thread")).slice(1);
  } finally {
    database.close();
  }
}

test("a turn's ending is a moment only when the thread completed, was stopped, or the turn failed", () => {
  const working = "'working', 'acceptedIntent', 0, 'working'";
  assert.deepEqual(endTurn("'completed', 'agentCompleted', 1, 'completed'", "completed"), ["completed: "]);
  assert.deepEqual(endTurn(working, "completed"), []);
  assert.deepEqual(endTurn("'stopped', 'userMarkedStopped', 1, NULL", "interrupted"), ["stopped: "]);
  // A steer or a compaction interrupts a turn of a thread that keeps working.
  assert.deepEqual(endTurn(working, "interrupted"), []);
  assert.deepEqual(endTurn(working, "failed"), ["stopped: "]);
});

test("a stop marks the turn it cut short, whichever of the two settles first", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([thread, turn("done", 0, "completed"), userMessage("done", "ask", "go"), turn("cut", 1, "inProgress"), userMessage("cut", "more", "again")]);
    assert.deepEqual(repository.recordStop("thread", "cut"), { moments: [], removedIds: [] });
    repository.settle([turn("cut", 1, "interrupted")]);
    assert.deepEqual(shown(repository.recordStop("thread", "cut").moments), ["stopped: "]);
    assert.deepEqual(repository.recordStop("thread", "done"), { moments: [], removedIds: [] });
    assert.deepEqual(shown(repository.readMoments("thread")), ["userMessage: go", "userMessage: again", "stopped: "]);
  } finally {
    database.close();
  }
});

test("backfill reads history from before moments existed in bounded steps, leaving compaction interruptions out", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([
      thread,
      turn("done", 0, "completed"), userMessage("done", "ask", "first ask"),
      turn("compacted", 1, "interrupted"), userMessage("compacted", "more", "second ask"),
      { kind: "item", threadId, turnId: WorkbenchTurnIdSchema.parse("compacted"), lifecycle: "completed", observedAt: 6, item: { type: "contextCompaction", id: "compaction" } },
      turn("halted", 2, "interrupted"), userMessage("halted", "last", "third ask"),
      turn("resumed", 3, "inProgress"), userMessage("resumed", "now", "fourth ask"),
    ]);
    database.exec(`
      DELETE FROM thread_moments;
      INSERT INTO thread_moment_backfills (thread_id, after_item_id, until_item_id, turn_limit)
      VALUES ('thread', 0, (SELECT MAX(id) FROM thread_items), 3);
    `);
    const published: ThreadMoment[] = [];
    for (let step = repository.backfillMoments([]); step; step = repository.backfillMoments([])) {
      assert.equal(step.threadId, "thread");
      published.push(...step.changes.moments);
    }
    const expected = [
      "userMessage: first ask", "completed: ", "userMessage: second ask", "userMessage: third ask", "stopped: ", "userMessage: fourth ask",
    ];
    assert.deepEqual(shown(repository.readMoments("thread")), expected);
    assert.deepEqual(published.map(({ id }) => id).sort(), repository.readMoments("thread").map(({ id }) => id).sort());
  } finally {
    database.close();
  }
});

test("a moment row must be one whole variant", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([thread, turn("first", 0, "inProgress"), userMessage("first", "ask", "go")]);
    const insert = database.prepare(`
      INSERT INTO thread_moments (thread_id, turn_id, kind, item_id, plan_index, summary)
      VALUES ('thread', 'first', ?, (SELECT id FROM thread_items WHERE ? LIMIT 1), ?, '')
    `);
    assert.throws(() => insert.run("completed", 1, null), /CHECK/u);
    assert.throws(() => insert.run("userSteer", 0, null), /CHECK/u);
    assert.throws(() => insert.run("plan", 1, null), /CHECK/u);
    assert.throws(() => insert.run("userMessage", 1, 0), /CHECK/u);
  } finally {
    database.close();
  }
});
