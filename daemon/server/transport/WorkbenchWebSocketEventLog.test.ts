/*
 * No production exports. Tests protect aggregation, exclusions and scheduler ownership.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { WORKBENCH_EVENT_STREAM_ACK_METHOD } from "workbench-shared/workbench/websocket-stream";
import { stripTerminalStyle } from "workbench-shared/process/terminal-style";
import { z } from "workbench-shared/schema";
import {
  describeObservationDelta, diffObservationValue, observationDeltaSubjects, observationShape, type ObservationDelta,
} from "workbench-shared/workbench/workspace/observation-patch";
import { observationDeltaCause } from "workbench-shared/workbench/workspace/observation-delta-cause";
import WorkbenchWebSocketEventLog from "./WorkbenchWebSocketEventLog";

/** Logs every window unless `quietBelowBytes` names the routine traffic threshold. */
function fixture({ quietBelowBytes = 0 }: { quietBelowBytes?: number } = {}) {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();
  const lines: string[] = [];
  const logger = new WorkbenchWebSocketEventLog({
    now: () => now,
    quietBelowBytes,
    setTimeout: (callback, delayMs) => {
      const id = ++nextId;
      timers.set(id, { due: now + delayMs, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (timer) => { timers.delete(timer as unknown as number); },
    writeLine: (line) => { lines.push(stripTerminalStyle(line)); },
  });
  return {
    logger, lines, timers,
    advance: (duration: number) => {
      const target = now + duration;
      while (true) {
        const next = [...timers.entries()].filter(([, timer]) => timer.due <= target)
          .sort((left, right) => left[1].due - right[1].due)[0];
        if (!next) break;
        now = next[1].due;
        timers.delete(next[0]);
        next[1].callback();
      }
      now = target;
    },
  };
}

test("routine windows roll into one line a minute naming the heaviest traffic, while heavy windows still log alone", () => {
  const { logger, lines, timers, advance } = fixture({ quietBelowBytes: 1_000 });
  const thread = { subjects: ["c6c7f1bd"], fields: ["activityAt"], kind: "thread" };
  for (let second = 0; second < 30; second += 1) {
    logger.record("out", "codex", "item/agentMessage/delta", 20);
    logger.record("out", "workbench", "workspace/delta", 30, "thread", thread);
    logger.record("in", "workbench", "workspace/observe", 10);
    advance(1_000);
  }
  logger.record("out", "workbench", "workspace/delta", 5_000, "thread", thread);
  advance(2_000);
  assert.equal(lines.length, 1, "only the heavy window logs before the minute ends");
  assert.match(lines[0]!, /c6c7f1bd: thread \[activityAt\] .*out: 4\.9KB/u);
  advance(28_000);
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /WS routine traffic out 60 \(1\.5KB\), in 30 \(300B\) \(60s; heaviest: c6c7f1bd: thread 900B, codex:item\/agentMessage\/delta 600B, wb:workspace\/observe 300B\)/u);
  advance(120_000);
  assert.equal(lines.length, 2);
  assert.equal(timers.size, 0, "quiet periods schedule nothing");
  logger.dispose();
});

test("rollback resumes pending event windows without reviving a cancelled callback", () => {
  const { logger, lines, timers, advance } = fixture();
  logger.record("out", "codex", "delta", 10);
  logger.record("out", "codex", "delta", 20);
  const oldCallback = [...timers.values()][0]!.callback;
  logger.suspend();
  advance(3_000);
  assert.equal(lines.length, 1);
  logger.resumeAfterFailedReload();
  oldCallback();
  assert.equal(lines.length, 1);
  assert.equal(timers.size, 1);
  advance(0);
  assert.equal(lines.length, 2);
  logger.dispose();
  assert.equal(timers.size, 0);
  assert.throws(() => logger.resumeAfterFailedReload(), /disposed/u);
});

test("event types aggregate independently without aligning their windows", () => {
  const { logger, lines, timers, advance } = fixture();
  logger.record("out", "codex", "item/agentMessage/delta", 100);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /count: 1, out: 100B/);
  advance(700);
  logger.record("out", "workbench", "workbench/reload-dirt/updated", 200);
  logger.record("out", "codex", "item/agentMessage/delta", 300);
  logger.record("out", "workbench", "workbench/reload-dirt/updated", 400);
  assert.equal(lines.length, 2);
  assert.equal(timers.size, 1);
  advance(1_300);
  assert.equal(lines.length, 3);
  assert.match(lines[2]!, /codex:item\/agentMessage\/delta/);
  assert.match(lines[2]!, /count: 1, out: 300B/);
  advance(700);
  assert.equal(lines.length, 4);
  assert.match(lines[3]!, /wb:reload-dirt\/updated/);
  assert.match(lines[3]!, /count: 1, out: 400B/);
  advance(10_000);
  assert.equal(lines.length, 4);
  assert.equal(timers.size, 0);
  logger.dispose();
});

test("frequent outbound events aggregate for ten seconds while other traffic keeps two-second windows", () => {
  const { logger, lines, advance } = fixture();
  const frequentEvents = [
    ["codex", "item/started"],
    ["codex", "item/completed"],
    ["codex", "item/fileChange/patchUpdated"],
    ["codex", "hook/started"],
    ["codex", "hook/completed"],
    ["codex", "item/reasoning/summaryPartAdded"],
    ["codex", "item/reasoning/summaryTextDelta"],
    ["codex", "thread/tokenUsage/updated"],
    ["codex", "account/rateLimits/updated"],
    ["workbench", "workbench/thread-state/updated"],
  ] as const;

  for (const [harness, method] of frequentEvents) {
    logger.record("out", harness, method, 10);
    logger.record("out", harness, method, 20);
  }
  logger.record("out", "codex", "unlisted", 10);
  logger.record("out", "codex", "unlisted", 20);
  logger.record("in", "codex", "item/started", 10);
  logger.record("in", "codex", "item/started", 20);

  assert.equal(lines.length, frequentEvents.length + 2);
  advance(2_000);
  assert.equal(lines.length, frequentEvents.length + 4);
  assert.match(lines.at(-2)!, /out codex:unlisted .*count: 1, out: 20B/);
  assert.match(lines.at(-1)!, /in codex:item\/started .*count: 1, in: 20B/);

  advance(7_999);
  assert.equal(lines.length, frequentEvents.length + 4);
  advance(1);
  assert.equal(lines.length, frequentEvents.length * 2 + 4);
  for (const [harness, method] of frequentEvents) {
    const label = harness === "workbench" ? "wb:thread-state/updated" : `${harness}:${method}`;
    assert.ok(lines.some(line => line.includes(`out ${label}`) && line.includes("count: 1, out: 20B")));
  }
  logger.dispose();
});

test("inner event details name and separate traffic that shares one envelope method", () => {
  const { logger, lines, advance } = fixture();
  logger.record("out", "workbench", "workspace/updated", 10, "projectThreads");
  logger.record("out", "workbench", "workspace/updated", 20, "thread thread=0c866bd9");
  logger.record("out", "workbench", "workspace/updated", 30, "projectThreads");
  advance(2_000);
  assert.deepEqual(lines.map(line => line.replace(/ \(.*$/u, "")), [
    " WS out wb:workspace/updated projectThreads",
    " WS out wb:workspace/updated thread thread=0c866bd9",
    " WS out wb:workspace/updated projectThreads",
  ]);
  assert.match(lines[2]!, /count: 1, out: 30B/);
  logger.dispose();
});

test("frequent outbound events keep their ten-second window when they carry a detail", () => {
  const { logger, lines, advance } = fixture();
  logger.record("out", "workbench", "workbench/thread-state/updated", 10, "threadObservation");
  logger.record("out", "workbench", "workbench/thread-state/updated", 20, "threadObservation");
  advance(2_000);
  assert.equal(lines.length, 1);
  advance(8_000);
  assert.equal(lines.length, 2);
  logger.dispose();
});

test("direction and harness separate matching methods and later traffic opens a fresh window", () => {
  const { logger, lines, advance } = fixture();
  logger.record("in", "codex", "initialized", 10);
  logger.record("out", "codex", "initialized", 20);
  logger.record("out", "copilot", "initialized", 30);
  assert.equal(lines.length, 3);
  assert.ok(lines.some(line => line.includes("in codex:initialized") && line.includes("in: 10B")));
  assert.ok(lines.some(line => line.includes("out codex:initialized") && line.includes("out: 20B")));
  assert.ok(lines.some(line => line.includes("out copilot:initialized") && line.includes("out: 30B")));
  advance(2_500);
  logger.record("out", "codex", "initialized", 40);
  assert.equal(lines.length, 4);
  assert.match(lines[3]!, /count: 1, out: 40B/);
  logger.dispose();
});

test("everything one thread did in a window logs as one line while subject-less traffic keeps its own", () => {
  const { logger, lines, advance } = fixture();
  const thread = (fields: string[], kind?: string) => ({ subjects: ["c6c7f1bd"], fields, ...kind ? { kind } : {} });
  logger.record("out", "claude", "steer/history/changed", 200, null, thread([]));
  logger.record("out", "workbench", "workspace/delta", 370, "thread", thread(["-waitingFor", "orderAt"], "thread"));
  logger.record("out", "workbench", "workspace/delta", 540, "summaries", thread(["status"], "summaries"));
  logger.record("out", "workbench", "workspace/delta", 480, "projectThreads", thread(["orderAt"], "projectThreads"));
  logger.record("out", "workbench", "workspace/delta", 300, "projectTree", { subjects: [], fields: [] });
  assert.equal(lines.length, 1, "subject lines wait for their window; the fallback logs its first event");
  assert.match(lines[0]!, /wb:workspace\/delta projectTree/);
  advance(2_000);
  assert.equal(lines.length, 2);
  assert.equal(lines[1]!.replace(/ \(.*$/u, ""),
    " WS out c6c7f1bd: claude:steer/history/changed, thread, summaries, projectThreads [-waitingFor, orderAt, status]");
  assert.match(lines[1]!, /count: 4, out: 1\.6KB/);
  logger.dispose();
});

test("workspace observations group changing thread subjects into one bounded window", () => {
  const { logger, lines, advance } = fixture();
  const record = (id: string, bytes: number) => {
    const delta = diffObservationValue({ summaries: {} }, { summaries: { [id]: { title: "private title" } } }, {
      fields: { summaries: observationShape.record(z.object({ title: z.string() })) },
    })!;
    logger.record("out", "workbench", "workspace/delta", bytes, `threadSummaries ${describeObservationDelta(delta)}`, {
      ...observationDeltaSubjects(delta), kind: "threadSummaries", group: "workspace:threadSummaries",
    });
  };
  record("c6c7f1bd-961b-4832-9d6e-0cbbb147f59d", 300);
  record("5f6e4475-1234-4000-8000-000000000000", 400);
  assert.equal(lines.length, 0);
  advance(2_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /c6c7f1bd, 5f6e4475: threadSummaries \[set\]/);
  assert.match(lines[0]!, /count: 2, out: 700B/);
  logger.dispose();
});

test("activity heartbeats never log, and a named cause reads as one line per thread across the views that heard it", () => {
  const { logger, lines, timers, advance } = fixture();
  const thread = "447d65f7-ee0b-4ce7-9f11-664931b0b55c";
  const record = (kind: string, delta: ObservationDelta, bytes: number) => logger.record("out", "workbench", "workspace/delta",
    bytes, `${kind} ${describeObservationDelta(delta)}`,
    { ...observationDeltaSubjects(delta), kind, group: `workspace:${kind}`, ...observationDeltaCause(delta) });
  const entries = (fields: NonNullable<ObservationDelta["set"]>): ObservationDelta => ({
    collections: { entries: { update: [{ key: `claude:${thread}`, delta: { set: fields } }] } },
  });
  const drafts: ObservationDelta = { collections: { composerDrafts: { update: [{ key: thread, delta: { set: { text: "hi" } } }] } } };
  record("thread", entries({ activityAt: 1 }), 350);
  record("projectThreads", { objects: { sidebar: entries({ activityAt: 1, tokenUsage: {} }) } }, 460);
  record("thread", entries({ tokenUsage: {} }), 200);
  assert.equal(timers.size, 0, "a heartbeat schedules nothing");
  record("appState", drafts, 600);
  record("browserState", drafts, 400);
  record("thread", entries({ title: 1 }), 300);
  advance(2_000);
  assert.deepEqual(lines.map(line => line.replace(/ \(.*$/u, "")), [
    " WS out 447d65f7 draft saved -> appState, browserState",
    " WS out 447d65f7: thread [title]",
  ]);
  assert.match(lines[0]!, /count: 2, out: 1000B/);
  logger.dispose();
});

test("excluded incoming receipts schedule nothing without hiding other traffic", () => {
  const { logger, lines, timers, advance } = fixture();
  logger.record("in", "workbench", WORKBENCH_EVENT_STREAM_ACK_METHOD, 100);
  assert.equal(timers.size, 0);
  logger.record("out", "workbench", WORKBENCH_EVENT_STREAM_ACK_METHOD, 120);
  assert.equal(lines.length, 1);
  advance(2_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /out wb:event-stream\/ack/);
  assert.match(lines[0]!, /count: 1, out: 120B/);
  logger.dispose();
});

test("disposal flushes partial windows once and cannot resurrect logging", () => {
  const { logger, lines, timers, advance } = fixture();
  logger.record("out", "codex", "thread/started", 50);
  assert.equal(lines.length, 1);
  advance(300);
  logger.record("out", "codex", "thread/started", 70);
  logger.dispose();
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /count: 1, out: 50B/);
  assert.match(lines[1]!, /count: 1, out: 70B/);
  assert.equal(timers.size, 0);
  logger.dispose();
  logger.record("out", "codex", "thread/started", 50);
  advance(3_000);
  assert.equal(lines.length, 2);
  assert.equal(timers.size, 0);
});

test("continuous traffic never postpones a deadline or bypasses the next cooldown", () => {
  const { logger, lines, advance } = fixture();
  logger.record("out", "codex", "delta", 10);
  assert.equal(lines.length, 1);
  for (let window = 0; window < 3; window += 1) {
    for (let event = 0; event < 4; event += 1) {
      logger.record("out", "codex", "delta", 20);
      assert.equal(lines.length, window + 1);
      advance(500);
    }
    assert.equal(lines.length, window + 2);
    assert.match(lines.at(-1)!, /count: 4, out: 80B/);
  }
  logger.dispose();
  assert.equal(lines.length, 4);
});
