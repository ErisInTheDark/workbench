/*
 * No production exports. Tests protect native Workbench request identity, permanent questionnaire item identity when provider keys repeat
 * across turns, and that only settled questionnaire history counts as Workbench's own.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { ThreadItem } from "./workbench-thread-items.ts";
import { isSyntheticQuestionnaireHistoryItem } from "./thread-questionnaire-history.ts";
import { isWorkbenchMcpQuestionnaireRequestKey, resolveQuestionnaireHistoryItemId } from "./thread-questionnaire-identity.ts";

test("Workbench MCP questionnaire keys keep a strict native-response namespace", () => {
  assert.equal(isWorkbenchMcpQuestionnaireRequestKey("workbench-mcp:question"), true);
  assert.equal(isWorkbenchMcpQuestionnaireRequestKey("workbench-mcpish:question"), false);
  assert.equal(isWorkbenchMcpQuestionnaireRequestKey("provider-question"), false);
});

test("unfinished and failed questionnaire tool calls are never settled history", () => {
  for (const status of ["inProgress", "failed"] as const) {
    const item: ThreadItem = {
      type: "dynamicToolCall", id: "tool-call", namespace: null, tool: "workbench_request_user_input",
      arguments: {}, contentItems: null, status, success: status === "failed" ? false : null, durationMs: null,
    };
    assert.equal(isSyntheticQuestionnaireHistoryItem(item), false);
  }
});

test("questionnaire fallback identity includes the owning turn", () => {
  const entry = (turnId: string) => ({ itemId: null, requestKey: "reused-request-key", threadId: "thread", turnId });
  assert.notEqual(resolveQuestionnaireHistoryItemId(entry("older")), resolveQuestionnaireHistoryItemId(entry("newer")));
  assert.match(resolveQuestionnaireHistoryItemId(entry("older")), /:older:reused-request-key$/u);
});
