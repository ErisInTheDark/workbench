/*
 * No production exports. Tests protect where each dragged reference kind lands, which drops need draft storage, prompt chaining,
 * and that feedback leaves its thread only with a known daemon.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { DraftIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchDraggedReference } from "../layout/workbench-drag";
import { appendPromptBlock, draggedReference, ReferenceLanding, type ReferenceLandingPorts, type ReferenceLandingTarget } from "./reference-landings";

const thread: ReferenceLandingTarget = { kind: "provider", threadId: WorkbenchThreadIdSchema.parse("thread-b") };
const draft: ReferenceLandingTarget = { kind: "draft", draftId: DraftIdSchema.parse("draft-b") };
const todo: WorkbenchDraggedReference = { kind: "todo", id: 3, required: true, createdAt: 0, text: "Fix the thing" };
const feedback: WorkbenchDraggedReference = {
  kind: "feedback", id: 7, daemonId: "daemon-a", category: "bug", title: "Stats fail",
  author: "agent", thread: "Fix stats", createdAt: 0, report: "It fails.",
};
const issue: WorkbenchDraggedReference = { kind: "updateIssue", text: "Install failed" };

function recordingPorts() {
  const calls: string[] = [];
  const ports: ReferenceLandingPorts = {
    addTodo: async (threadId, text, required) => { calls.push(`todo ${threadId} ${text} ${required}`); },
    appendDraftPrompt: async (target, block) => { calls.push(`prompt ${target.kind} ${block}`); },
    attachDraftReference: async (target, reference) => { calls.push(`attach ${target.kind} ${reference.kind}`); },
  };
  return { calls, ports };
}

test("a todo becomes the target thread's own todo, or prompt text on a draft", async () => {
  const { calls, ports } = recordingPorts();
  await ReferenceLanding.onThread(todo, thread, ports);
  await ReferenceLanding.onThread(todo, draft, ports);
  assert.deepEqual(calls, ["todo thread-b Fix the thing true", "prompt draft Fix the thing"]);
  assert.deepEqual(ReferenceLanding.newThread(todo), { promptBlocks: ["Fix the thing"] });
});

test("feedback and update issues attach to the target draft and seed new threads as references", async () => {
  const { calls, ports } = recordingPorts();
  await ReferenceLanding.onThread(feedback, thread, ports);
  await ReferenceLanding.onThread(issue, draft, ports);
  assert.deepEqual(calls, ["attach provider feedback", "attach draft updateIssue"]);
  assert.deepEqual(ReferenceLanding.newThread(feedback), { references: [feedback] });
});

test("only drops stored as draft references need app state that keeps them", () => {
  assert.equal(ReferenceLanding.canLandOn(feedback, thread, false), false);
  assert.equal(ReferenceLanding.canLandOn(issue, draft, false), false);
  assert.equal(ReferenceLanding.canLandOn(todo, thread, false), true);
  assert.equal(ReferenceLanding.canLandOn(todo, draft, false), true);
  assert.equal(ReferenceLanding.canLandOn(feedback, thread, true), true);
});

test("prompt blocks chain as separate bubbles, after typed text too", () => {
  const once = appendPromptBlock("", "first");
  assert.equal(once, "first\n\n=====\n\n");
  assert.equal(appendPromptBlock(once, "second"), "first\n\n=====\n\nsecond\n\n=====\n\n");
  // The editor may drop trailing blank lines; the separator is not doubled.
  assert.equal(appendPromptBlock("first\n\n=====", "second"), "first\n\n=====\n\nsecond\n\n=====\n\n");
  assert.equal(appendPromptBlock("my note", "second"), "my note\n\n=====\n\nsecond\n\n=====\n\n");
});

test("feedback read back from message text drags only once its daemon is known", () => {
  const sent = { ...feedback, daemonId: null };
  assert.equal(draggedReference(sent, () => null), null);
  assert.deepEqual(draggedReference(sent, id => id === 7 ? "daemon-a" : null), feedback);
  assert.deepEqual(draggedReference(todo, () => null), todo);
});
