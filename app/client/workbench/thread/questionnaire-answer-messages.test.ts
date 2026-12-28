/*
 * No production exports. Tests protect finding the attachments of the message that delivers a questionnaire answer, which is another
 * item than the answer card: the steer delivering a live answer's attachments, or the continuation message the answer opens.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { questionnaireAttachmentsClientId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { collectAnswerMessages } from "./questionnaire-answer-messages.ts";

const text = (value: string): UserInput => ({ type: "text", text: value, text_elements: [] });
const image = (name: string): UserInput => ({ type: "image", url: `data:image/png;base64,${name}` });
const message = (id: string, clientId: string | null, content: UserInput[]): ThreadItem => ({ type: "userMessage", id, clientId, content });

test("a live answer's attachment steer files its attachments under the answer's request key", () => {
  const found = collectAnswerMessages([
    message("steer", questionnaireAttachmentsClientId("workbench-mcp:ask"), [image("a"), text("note"), image("b")]),
  ]);
  assert.deepEqual(found.get("workbench-mcp:ask")?.attachments, [image("a"), image("b")]);
});

test("a continuation opened by the answer carries the answer's attachments ahead of later steers'", () => {
  const found = collectAnswerMessages([
    message("continuation", "workbench-mcp:ask", [text("<answer>"), image("a"), text("steer #[attach:2]"), image("b")]),
  ]);
  assert.deepEqual(found.get("workbench-mcp:ask")?.attachments, [image("a"), image("b")]);
});

test("messages without attachments or a client id name no answer", () => {
  const found = collectAnswerMessages([
    message("plain", "steer-id", [text("hi")]), message("answer", "workbench-mcp:background", [text("<answer>")]),
    message("anonymous", null, [image("a")]),
  ]);
  assert.equal(found.size, 0);
});
