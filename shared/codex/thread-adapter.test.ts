/*
 * Exports:
 * - No production exports; tests protect native adaptation and compatibility location exports.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { isProjectCodexThreadAtExpectedCwd, toThreadTurn } from "./thread-adapter.ts";
import { getWorkbenchInputState, withWorkbenchInputState } from "../workbench/thread/thread-input-item.ts";
import type { Turn } from "./generated/app-server/v2/Turn.ts";

test("native attachment frames are removed before canonical user-message admission", () => {
  const text = (text: string) => ({ type: "text" as const, text, text_elements: [] });
  const image = { type: "image" as const, url: "data:image/png;base64,AAAA", detail: "original" as const };
  const turn: Turn = {
    id: "turn", clientTurnId: null, rootTurnId: null, itemsView: "full", status: "completed", error: null,
    startedAt: null, completedAt: null, durationMs: null,
    items: [{ type: "userMessage", id: "message", clientId: "client", content: [
      text("compare #[attach:1]"), text('<wb:attachment id="attach:1">'), image, text("</wb:attachment>"),
    ] }],
  };
  const item = toThreadTurn(turn).items[0];
  assert.equal(item?.type, "userMessage");
  assert.deepEqual(item?.type === "userMessage" ? item.content : [], [text("compare #[attach:1]"), image]);
});

test("relationship-owned cwd permits an exact linked-worktree thread without broadening project membership", () => {
  const projectRoot = "C:/git/web/workbench";
  const linkedWorktree = "C:/git/web/workbench/.workbench/worktrees/convex-lab";

  assert.equal(isProjectCodexThreadAtExpectedCwd({ cwd: linkedWorktree }, projectRoot, null), false);
  assert.equal(isProjectCodexThreadAtExpectedCwd({ cwd: linkedWorktree }, projectRoot, linkedWorktree), true);
  assert.equal(isProjectCodexThreadAtExpectedCwd({ cwd: `${linkedWorktree}/nested` }, projectRoot, linkedWorktree), false);
  assert.equal(isProjectCodexThreadAtExpectedCwd({ cwd: "C:/git/web/other" }, projectRoot, "C:/git/web/other"), false);
  assert.equal(isProjectCodexThreadAtExpectedCwd(
    { cwd: "c:\\git\\web\\workbench\\.workbench\\worktrees\\convex-lab" },
    projectRoot,
    linkedWorktree,
  ), true);
});

test("native turn adaptation converts old steer state while preserving explicit state", () => {
  for (const status of ["pending", "failed", "interrupted", "sent"] as const) {
    const legacy = {
      clientId: null, content: [], id: `workbench:steer-history:${status}:thread:request`, type: "userMessage" as const,
    };
    const turn: Turn = { id: "turn", clientTurnId: null, rootTurnId: null, items: [legacy], itemsView: "full", status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null };
    assert.deepEqual(getWorkbenchInputState(toThreadTurn(turn).items[0]!), { kind: "steer", status });
    turn.items = [withWorkbenchInputState(legacy, { kind: "steer", status: "sent" })];
    assert.deepEqual(getWorkbenchInputState(toThreadTurn(turn).items[0]!), { kind: "steer", status: "sent" });
  }
});

test("native adaptation rejects file-backed media without exposing its references", () => {
  const reference = "private-provider-file-reference";
  const items: Turn["items"] = [
    { type: "userMessage", id: "input", clientId: null, content: [
      { type: "text", text: "retain this text", text_elements: [] },
      { type: "image", fileId: reference },
    ] },
    { type: "functionCallOutput", id: "output", name: "capture", namespace: null, output: [
      { type: "input_text", text: "retain this output" },
      { type: "input_image", file_id: reference },
    ] },
    { type: "userMessage", id: "audio-input", clientId: null, content: [{ type: "audio", fileId: reference }] },
    { type: "functionCallOutput", id: "audio-output", name: "record", namespace: null,
      output: [{ type: "input_audio", file_id: reference }] },
    { type: "imageGeneration", id: "generated", status: "completed", revisedPrompt: null,
      failure: null, generationId: null, fileId: reference },
  ];
  for (const item of items) {
    const turn: Turn = {
      id: "turn", clientTurnId: null, rootTurnId: null, items: [item], itemsView: "full", status: "completed",
      error: null, startedAt: null, completedAt: null, durationMs: null,
    };
    assert.throws(() => toThreadTurn(turn), error => (
      error instanceof Error && !error.message.includes(reference)
    ));
    assert.equal(turn.items[0], item);
  }
});

test("native partial answers adapt to Workbench's unknown message phase", () => {
  const message = (phase: "commentary" | "partial_answer" | "final_answer") => ({
    type: "agentMessage" as const, id: phase, text: phase, phase, memoryCitation: null, moderation: null, delivery: null, questions: null,
  });
  const turn: Turn = {
    id: "turn", clientTurnId: null, rootTurnId: null, itemsView: "full", status: "completed",
    error: null, startedAt: null, completedAt: null, durationMs: null,
    items: [message("commentary"), message("partial_answer"), message("final_answer")],
  };
  assert.deepEqual(toThreadTurn(turn).items.map(item => item.type === "agentMessage" ? item.phase : "other"),
    ["commentary", null, "final_answer"]);
});

test("native adaptation preserves supported media, surrounding content and detail", () => {
  const turn: Turn = {
    id: "turn", clientTurnId: null, rootTurnId: null, itemsView: "full", status: "completed",
    error: null, startedAt: 1, completedAt: 2, durationMs: 1000,
    items: [
      { type: "userMessage", id: "input", clientId: "client", content: [
        { type: "text", text: "look here", text_elements: [] },
        { type: "image", url: "data:image/png;base64,image", detail: "original" },
        { type: "localImage", path: "/image.png", detail: "high" },
        { type: "audio", url: "/audio.wav" },
        { type: "localAudio", path: "/local.wav" },
      ] },
      { type: "functionCallOutput", id: "output", name: "capture", namespace: null, output: [
        { type: "input_text", text: "captured context" },
        { type: "input_image", image_url: "/image.png", detail: "original" },
        { type: "input_audio", audio_url: "/audio.wav" },
      ] },
      { type: "imageGeneration", id: "generated", status: "completed", revisedPrompt: null,
        failure: null, generationId: null, result: "image-content" },
    ],
  };
  const adapted = toThreadTurn(turn);
  assert.deepEqual(adapted.items, turn.items);
  assert.equal(adapted.id, turn.id);
  assert.equal(adapted.durationMs, turn.durationMs);
});
