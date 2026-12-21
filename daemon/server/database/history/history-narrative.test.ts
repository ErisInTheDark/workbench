/* No production exports. Tests protect which stored items read as user-visible narrative and under which kind. */
import assert from "node:assert/strict";
import test from "node:test";

import { WORKBENCH_THREAD_RECALL_KINDS, type WorkbenchThreadRecallKind } from "workbench-shared/types";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import { WorkbenchReactions } from "workbench-shared/workbench/thread/thread-reactions";
import type { JsonValue, ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  WORKBENCH_THREAD_RECOVERY_MESSAGE, createWorkbenchQuestionnaireResponseInput, createWorkbenchUnfinishedTurnInput,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import { isNarrativeUserMessage, narrativeRecords, type HistoryNarrativeItem } from "./history-narrative";
import { readHistoryAnchor } from "./history-query-contract";

const ALL = new Set<WorkbenchThreadRecallKind>(WORKBENCH_THREAD_RECALL_KINDS);

function source(item: HistoryNarrativeItem["item"], overrides: Partial<HistoryNarrativeItem> = {}): HistoryNarrativeItem {
  return { harness: "codex", hiddenChecklists: [], inputKind: null, item, opensTurn: true, publicId: "item", threadId: "thread", turnId: "turn", ...overrides };
}

function filing(args: JsonValue, overrides: Partial<Extract<ThreadItem, { type: "mcpToolCall" }>> = {}): ThreadItem {
  return {
    id: "call", type: "mcpToolCall", server: "wb", tool: "thread_state", status: "completed", arguments: args, appContext: null,
    pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null, ...overrides,
  };
}

const HIDDEN = [{ id: "recovery", hidden: true, items: [{ id: "recovery.user_said", label: "What has the user said" }] }];

function agent(text: string, phase: "commentary" | "final_answer" | null): ThreadItem {
  return { id: "agent", type: "agentMessage", phase, text, memoryCitation: null, delivery: null, questions: null };
}

function user(text: string): ThreadItem {
  return { id: "user", type: "userMessage", clientId: null, content: [{ type: "text", text, text_elements: [] }] };
}

test("unlabelled assistant prose is hidden for claude and opencode, and reads as commentary for codex", () => {
  for (const harness of ["claude", "opencode"]) {
    assert.deepEqual(narrativeRecords(source(agent("stray prose", null), { harness }), ALL), []);
    assert.equal(narrativeRecords(source(agent("sent to user", "commentary"), { harness }), ALL)[0]?.kind, "commentary");
  }
  assert.equal(narrativeRecords(source(agent("legacy reply", null)), ALL)[0]?.kind, "commentary");
  assert.equal(narrativeRecords(source(agent("done", "final_answer")), ALL)[0]?.kind, "final-answer");
});

test("plans surface on their own only when their parent message kind is not selected, ignoring fenced examples", () => {
  const item = agent("intro\n\n```md\n<plan>\nfenced, not a plan\n</plan>\n```\n\n<plan>\nreal plan\n</plan>", "commentary");
  assert.deepEqual(narrativeRecords(source(item), ALL).map(record => record.kind), ["commentary"]);
  assert.deepEqual(narrativeRecords(source(item), new Set(["plan"])).map(record => [record.ref, record.text]), [["item:plan0", "real plan"]]);
});

test("a turn's opening user message is a message, later ones and stored steers are steers, agent envelopes are agent messages", () => {
  assert.equal(narrativeRecords(source(user("start")), ALL)[0]?.kind, "user-message");
  assert.equal(narrativeRecords(source(user("later"), { opensTurn: false }), ALL)[0]?.kind, "user-steer");
  assert.equal(narrativeRecords(source(user("routed"), { inputKind: "steer" }), ALL)[0]?.kind, "user-steer");
  const envelope = createWorkbenchAgentMessageText({ message: "child done", senderName: "Fern", senderThreadId: "child" });
  const [record] = narrativeRecords(source(user(envelope)), ALL);
  assert.equal(record?.kind, "agent-message");
  assert.match(record?.text ?? "", /Agent message from Fern \(child\)\n\nchild done/u);
});

test("a message carrying agent messages reads as each agent message, then the user's own words without hidden recovery", () => {
  const envelope = createWorkbenchAgentMessageText({ message: "bug report filed", senderName: "Fern", senderThreadId: "coordinator" });
  const item: ThreadItem = {
    id: "user", type: "userMessage", clientId: null,
    content: [envelope, WORKBENCH_THREAD_RECOVERY_MESSAGE, "that bug is the coordinator's"].map(text => ({ type: "text" as const, text, text_elements: [] })),
  };
  assert.deepEqual(narrativeRecords(source(item), ALL).map(record => [record.kind, record.ref, record.text]), [
    ["agent-message", "item:agent0", "Agent message from Fern (coordinator)\n\nbug report filed"],
    ["user-message", "item", "that bug is the coordinator's"],
  ]);
  assert.equal(isNarrativeUserMessage(item), true);
  const carriedOnly: ThreadItem = { ...item, content: [item.content[0]!, ...createWorkbenchUnfinishedTurnInput()] };
  assert.deepEqual(narrativeRecords(source(carriedOnly), ALL).map(record => record.kind), ["agent-message"]);
  assert.equal(isNarrativeUserMessage(carriedOnly), false, "a turn opened only by agent messages has no user message");
  assert.deepEqual(readHistoryAnchor("item:agent0@3"), { itemId: "item", part: "agent0", offset: 3 });
});

test("background answers and reactions a steer delivers read as the questionnaires they answer; blocking answers stay hidden", () => {
  const background = createWorkbenchQuestionnaireResponseInput({ answers: { db: { answers: ["Postgres"] } } }, {
    questionnaire: 3, questions: [{ id: "db", question: "Which database?" }], context: null, askedAfterItemId: null,
  });
  const steer = (content: UserInput[]): ThreadItem => ({ id: "user", type: "userMessage", clientId: null, content });
  assert.deepEqual(narrativeRecords(source(steer(background)), ALL).map(record => [record.kind, record.ref, record.text]), [
    ["questionnaire", "item", "**Q: Which database?**\n\nA: **Postgres**"],
  ]);
  const reaction = createWorkbenchQuestionnaireResponseInput({ answers: { reaction: { answers: ["perfect", "defer", "yep"] } } }, {
    questionnaire: 1, questions: [{ id: "reaction", question: "Sqlite?", reaction: true }], context: null, askedAfterItemId: null,
  });
  assert.deepEqual(narrativeRecords(source(steer([...reaction, { type: "text", text: "and hi", text_elements: [] }])), ALL)
    .map(record => [record.kind, record.ref, record.text]), [
    ["questionnaire", "item:answer0", "**Q: Sqlite?**\n\nA: **Perfect**, **Defer** — yep"],
    ["user-message", "item", "and hi"],
  ]);
  assert.deepEqual(narrativeRecords(source(steer(createWorkbenchQuestionnaireResponseInput({ answers: { db: { answers: ["x"] } } }))), ALL), []);
});

test("every ref a narrative record carries is a valid history anchor naming its item, so walks can continue from any record", () => {
  const reaction = createWorkbenchQuestionnaireResponseInput({ answers: { reaction: { answers: ["perfect"] } } }, {
    questionnaire: 1, questions: [{ id: "reaction", question: "Ship?", reaction: true }], context: null, askedAfterItemId: null,
  });
  const envelope = createWorkbenchAgentMessageText({ message: "child done", senderName: "Fern", senderThreadId: "child" });
  const steer: ThreadItem = {
    id: "user", type: "userMessage", clientId: null,
    content: [...reaction, ...[envelope, "and hi"].map(text => ({ type: "text" as const, text, text_elements: [] }))],
  };
  const records = [
    ...narrativeRecords(source(steer), ALL),
    ...narrativeRecords(source(agent("<plan>\nship it\n</plan>", "commentary")), new Set(["plan"])),
  ];
  assert.deepEqual(records.map(record => record.ref), ["item:answer0", "item:agent0", "item", "item:plan0"]);
  for (const record of records) assert.equal(readHistoryAnchor(record.ref).itemId, record.itemId, record.ref);
});

test("an answered questionnaire reads its reaction question by labels and note, its ordinary question by option", () => {
  const item = {
    id: "asked", type: "questionnaire" as const, requestKey: "asked", resolvedAt: 1, state: "answered" as const, errorText: null,
    request: { id: "asked", title: "", summary: "", submitLabel: "", questions: [
      { id: "mode", header: "Mode", question: "Keep it?", allowOther: true, isSecret: false, options: WorkbenchReactions.options(), reaction: true as const },
      { id: "pick", header: "Pick", question: "Which?", allowOther: true, isSecret: false, options: [{ label: "a", description: "first" }] },
    ] },
    response: { answers: { mode: { answers: ["up", "swap the args?"] }, pick: { answers: ["a"] } } },
  };
  assert.deepEqual(narrativeRecords(source(item), ALL).map(record => record.text), [
    "**Q: Keep it?**\n\nA: **Looks good** — swap the args?\n\n**Q: Which?**\n\nA: **a** — first",
  ]);
});

test("a filing reads as proof of work with its ids, leaving out hidden checklists", () => {
  const item = filing({
    mode: "Brief",
    proofs: { "plan.verification": "ran it", "recovery.user_said": "terse" },
    notApplicable: ["plan.dead_code"],
  });
  const [record, ...rest] = narrativeRecords(source(item, { hiddenChecklists: HIDDEN }), ALL);
  assert.deepEqual(rest, []);
  assert.equal(record?.kind, "proof-of-work");
  assert.equal(record?.text, "- **plan.verification:** ran it\n\nNot applicable: plan.dead_code");
  assert.deepEqual(narrativeRecords(source(item), new Set(["commentary"])), []);
});

test("only settled Workbench calls that file visible proofs become records", () => {
  const proofs = { proofs: { "plan.verification": "ran it" } };
  const kinds = (item: ThreadItem, overrides: Partial<HistoryNarrativeItem> = {}) => narrativeRecords(source(item, overrides), ALL).map(record => record.kind);
  assert.deepEqual(kinds(filing(proofs, { status: "failed" })), ["proof-of-work"], "a refused call still filed its proofs");
  assert.deepEqual(kinds(filing(proofs, { tool: "proof_of_work" })), ["proof-of-work"], "legacy filings stay readable");
  assert.deepEqual(kinds(filing(proofs, { status: "inProgress" })), []);
  assert.deepEqual(kinds(filing({ mode: "Brief" })), []);
  assert.deepEqual(kinds(filing(proofs, { server: "elsewhere" })), []);
  assert.deepEqual(kinds(filing(proofs, { tool: "git_arc_status" })), []);
  assert.deepEqual(kinds(filing({ proofs: { "recovery.user_said": "terse" } }), { hiddenChecklists: HIDDEN }), []);
});

test("kind selection drops records instead of relabelling them, and non-narrative items never appear", () => {
  assert.deepEqual(narrativeRecords(source(user("start")), new Set(["commentary"])), []);
  assert.deepEqual(narrativeRecords(source({ id: "r", type: "reasoning", summary: ["thinking"], content: [] }), ALL), []);
});
