/*
 * No production exports. Tests protect event-time selection in the turn renderer, and copy joining the stamp row beneath it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { WorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import type { WorkbenchProjectedInteractionItem } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { withWorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import ThreadTestTurn from "../thread-view-test-render";

const user = (id: string): Extract<ThreadItem, { type: "userMessage" }> => ({
  clientId: null, content: [{ text: id, text_elements: [], type: "text" }], id, type: "userMessage",
});
const timing = (itemId: string, firstSeenAt: number, completedAt: number | null = null): WorkbenchThreadItemTimelineEntry => ({
  completedAt, firstSeenAt, itemId, lastSeenAt: completedAt, startedAt: null,
});
const timestamps = (html: string) => [...html.matchAll(/<time\b[^>]*dateTime="([^"]+)"/gu)].map((match) => match[1]);
const iso = (ms: number) => new Date(ms).toISOString();
const renderedText = (html: string) => html.replace(/<[^>]+>/gu, "");
const settledTurn = (items: ThreadItem[]): Turn => ({
  completedAt: 10, durationMs: null, error: null, id: "turn", items, itemsView: "full", startedAt: 1, status: "completed",
});
const turnEnd = iso(10_000);

for (const status of ["inProgress", "completed"] as const) {
  test(`merged steers use only the final event time in ${status} turns`, () => {
    const steerA = withWorkbenchInputState(user("steer-a"), { kind: "steer", status: "sent" });
    const steerB = withWorkbenchInputState(user("steer-b"), { kind: "steer", status: "sent" });
    const turn: Turn = {
      completedAt: status === "completed" ? 90 : null, durationMs: null, error: null,
      id: "turn", items: [user("initial"), steerA, steerB], itemsView: "full", startedAt: 1, status,
    };
    const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
      threadId: "thread", turn,
      itemTimeline: [timing("initial", 2_000), timing("steer-a", 8_000, 9_000), timing("steer-b", 12_000, 13_000)],
    }));
    assert.deepEqual(timestamps(html), [iso(2_000), iso(12_000), ...status === "completed" ? [iso(90_000)] : []]);
  });
}

test("every settled turn is stamped at its end, whatever its last message's phase", () => {
  const ending = (phase: "final_answer" | null, text: string): ThreadItem => ({
    delivery: null, id: `end-${phase}`, memoryCitation: null, phase, questions: null, text, type: "agentMessage",
  });
  for (const last of [ending(null, "<wb:end />"), ending(null, "all done"), ending("final_answer", "all done")]) {
    const html = renderToStaticMarkup(createElement(ThreadTestTurn, { threadId: "thread", turn: settledTurn([user("initial"), last]) }));
    assert.deepEqual(timestamps(html), [iso(1_000), turnEnd], JSON.stringify(last));
  }
  const interrupted = { ...settledTurn([user("initial")]), status: "interrupted" as const };
  assert.deepEqual(timestamps(renderToStaticMarkup(createElement(ThreadTestTurn, { threadId: "thread", turn: interrupted }))), [iso(1_000), turnEnd]);
});

const stampRows = (html: string) => [...html.matchAll(/<div[^>]*data-thread-stamp-actions=""[^>]*>(.*?)<\/div>/gsu)].map((match) => match[1]!);
const count = (html: string, pattern: RegExp) => html.match(pattern)?.length ?? 0;
const commentary = (id: string, text: string): ThreadItem => ({
  delivery: null, id, memoryCitation: null, phase: null, questions: null, text, type: "agentMessage",
});

test("commentary ending a settled turn copies from the stamp row, never from a second hover row", () => {
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
    threadId: "thread", turn: settledTurn([user("initial"), commentary("closing", "all done")]),
  }));
  const commentaryStamp = stampRows(html).find(row => row.includes(turnEnd));
  assert.ok(commentaryStamp?.includes("Copy commentary"));
  assert.equal(count(html, /aria-label="Copy commentary"/gu), 1);
  assert.equal(count(html, /data-thread-commentary-actions="end"/gu), 0);

  const live = renderToStaticMarkup(createElement(ThreadTestTurn, {
    threadId: "thread",
    turn: { ...settledTurn([user("initial"), commentary("closing", "still going"), user("later")]), completedAt: null, status: "inProgress" },
  }));
  assert.equal(count(live, /data-thread-commentary-actions="end"/gu), 1);
  assert.ok(!stampRows(live).some(row => row.includes("Copy commentary")));
});

test("only the bubble right above a user message's stamp copies from the stamp row", () => {
  const split: Extract<ThreadItem, { type: "userMessage" }> = {
    ...user("initial"), content: [{ text: "attached todo\n\n=====\n\nmy words", text_elements: [], type: "text" }],
  };
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, { threadId: "thread", turn: settledTurn([split]) }));
  assert.equal(count(html, /aria-label="Copy message"/gu), 2);
  assert.equal(stampRows(html).filter(row => row.includes("Copy message")).length, 1);
});

test("a turn a compaction ends carries on into the fresh session, so it has no end stamp", () => {
  const compaction: ThreadItem = { handoff: { narrativeFrom: null, text: "notes" }, id: "compaction", status: "completed", type: "contextCompaction" };
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, { threadId: "thread", turn: settledTurn([user("initial"), compaction]) }));
  assert.ok(!timestamps(html).includes(turnEnd));
});

test("only the initial message falls back to turn start when item timing is missing", () => {
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
    threadId: "thread",
    turn: {
      completedAt: null, durationMs: null, error: null, id: "turn",
      items: [user("initial"), user("later")], itemsView: "full", startedAt: 1, status: "inProgress",
    },
  }));
  assert.deepEqual(timestamps(html), [iso(1_000)]);
});

test("a later transcript segment cannot borrow the initial message timestamp", () => {
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
    initialUserItemId: "initial", threadId: "thread", turn: settledTurn([user("later")]),
  }));
  assert.deepEqual(timestamps(html), [turnEnd]);
});

test("relational questionnaire answers use resolution rather than request time", () => {
  const item: WorkbenchProjectedInteractionItem = {
    errorText: null, id: "question", requestKey: "request", resolvedAt: 8_000,
    request: {
      id: "request", questions: [{ id: "choice", question: "Which?", header: "", options: [], allowOther: false, isSecret: false }],
      title: "Which?", summary: "", submitLabel: "",
    },
    response: { answers: { choice: { answers: ["answer"] } } }, state: "answered", type: "questionnaire",
  };
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
    items: [item], itemTimeline: [timing(item.id, 1_000, 9_000)], threadId: "thread", turn: settledTurn([]),
  }));
  assert.ok(timestamps(html).includes(iso(item.resolvedAt)));
  assert.ok(timestamps(html).every((value) => value === iso(item.resolvedAt) || value === turnEnd));
});

test("Workbench questionnaire tools use completion time and unanswered requests stay unstamped", () => {
  const item: Extract<ThreadItem, { type: "dynamicToolCall" }> = {
    arguments: { questions: [{ id: "choice", question: "Which?", options: [] }] },
    contentItems: [{ type: "inputText", text: JSON.stringify({ answers: { choice: { answers: ["answer"] } } }) }],
    durationMs: null, id: "question-tool", namespace: "workbench", status: "completed",
    success: true, tool: "workbench_request_user_input", type: "dynamicToolCall",
  };
  const render = (question: typeof item) => renderToStaticMarkup(createElement(ThreadTestTurn, {
    itemTimeline: [timing(item.id, 1_000, 8_000)], threadId: "thread", turn: settledTurn([question]),
  }));
  assert.ok(timestamps(render(item)).includes(iso(8_000)));
  assert.ok(timestamps(render(item)).every((value) => value === iso(8_000) || value === turnEnd));
  // Failed tools with captured responses start expanded rather than in the answer preview.
  assert.ok(timestamps(render({ ...item, status: "failed" })).includes(iso(8_000)));
  assert.deepEqual(timestamps(render({ ...item, contentItems: null, status: "inProgress" })), [turnEnd]);
});

test("invalid item timing is not presented as a real timestamp", () => {
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
    initialUserItemId: null, itemTimeline: [timing("invalid", NaN)], threadId: "thread", turn: settledTurn([user("invalid")]),
  }));
  assert.deepEqual(timestamps(html), [turnEnd]);
});

test("a pending steer is not delivered yet, so the run before it stays the live one", () => {
  const ran = (id: string): ThreadItem => ({
    aggregatedOutput: "", command: `echo ${id}`, commandActions: [], cwd: "C:/project", durationMs: 5, exitCode: 0,
    id, pluginId: null, processId: null, scriptPath: null, source: "agent", status: "completed", type: "commandExecution",
  });
  const render = (items: ThreadItem[]) => renderedText(renderToStaticMarkup(createElement(ThreadTestTurn, {
    threadId: "thread",
    turn: { completedAt: null, durationMs: null, error: null, id: "turn", items, itemsView: "full", startedAt: 1, status: "inProgress" },
  })));
  // A live card's status shows its last step under the counts; a settled card shows only the counts.
  const work = [user("initial"), ran("one"), ran("two")];
  assert.match(render(work), /2exececho two/u);
  assert.match(render([...work, withWorkbenchInputState(user("steer"), { kind: "steer", status: "pending" })]), /2exececho two/u);
});

test("active command families derive a live duration from canonical item timing", () => {
  const startedAt = Date.now() - 65_000;
  const items: ThreadItem[] = [{
    aggregatedOutput: null, command: "echo shell", commandActions: [], cwd: "C:/project", durationMs: null, exitCode: null,
    id: "shell", pluginId: null, processId: null, scriptPath: null, source: "agent", status: "inProgress", type: "commandExecution",
  }, {
    appContext: null, arguments: {}, durationMs: null, error: null, id: "mcp", pluginId: null, readOnlyHint: null,
    result: null, server: "custom", status: "inProgress", tool: "inspect", type: "mcpToolCall",
  }, {
    arguments: {}, contentItems: null, durationMs: null, id: "dynamic", namespace: "provider", status: "inProgress",
    success: null, tool: "inspect", type: "dynamicToolCall",
  }];
  const html = renderToStaticMarkup(createElement(ThreadTestTurn, {
    itemTimeline: items.map(item => ({ completedAt: null, firstSeenAt: startedAt, itemId: item.id, lastSeenAt: startedAt, startedAt })),
    threadId: "thread",
    turn: { completedAt: null, durationMs: null, error: null, id: "turn", items, itemsView: "full", startedAt: startedAt / 1_000, status: "inProgress" },
  }));

  assert.equal((renderedText(html).match(/1m/gu) ?? []).length, 3);
});
