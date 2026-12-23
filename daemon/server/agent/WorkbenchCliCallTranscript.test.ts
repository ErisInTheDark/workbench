/*
 * No exports. Tests protect a recorded CLI call's lifecycle: running then finished `wb` rows in the live turn only, failure status,
 * stopping from its row, and recording failures never failing the call.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchItemIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchTranscriptObservation } from "../database/transcript/workbench-transcript-types";
import WorkbenchCliCallTranscript, { type WorkbenchCliCallTranscriptPorts } from "./WorkbenchCliCallTranscript";
import { WorkbenchAgentMcpRequestRegistry } from "./workbench-agent-mcp-request-registry";

const threadId = WorkbenchThreadIdSchema.parse("thread");
const turnId = WorkbenchTurnIdSchema.parse("turn");
const call = {
  threadId, tool: "subagent_create", input: { name: "Teasel", message: "rendered brief" },
  argv: ["subagent", "create", "--name", "Teasel", "--message-file", "brief.md"],
};

function fixture(overrides: Partial<WorkbenchCliCallTranscriptPorts> = {}) {
  const recorded: WorkbenchTranscriptObservation[] = [];
  const failures: string[] = [];
  const registry = new WorkbenchAgentMcpRequestRegistry();
  let now = 1_000;
  const transcript = new WorkbenchCliCallTranscript({
    liveTurn: async () => turnId,
    items: {
      admit: async inputs => inputs.map(input => ({
        threadId: input.threadId, itemId: WorkbenchItemIdSchema.parse("item"),
        sources: input.sources.map(source => ({ ...source, component: source.component })),
      })),
    },
    transcript: {
      record: async observations => {
        recorded.push(...observations);
        return { changedThreadIds: [threadId] };
      },
    },
    calls: registry,
    now: () => now += 10,
    logFailure: subject => { failures.push(subject); },
    ...overrides,
  });
  const items = () => recorded.flatMap(observation => observation.kind === "item" ? [observation.item as ThreadItem] : []);
  return { failures, items, recorded, registry, transcript };
}

test("a call in the live turn records a running wb row, then finishes it with its result", async () => {
  const { items, recorded, transcript } = fixture();
  const recording = await transcript.begin(call);
  assert.ok(recording);
  const [running] = items();
  assert.equal(running?.type === "mcpToolCall" && running.status, "inProgress");
  assert.deepEqual(running?.type === "mcpToolCall" && running.arguments, call.input);
  assert.deepEqual(running?.type === "mcpToolCall" && running.cliArgv, call.argv);

  const rowFacts = { "workbench/row": { subagentIdentities: [{ name: "Teasel" }] } };
  await recording.finish({
    content: [{ type: "text", text: "created Teasel" }], isError: false, structuredContent: { name: "Teasel" }, _meta: rowFacts,
  });
  const finished = items().at(-1);
  assert.equal(finished?.type === "mcpToolCall" && finished.status, "completed");
  assert.deepEqual(finished?.type === "mcpToolCall" && finished.result?.structuredContent, { name: "Teasel" });
  assert.deepEqual(finished?.type === "mcpToolCall" && finished.result?._meta, rowFacts, "the row keeps the facts storage folds in");
  assert.ok(recorded.every(observation => observation.kind === "item" && observation.turnId === turnId && observation.publicItemId === "item"));
});

test("a refused or failed call finishes as a failed row", async () => {
  const { items, transcript } = fixture();
  const recording = await transcript.begin(call);
  await recording!.finish({ content: [{ type: "text", text: "Brief refused." }], isError: true });
  const finished = items().at(-1);
  assert.equal(finished?.type === "mcpToolCall" && finished.status, "failed");
});

test("a thread without a live turn records nothing", async () => {
  const { recorded, transcript } = fixture({ liveTurn: async () => null });
  assert.equal(await transcript.begin(call), null);
  assert.deepEqual(recorded, []);
});

test("stopping the row aborts the call, and a finished call no longer stops", async () => {
  const { registry, transcript } = fixture();
  const recording = await transcript.begin(call);
  assert.equal(registry.stopCall(threadId, ["item"]), true);
  assert.equal(recording!.signal.aborted, true);

  const next = await transcript.begin(call);
  await next!.finish({ content: [{ type: "text", text: "" }], isError: false });
  assert.equal(registry.stopCall(threadId, ["item"]), false);
});

test("a recording failure leaves the call unrecorded instead of failing it", async () => {
  const { failures, transcript } = fixture({ transcript: { record: async () => { throw new Error("database closed"); } } });
  assert.equal(await transcript.begin(call), null);
  assert.equal(failures.length, 1);
});
