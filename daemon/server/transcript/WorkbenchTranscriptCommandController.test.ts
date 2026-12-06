/*
 * Exports: none. Tests protect access and own-thread scope, one history read per request, rendering, continuation and stored reads surviving failed provider recovery.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import WorkbenchTranscriptCommandController from "./WorkbenchTranscriptCommandController";
import { HistoryQueryError, HistoryQuerySchema, type HistoryPage } from "../database/history/history-query-contract";
import type { transcriptPageOutput } from "./transcript-command-markdown";

const coverage = { threads: 1, turns: 2, materializedTurns: 1, expiredTurns: 0, items: 201 };
const query = HistoryQuerySchema.parse({ action: "search", query: "needle", threads: ["wb-id"], json: true });
const input = { ...query, cwd: "C:/workbench", callerThreadId: "caller" };
const empty: HistoryPage = { coverage, rows: [], records: [], nextCursor: "next", older: false, newer: false, gaps: [], expired: [], search: null, turnNeighbours: null };
const noMaterialize = async () => {};
const access = {
  requireThreadProject: async () => {},
  resolveProjectId: async (cwd: string) => `project-of:${cwd}`,
  readCallerThreads: async (caller: string, _cwd: string, subagents: boolean) => subagents ? [`own:${caller}`, "child-a", "child-b"] : [`own:${caller}`],
  readTimeline: async () => null,
  readInstructions: async () => null,
};

function scopeHarness() {
  const reads: Array<{ project: string | null; threads: string[] }> = [];
  const controller = new WorkbenchTranscriptCommandController({
    ...access, materializeTurn: noMaterialize,
    read: async (read) => { reads.push({ project: read.project, threads: read.threads }); return empty; },
  });
  const run = async (extra: object) => await controller.execute({ ...query, threads: [], cwd: "C:/other", callerThreadId: "caller", ...extra }, new AbortController().signal);
  return { reads, run };
}

test("managed callers naming no threads read only their own thread unless a scope widens it", async () => {
  const { reads, run } = scopeHarness();
  for (const scope of [null, "thread", "subagents", "project"]) assert.equal((await run({ scope })).status, 200);
  assert.deepEqual(reads, [
    { project: null, threads: ["own:caller"] },
    { project: null, threads: ["own:caller"] },
    { project: null, threads: ["own:caller", "child-a", "child-b"] },
    { project: "project-of:C:/other", threads: [] },
  ]);
});

test("single-thread actions default to the caller's own thread, and a widened scope cannot satisfy them", async () => {
  const { reads, run } = scopeHarness();
  assert.equal((await run({ action: "read", query: null })).status, 200);
  assert.deepEqual(reads, [{ project: null, threads: ["own:caller"] }]);
  const widened = await run({ action: "read", query: null, scope: "subagents" });
  assert.equal(widened.status, 400);
  assert.match(await widened.text(), /exactly one --thread/u);
  const unmanaged = await run({ action: "read", query: null, callerThreadId: null });
  assert.equal(unmanaged.status, 400, "a person at a terminal has no own thread to default to");
});

test("named threads, all-projects and ordinary users are not narrowed, and scope never combines with them", async () => {
  const { reads, run } = scopeHarness();
  for (const extra of [{ threads: ["wb-elsewhere"] }, { allProjects: true }, { callerThreadId: null }, { project: "chosen" }]) {
    assert.equal((await run(extra)).status, 200);
  }
  assert.deepEqual(reads.map(read => read.project), [null, null, null, "chosen"]);
  assert.deepEqual(reads[0]?.threads, ["wb-elsewhere"]);
  assert.equal((await run({ threads: ["wb-elsewhere"], scope: "project" })).status, 400);
  assert.equal((await run({ callerThreadId: null, scope: "thread" })).status, 400);
});

test("a named thread Thread Recall would refuse is refused before reading", async () => {
  let reads = 0;
  const controller = new WorkbenchTranscriptCommandController({
    ...access, materializeTurn: noMaterialize,
    requireThreadProject: async () => { throw new Error("Project is not catalogued."); },
    read: async () => { reads++; return empty; },
  });
  const response = await controller.execute(input, new AbortController().signal);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /not catalogued/u);
  assert.equal(reads, 0);
});

test("continuation commands re-run without injected threads or project and keep explicit reach", async () => {
  const { run } = scopeHarness();
  const scoped = await (await run({ json: false })).text();
  assert.match(scoped, /--cursor 'next'/u);
  assert.doesNotMatch(scoped, /--project|--thread/u);
  assert.match(await (await run({ json: false, allProjects: true })).text(), /--all-projects/u);
  assert.match(await (await run({ json: false, scope: "subagents" })).text(), /--scope 'subagents'/u);
});

test("a search request reads history once and hands continuation to the caller instead of looping", async () => {
  let reads = 0;
  const signal = new AbortController();
  const controller = new WorkbenchTranscriptCommandController({ ...access, materializeTurn: noMaterialize, read: async () => {
    reads++;
    return empty;
  } });
  const response = await controller.execute(input, signal.signal);
  assert.equal(response.status, 200);
  const result = await response.json() as ReturnType<typeof transcriptPageOutput>;
  assert.equal(reads, 1);
  assert.equal(result.rows.length, 0);
  assert.match(result.nextCommand ?? "", /--cursor 'next'/u);

  const cancelled = new WorkbenchTranscriptCommandController({ ...access, materializeTurn: noMaterialize, read: async () => {
    signal.abort(new Error("cancelled")); return empty;
  } });
  await assert.rejects(cancelled.execute(input, signal.signal), /cancelled/u);
});

test("invalid queries and stale cursors propagate as bounded failures, not empty success", async () => {
  const controller = new WorkbenchTranscriptCommandController({
    ...access, materializeTurn: noMaterialize, read: async () => { throw new HistoryQueryError("stale cursor"); },
  });
  assert.equal((await controller.execute({ ...input, limit: -1 }, new AbortController().signal)).status, 400);
  const response = await controller.execute(input, new AbortController().signal);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /stale cursor/u);
});

test("a query error from another reload generation keeps its message", async () => {
  class OtherGenerationHistoryQueryError extends Error {
    override readonly name = "HistoryQueryError";
  }
  const controller = new WorkbenchTranscriptCommandController({
    ...access, materializeTurn: noMaterialize, read: async () => { throw new OtherGenerationHistoryQueryError("Unknown item"); },
  });
  const response = await controller.execute(input, new AbortController().signal);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /Unknown item/u);
});

test("text rendering abbreviates matching caller directories without changing data or other paths", async () => {
  const fields = [
    { path: ["cwd"], value: "c:\\WORKBENCH\\" },
    { path: ["arguments", "cwd"], value: "C:/workbench/other" },
    { path: ["arguments", "file"], value: "C:/workbench" },
    { path: ["exitCode"], value: 0 },
    { path: ["success"], value: false },
  ];
  const controller = new WorkbenchTranscriptCommandController({ ...access, materializeTurn: noMaterialize, read: async () => ({
    ...empty, nextCursor: null,
    rows: [{
      id: "item", kind: "commandExecution", threadId: "wb-id", turnId: "turn", projectId: "project",
      title: "title", createdAt: 1, counts: {}, fields,
    }],
  }) });
  for (const action of ["read", "show"]) {
    const request = { ...input, action, query: null, json: false, ...(action === "show" ? { item: "item" } : {}) };
    const response = await controller.execute(request, new AbortController().signal);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(text, /cwd: \./u);
    assert.ok(text.includes("C:/workbench/other"));
    assert.ok(text.includes("file: C:/workbench"));
    assert.ok(!text.includes("c:\\WORKBENCH\\"));
    const dataResponse = await controller.execute({ ...request, json: true }, new AbortController().signal);
    const data = await dataResponse.json() as ReturnType<typeof transcriptPageOutput>;
    assert.deepEqual(data.rows[0]?.fields, fields);
  }
});

test("explicit provider recovery materializes the demanded turn before reading SQLite", async () => {
  const events: string[] = [];
  const controller = new WorkbenchTranscriptCommandController({
    ...access,
    materializeTurn: async (threadId, turnId) => { events.push(`materialize:${threadId}:${turnId}`); },
    read: async () => {
      events.push("read");
      return { ...empty, nextCursor: null };
    },
  });
  const response = await controller.execute({
    ...input,
    action: "read",
    provider: true,
    query: null,
    turn: "turn-id",
  }, new AbortController().signal);
  assert.equal(response.status, 200);
  assert.deepEqual(events, ["materialize:wb-id:turn-id", "read"]);
});

test("a failed provider recovery still answers from stored history and names its cause", async () => {
  const cause = new Error("Transcript item source does not belong to its admitted identity.");
  const controller = new WorkbenchTranscriptCommandController({
    ...access,
    materializeTurn: async () => { throw new Error("SQLite transcript settlement failed.", { cause }); },
    read: async () => ({ ...empty, nextCursor: null }),
  });
  const run = async (json: boolean) => await controller.execute({
    ...input, action: "read", provider: true, query: null, turn: "turn-id", json,
  }, new AbortController().signal);
  const data = await (await run(true)).json() as ReturnType<typeof transcriptPageOutput>;
  assert.equal(data.warnings.length, 1);
  assert.match(data.warnings[0]!, /settlement failed.*does not belong to its admitted identity/u);
  const text = await (await run(false)).text();
  assert.match(text, /does not belong to its admitted identity/u);
});

test("instructions still render when the provider's sent record cannot be read, naming why", async () => {
  const rebuilt = { hash: "hash", baseInstructions: "BASE", developerInstructions: null };
  const controller = new WorkbenchTranscriptCommandController({
    ...access, materializeTurn: noMaterialize, read: async () => empty,
    readInstructions: async () => ({ context: { harness: "codex", model: null }, hash: "hash", matches: true, rebuilt }),
    readSentPrompt: async () => { throw new Error("rollout unreadable"); },
  });
  const response = await controller.execute({ ...input, action: "instructions", query: null, json: false, text: true }, new AbortController().signal);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /rollout unreadable/u);
  assert.match(text, /BASE/u);
});

test("an aborted provider recovery aborts the read", async () => {
  const abort = new AbortController();
  let reads = 0;
  const controller = new WorkbenchTranscriptCommandController({
    ...access,
    materializeTurn: async () => { abort.abort(new Error("stopped")); throw new Error("interrupted"); },
    read: async () => { reads++; return empty; },
  });
  await assert.rejects(controller.execute({ ...input, action: "read", provider: true, query: null, turn: "turn-id" }, abort.signal), /stopped/u);
  assert.equal(reads, 0);
});
