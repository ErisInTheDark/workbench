/*
 * No production exports. Tests protect how ACP session updates land in canonical history: message and thought chunks stream into
 * one item per block, a kind change closes the open block, native tool calls become provider tool items while wb calls are left to
 * Workbench's own record, a turn ending fails the native calls agy never finished, finished file edits record where they landed
 * or that the claim hook refused them, and checklist updates record per turn with links to each step's last change.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readNativeFileChangeMetadata } from "workbench-shared/workbench/provider/native-file-change-metadata";
import { WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX } from "workbench-shared/workbench/thread/workbench-file-change";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readAgentSteps } from "workbench-shared/workbench/thread/agent-steps";
import type { WorkbenchTranscriptObservation } from "../../database/transcript/workbench-transcript-types";
import AntigravityTranscriptAdapter, { isAntigravityWorkbenchCall } from "./AntigravityTranscriptAdapter";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const clientMessageId = "00000000-0000-4000-8000-000000000002";

async function fixture() {
  const items = new Map<string, ThreadItem>();
  const order: string[] = [];
  const live: string[] = [];
  const turns: string[] = [];
  const adapter = new AntigravityTranscriptAdapter({
    threads: {
      observe: async () => { throw new Error("unused"); },
      observeTurn: async input => ({ turnId: WorkbenchTurnIdSchema.parse(input.turnId), turnIndex: 0 }) as never,
    },
    items: { admit: async ([request]) => [{ itemId: request!.sources[0]!.reference }] as never },
    transcript: {
      record: async (records: readonly WorkbenchTranscriptObservation[]) => {
        for (const entry of records) {
          if (entry.kind === "item" && entry.publicItemId) {
            if (!items.has(entry.publicItemId)) order.push(entry.publicItemId);
            items.set(entry.publicItemId, entry.item);
          } else if (entry.kind === "turn") turns.push(entry.state);
        }
      },
      acceptLiveUpdate: (update: { kind: string; text?: string }) => { if (update.kind === "text" && update.text) live.push(update.text); },
      readContextUsage: async () => null,
    } as never,
  });
  const turnId = await adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId, content: [] });
  return { adapter, turnId, items, order, live, turns };
}

test("chunks stream into one item per block, and a kind change closes the open one", async () => {
  const f = await fixture();
  await f.adapter.apply(f.turnId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think" } });
  await f.adapter.apply(f.turnId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
  await f.adapter.apply(f.turnId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
  await f.adapter.settleTurn(f.turnId, "completed");
  const [, thought, message] = f.order.map(id => f.items.get(id));
  assert.deepEqual(thought, { ...thought, type: "reasoning", content: ["think"] });
  assert.equal(message?.type === "agentMessage" && message.text, "Hello");
  assert.deepEqual(f.live, ["lo"], "later chunks append live instead of rewriting the item");
  assert.deepEqual(f.turns, ["inProgress", "completed"]);
});

test("native tool calls become provider tool items, wb calls are skipped, and unfinished ones fail with the turn", async () => {
  const f = await fixture();
  await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call", toolCallId: "wb", title: "Run mcp_wb_shell", status: "pending" });
  await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call", toolCallId: "read", title: "Read a.ts", kind: "read", status: "in_progress" });
  await f.adapter.apply(f.turnId, {
    sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "body" } }],
  });
  await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit b.ts", kind: "edit", status: "in_progress" });
  await f.adapter.settleTurn(f.turnId, "interrupted");
  assert.equal(f.items.has("tool:wb"), false);
  const read = f.items.get("tool:read");
  assert.ok(read?.type === "dynamicToolCall" && read.status === "completed" && read.success === true);
  assert.deepEqual(read.contentItems, [{ type: "inputText", text: "body" }]);
  const edit = f.items.get("tool:edit");
  assert.ok(edit?.type === "dynamicToolCall" && edit.status === "failed");
});

test("a finished edit_file records where each replacement landed, and a claim denial records as unclaimed", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "wb-agy-edit-"));
  try {
    const file = path.join(base, "a.ts");
    await fs.writeFile(file, "one\r\ntwo\r\nTHREE\r\nfour\r\nFIVE\r\n");
    const f = await fixture();
    const Edits = [{ Target: "five", Replacement: "FIVE" }, { Target: "three", Replacement: "THREE" }, { Target: "x", Replacement: "gone" }];
    await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call", toolCallId: "edit", name: "edit_file", title: "Edit a.ts", status: "in_progress", rawInput: { Path: file, Edits } });
    await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call_update", toolCallId: "edit", status: "completed" });
    const edit = f.items.get("tool:edit");
    assert.ok(edit?.type === "dynamicToolCall");
    assert.deepEqual(readNativeFileChangeMetadata(edit.metadata).editLineStarts, [5, 3, null], "found or not, in edit order");

    await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", title: "Write b.ts", status: "in_progress", rawInput: { Path: file, Content: "x" } });
    await f.adapter.apply(f.turnId, {
      sessionUpdate: "tool_call_update", toolCallId: "write", status: "failed",
      content: [{ type: "content", content: { type: "text", text: `${WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX}${file}.` } }],
    });
    const write = f.items.get("tool:write");
    assert.ok(write?.type === "dynamicToolCall");
    assert.equal(readNativeFileChangeMetadata(write.metadata).workbenchFailureKind, "unclaimed");

    // A call Workbench declined for lacking claims, whatever agy's own result says.
    f.adapter.recordNativeDenial(f.turnId, "declined");
    await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call", toolCallId: "declined", name: "write_file", title: "Write c.ts", status: "in_progress", rawInput: { Path: file, Content: "x" } });
    await f.adapter.apply(f.turnId, {
      sessionUpdate: "tool_call_update", toolCallId: "declined", status: "failed",
      content: [{ type: "content", content: { type: "text", text: "The user rejected this action." } }],
    });
    const declined = f.items.get("tool:declined");
    assert.ok(declined?.type === "dynamicToolCall");
    assert.equal(readNativeFileChangeMetadata(declined.metadata).workbenchFailureKind, "unclaimed");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

const stepsOf =(item: ThreadItem | undefined) => item?.type === "dynamicToolCall" && item.tool === "update_steps" ? item.arguments : null;

test("update_steps calls record the turn's checklist with links to each step's last change", async () => {
  const f = await fixture();
  await f.adapter.apply(f.turnId, {
    sessionUpdate: "tool_call", toolCallId: "s1", title: "Run update_steps", status: "in_progress",
    rawInput: { steps: [{ title: "Read", status: "in_progress" }, { title: "Fix", status: "todo" }] },
  });
  await f.adapter.apply(f.turnId, { sessionUpdate: "tool_call_update", toolCallId: "s1", status: "completed" });
  assert.deepEqual(stepsOf(f.items.get("tool:s1")), {
    steps: [{ title: "Read", status: "inProgress" }, { title: "Fix", status: "pending" }],
    changedAt: { Read: "tool:s1", Fix: "tool:s1" },
  }, "statuses normalise at the edge, and a later update without input keeps the steps");

  await f.adapter.apply(f.turnId, {
    sessionUpdate: "tool_call", toolCallId: "s2", title: "Run update_steps", status: "completed",
    rawInput: { steps: [{ title: "Read", status: "done" }, { title: "Fix", status: "in_progress" }, { title: "Test", status: "pending" }] },
  });
  assert.deepEqual(stepsOf(f.items.get("tool:s2")), {
    steps: [{ title: "Read", status: "completed" }, { title: "Fix", status: "inProgress" }, { title: "Test", status: "pending" }],
    previous: [{ title: "Read", status: "inProgress" }, { title: "Fix", status: "pending" }],
    changedAt: { Read: "tool:s2", Fix: "tool:s1", Test: "tool:s2" },
  }, "starting Fix keeps its link; finishing Read and adding Test move theirs");
  await f.adapter.settleTurn(f.turnId, "completed");

  const next = await f.adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId: "00000000-0000-4000-8000-000000000003", content: [] });
  await f.adapter.apply(next, { sessionUpdate: "plan", entries: [{ content: "Ship", status: "pending", priority: "medium" }] });
  const plan = [...f.items.values()].map(readAgentSteps).find(args => args?.steps[0]?.title === "Ship");
  assert.ok(plan && plan.previous === undefined, "a new turn starts a fresh checklist, and ACP plans record the same way");
});

test("wb calls are recognised by agy's eager and lazy MCP titles", () => {
  assert.equal(isAntigravityWorkbenchCall({ title: "Running mcp_wb_git_arc_status" }), true);
  assert.equal(isAntigravityWorkbenchCall({ title: "MCP Tool git_arc_status", rawInput: { ServerName: "wb" } }), true);
  assert.equal(isAntigravityWorkbenchCall({ title: "MCP Tool search", rawInput: { ServerName: "github" } }), false);
  assert.equal(isAntigravityWorkbenchCall({ title: "Read a.ts" }), false);
});
