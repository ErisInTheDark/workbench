/*
 * No exports. Protect which settled tool and reasoning bodies may leave delivery and that projection marks them for hydration.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyTranscriptSnapshotRows,
  type WorkbenchTranscriptSnapshot,
} from "../database/transcript/workbench-transcript-contract.ts";
import { WORKBENCH_QUESTIONNAIRE_TOOL_NAME } from "../thread/thread-questionnaire-history.ts";
import {
  deferWorkbenchTranscriptBodies,
  TRANSCRIPT_DEFERRED_OUTPUT_CHARS,
  TRANSCRIPT_REASONING_PREVIEW_CHARS,
} from "./workbench-transcript-deferred-bodies.ts";
import { projectWorkbenchTranscript } from "./workbench-transcript-projection.ts";

type Callable = { kind: "dynamic"; tool: string } | { kind: "mcp"; server: string; tool: string };

const CALLABLES: readonly Callable[] = [
  { kind: "dynamic", tool: "Read" },
  { kind: "dynamic", tool: WORKBENCH_QUESTIONNAIRE_TOOL_NAME },
  { kind: "mcp", server: "wb", tool: "transcript_read" },
  { kind: "mcp", server: "wb", tool: "shell" },
  { kind: "mcp", server: "github", tool: "search" },
];

const LARGE_OUTPUT = "x".repeat(TRANSCRIPT_DEFERRED_OUTPUT_CHARS + 1);

function toolSnapshot(
  callable: Callable,
  { output = LARGE_OUTPUT, state = "completed" }: { output?: string; state?: "completed" | "failed" | "inProgress" } = {},
): WorkbenchTranscriptSnapshot {
  const rows = emptyTranscriptSnapshotRows();
  const publicId = "4d29f440-0770-471a-8c55-b672c8181cf0";
  rows.threadItems.push({
    created_at: 1, id: 1, item_position: 0, public_id: publicId, thread_id: "thread", turn_id: "turn", type: "operation", updated_at: 1,
  });
  rows.itemIdentities.push({ id: publicId, thread_id: "thread" });
  rows.threadItemOperations.push({ item_id: 1, item_type: "operation", source_kind: "tool", source_revision: 1 });
  rows.threadOperationToolSources.push({
    duration_ms: 5, item_id: 1, item_type: "operation", source_kind: "tool", source_revision: 1,
    state, tool_kind: "callable", tool_name: callable.tool,
  });
  rows.threadOperationCallableToolSources.push({
    app_action_name: null, app_connector_id: null, app_link_id: null, app_name: null, app_resource_uri: null,
    arguments_json: "{\"path\":\"a.ts\"}", callable_kind: callable.kind, error_text: null, item_id: 1,
    legacy_resource_uri: null, namespace: null, plugin_id: null, provider_metadata_json: null, read_only_hint: null,
    server_name: callable.kind === "mcp" ? callable.server : null, source_revision: 1, state,
    success: callable.kind === "dynamic" ? 1 : null, tool_call_group_id: null, tool_kind: "callable", tool_name: callable.tool,
  });
  if (callable.kind === "dynamic") {
    rows.threadCallableDynamicContent.push({
      callable_kind: "dynamic", content_index: 0, content_kind: "inputText", item_id: 1, source_revision: 1, text: output, url: null,
    });
  } else {
    rows.threadCallableMcpResults.push({
      callable_kind: "mcp", item_id: 1, meta_json: null, source_revision: 1, structured_content_json: "{\"exitCode\":0}",
    });
    rows.threadCallableMcpResultContent.push({
      content_index: 0, content_kind: "text", item_id: 1, opaque_json: null, source_revision: 1, text: output,
    });
  }
  return {
    hasPreviousTurns: false,
    loadedTurnIds: ["turn"],
    rows,
    thread: {
      activity_at: 1, archived: 0, created_at: 1, id: "thread", identity_origin: "workbench", next_turn_index: 1, pinned: 0,
      project_id: "project", project_root: "C:/project", snoozed: 0, title: "Thread", transcript_content_version: 1, updated_at: 1,
    },
    turns: [{
      created_at: 1, duration_ms: 1, ended_at: 2, harness_id: "claude", id: "turn", identity_origin: "workbench",
      native_location: "C:/project", native_thread_id: "thread", native_turn_id: "turn", started_at: 1, state: "completed",
      thread_id: "thread", turn_index: 0,
    }],
  };
}

function reasoningSnapshot(
  sections: string[],
  { reasoning = "completed", turn = "completed" }: { reasoning?: "completed" | "streaming"; turn?: "completed" | "inProgress" } = {},
): WorkbenchTranscriptSnapshot {
  const snapshot = toolSnapshot({ kind: "dynamic", tool: "Read" });
  const rows = emptyTranscriptSnapshotRows();
  const publicId = "5e3a0551-1881-482b-9d6d-c783292d1a10";
  rows.threadItems.push({
    created_at: 1, id: 1, item_position: 0, public_id: publicId, thread_id: "thread", turn_id: "turn", type: "reasoning", updated_at: 1,
  });
  rows.itemIdentities.push({ id: publicId, thread_id: "thread" });
  rows.threadItemReasoning.push({ item_id: 1, item_type: "reasoning", state: reasoning });
  rows.threadReasoningSections.push(...sections.map((text, section_index) => ({ item_id: 1, section_index, text })));
  return { ...snapshot, rows, turns: [{ ...snapshot.turns[0]!, ended_at: null, state: turn }] };
}

function project(snapshot: WorkbenchTranscriptSnapshot) {
  const projected = projectWorkbenchTranscript(snapshot);
  assert.ok(projected.success, JSON.stringify("issues" in projected ? projected.issues : null));
  return projected.data.turns[0]!.items[0]!;
}

test("settled tool output over the size limit leaves delivery for every tool kind, keeping arguments and structured results", () => {
  for (const callable of CALLABLES) {
    const source = toolSnapshot(callable);
    const deferred = deferWorkbenchTranscriptBodies(source);
    assert.deepEqual(deferred.deferredItemBodies, [{ itemId: 1 }], callable.tool);
    assert.ok(JSON.stringify(deferred).length < TRANSCRIPT_DEFERRED_OUTPUT_CHARS, callable.tool);
    const summary = project(deferred);
    assert.ok(summary.type === "dynamicToolCall" || summary.type === "mcpToolCall", callable.tool);
    assert.equal(summary.bodyDeferred, true, callable.tool);
    assert.deepEqual(summary.arguments, { path: "a.ts" }, "summaries keep their arguments");
    if (summary.type === "mcpToolCall") assert.deepEqual(summary.result?.structuredContent, { exitCode: 0 });
    const hydrated = project(source);
    assert.ok(hydrated.type === "dynamicToolCall" || hydrated.type === "mcpToolCall");
    assert.equal(hydrated.bodyDeferred, undefined);
  }
});

test("small, failed and running tool output stays eager for every tool kind", () => {
  for (const callable of CALLABLES) {
    for (const source of [
      toolSnapshot(callable, { output: "small output" }),
      toolSnapshot(callable, { state: "failed" }),
      toolSnapshot(callable, { state: "inProgress" }),
    ]) assert.equal(deferWorkbenchTranscriptBodies(source), source, callable.tool);
  }
});

test("slimming keeps facts that belong to no delivered item", () => {
  const source = toolSnapshot({ kind: "mcp", server: "wb", tool: "transcript_read" });
  const outcome = { itemId: "approval-without-item", outcome: "approved", resolvedAt: 3, threadId: "thread", turnId: "turn" } as const;
  const deferred = deferWorkbenchTranscriptBodies({
    ...source,
    approvalOutcomes: [outcome],
    expiredTurnPayloads: [{ expiredAt: 4, turnId: "turn" }],
  });
  assert.deepEqual(deferred.approvalOutcomes, [outcome]);
  assert.deepEqual(deferred.expiredTurnPayloads, [{ expiredAt: 4, turnId: "turn" }]);
  assert.equal(deferred.rows.threadCallableMcpResultContent.length, 0);
});

test("already deferred bodies stay deferred when slimmed again", () => {
  const once = deferWorkbenchTranscriptBodies(toolSnapshot({ kind: "dynamic", tool: "Read" }));
  assert.deepEqual(deferWorkbenchTranscriptBodies(once).deferredItemBodies, [{ itemId: 1 }]);
});

test("settled long reasoning ships previews that keep every step titled and openable until its full text returns", () => {
  const long = `**Tracing the cache**\n${"the cache key differs between the writer and the reader. ".repeat(20)}`;
  const longTitle = "x".repeat(TRANSCRIPT_REASONING_PREVIEW_CHARS * 2);
  const source = reasoningSnapshot([long, "**Short step**\nshort body", longTitle]);
  const summary = project(deferWorkbenchTranscriptBodies(source));
  assert.ok(summary.type === "reasoning");
  assert.equal(summary.bodyDeferred, true);
  assert.equal(summary.summary.length, 3, "every step stays a step");
  assert.ok(summary.summary[0]!.startsWith("**Tracing the cache**\nthe cache key differs"), "a cut step keeps its title and opening");
  assert.ok(summary.summary[0]!.length < long.length);
  assert.equal(summary.summary[1], "**Short step**\nshort body", "short steps ship whole");
  assert.ok(summary.summary[2]!.split("\n").filter(line => line.trim()).length > 1, "a cut title still leaves a body to open onto");
  const hydrated = project(source);
  assert.ok(hydrated.type === "reasoning");
  assert.equal(hydrated.bodyDeferred, undefined);
  assert.deepEqual(hydrated.summary, [long, "**Short step**\nshort body", longTitle]);
});

test("reasoning the live status may still read, or with nothing to cut, stays whole", () => {
  const long = "thinking ".repeat(100);
  for (const source of [
    reasoningSnapshot([long], { reasoning: "streaming", turn: "inProgress" }),
    reasoningSnapshot([long], { turn: "inProgress" }),
    reasoningSnapshot(["**Short**\nbody"]),
  ]) assert.equal(deferWorkbenchTranscriptBodies(source), source);
});
