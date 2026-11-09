/* No production exports. Tests protect compact recall directive injection, commentary hint delivery, refusing questionnaires with unseen context, the Claude Edit/Write claim gate, mode-denied native reads, and tool batch failure skipping. */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import ClaudeCommentaryNudge, { CLAUDE_COMMENTARY_HINT, CLAUDE_QUESTIONNAIRE_CONTEXT_HINT } from "./ClaudeCommentaryNudge";
import { CLAUDE_COMPACTION_RECALL_CONTEXT } from "./claude-compaction-recall";
import type { WorkbenchAgentBatchTurn } from "../../agent/workbench-agent-mcp-request-registry";
import {
  claudeToolBatchCalls, claudeToolResults, createClaudeSessionHooks, type ClaudeFileClaimCheck, type ClaudeToolBatchPort,
} from "./claude-session-hooks";

const cwd = path.resolve("/repo");

function recordingBatch(turn: WorkbenchAgentBatchTurn = "ready") {
  let ended = 0;
  const batch: ClaudeToolBatchPort = { turn: async () => turn, end: () => { ended += 1; } };
  return { batch, ended: () => ended };
}

function run(check: ClaudeFileClaimCheck, toolInput: object, tool = "Edit", batch = recordingBatch()) {
  const denied: string[] = [];
  const checked: string[][] = [];
  const hooks = createClaudeSessionHooks({
    cwd, onDenied: id => denied.push(id), nudge: new ClaudeCommentaryNudge(), batch: batch.batch,
    check: async paths => { checked.push(paths); return check(paths); }, readModeToolDenial: async () => null,
  });
  const hook = hooks.PreToolUse.find(({ matcher }) => matcher === "Edit|Write")!.hooks[0]!;
  const output = hook({
    hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, tool_use_id: "tool-1",
    session_id: "session", transcript_path: "", cwd,
  } as never, "tool-1", { signal: new AbortController().signal });
  return output.then(result => ({ result, denied, checked }));
}

const decision = (result: unknown) =>
  (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;

test("plain assistant text reaches Claude as hint context after its tool batch and at a prose stop", async () => {
  const nudge = new ClaudeCommentaryNudge();
  const hooks = createClaudeSessionHooks({
    cwd, onDenied: () => undefined, nudge, batch: recordingBatch().batch,
    check: async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), readModeToolDenial: async () => null,
  });
  const base = { session_id: "session", transcript_path: "", cwd };
  const context = (result: unknown) =>
    (result as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } }).hookSpecificOutput;
  const batch = () => hooks.PostToolBatch[0]!.hooks[0]!(
    { ...base, hook_event_name: "PostToolBatch", tool_calls: [] } as never, undefined, { signal: new AbortController().signal });
  const stop = (text: string) => hooks.Stop[0]!.hooks[0]!(
    { ...base, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: text } as never,
    undefined, { signal: new AbortController().signal });

  assert.deepEqual(await batch(), {});
  nudge.observe({
    type: "assistant", parent_tool_use_id: null,
    message: { content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "t", name: "Read", input: {} }] },
  } as unknown as SDKMessage);
  assert.deepEqual(context(await batch()), { hookEventName: "PostToolBatch", additionalContext: CLAUDE_COMMENTARY_HINT });
  assert.deepEqual(await stop("<wb:end />"), {});
  assert.deepEqual(context(await stop("Done.")), { hookEventName: "Stop", additionalContext: CLAUDE_COMMENTARY_HINT });
});

test("a questionnaire is refused only while the text introducing it went unseen", async () => {
  const nudge = new ClaudeCommentaryNudge();
  const hooks = createClaudeSessionHooks({
    cwd, onDenied: () => undefined, nudge, batch: recordingBatch().batch,
    check: async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), readModeToolDenial: async () => null,
  });
  const hook = hooks.PreToolUse.find(({ matcher }) => matcher === "mcp__wb__request_user_input")!.hooks[0]!;
  const ask = () => hook({
    hook_event_name: "PreToolUse", tool_name: "mcp__wb__request_user_input", tool_input: {}, tool_use_id: "ask",
    session_id: "session", transcript_path: "", cwd,
  } as never, "ask", { signal: new AbortController().signal });
  const reason = (result: unknown) =>
    (result as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason;

  assert.equal(decision(await ask()), undefined, "a questionnaire after messaged context goes through");
  nudge.observe({
    type: "assistant", parent_tool_use_id: null,
    message: { content: [{ type: "text", text: "Here is the plan." }, { type: "tool_use", id: "ask", name: "mcp__wb__request_user_input", input: {} }] },
  } as unknown as SDKMessage);
  const refused = await ask();
  assert.equal(decision(refused), "deny");
  assert.equal(reason(refused), CLAUDE_QUESTIONNAIRE_CONTEXT_HINT);
  assert.equal(decision(await ask()), undefined, "asking again after resending goes through");
  assert.equal(nudge.afterToolBatch(), null, "the refusal already said why, so the batch adds no second hint");
});

test("only native compaction injects the recall directive", async () => {
  const hooks = createClaudeSessionHooks({
    cwd, onDenied: () => undefined, nudge: new ClaudeCommentaryNudge(), batch: recordingBatch().batch,
    check: async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), readModeToolDenial: async () => null,
  });
  const hook = hooks.SessionStart[0]!.hooks[0]!;

  const result = await hook({
    hook_event_name: "SessionStart", source: "compact",
    session_id: "session", transcript_path: "", cwd,
  } as never, undefined, { signal: new AbortController().signal });
  const output = result as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(output.hookSpecificOutput?.hookEventName, "SessionStart");
  assert.equal(output.hookSpecificOutput?.additionalContext, CLAUDE_COMPACTION_RECALL_CONTEXT);

  for (const source of ["startup", "resume", "clear", "fork"] as const) {
    assert.deepEqual(await hook({
      hook_event_name: "SessionStart", source,
      session_id: "session", transcript_path: "", cwd,
    } as never, undefined, { signal: new AbortController().signal }), {});
  }
});

test("a claimed path passes without a decision, resolved against the thread cwd", async () => {
  const { result, denied, checked } = await run(async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), { file_path: "src/a.ts" });
  assert.equal(decision(result), undefined);
  assert.deepEqual(checked, [[path.resolve(cwd, "src/a.ts")]]);
  assert.deepEqual(denied, []);
});

test("an unclaimed path is denied and reported for transcript presentation", async () => {
  const target = path.resolve(cwd, "b.ts");
  const { result, denied } = await run(async () => ({ allowed: false, pendingProposals: [], uncoveredPaths: [target] }), { file_path: target }, "Write");
  assert.equal(decision(result), "deny");
  assert.deepEqual(denied, ["tool-1"]);
});

test("an edit whose batch turn was skipped or interrupted is denied without a claim check", async () => {
  for (const turn of ["skipped", "interrupted"] as const) {
    const { result, checked } = await run(
      async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), { file_path: "a.ts" }, "Edit", recordingBatch(turn),
    );
    assert.equal(decision(result), "deny");
    assert.deepEqual(checked, []);
  }
});

test("a resolved batch ends", async () => {
  const batch = recordingBatch();
  const hooks = createClaudeSessionHooks({
    cwd, onDenied: () => undefined, nudge: new ClaudeCommentaryNudge(), batch: batch.batch,
    check: async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), readModeToolDenial: async () => null,
  });
  await hooks.PostToolBatch[0]!.hooks[0]!(
    { session_id: "session", transcript_path: "", cwd, hook_event_name: "PostToolBatch", tool_calls: [] } as never,
    undefined, { signal: new AbortController().signal });
  assert.equal(batch.ended(), 1);
});

test("a message's call ids keep their order with its native file edits marked, and every result block reports its call's outcome", () => {
  assert.deepEqual(claudeToolBatchCalls([
    { type: "text", text: "checking", citations: null },
    { type: "tool_use", id: "edit", name: "Edit", input: {} },
    { type: "tool_use", id: "build", name: "mcp__wb__shell", input: {} },
    { type: "tool_use", id: "write", name: "Write", input: {} },
  ] as never), { keys: ["edit", "build", "write"], fileEdits: ["edit", "write"] });
  assert.deepEqual(claudeToolResults([
    { type: "tool_result", tool_use_id: "edit", is_error: true, content: "String to replace not found in file." },
    { type: "tool_result", tool_use_id: "build", content: "ok" },
    { type: "text", text: "steer" },
  ] as never), [{ key: "edit", failed: true }, { key: "build", failed: false }]);
  assert.deepEqual(claudeToolResults("plain prompt"), []);
});

test("a pending proposal's file is denied without the unclaimed transcript marker", async () => {
  const target = path.resolve(cwd, "b.ts");
  const { result, denied } = await run(async () => ({
    allowed: false, pendingProposals: [{ paths: [target], proposalId: "p1" }], uncoveredPaths: [],
  }), { file_path: target });
  assert.equal(decision(result), "deny");
  assert.deepEqual(denied, []);
});

test("claim check failures and unreadable paths deny rather than letting the edit through", async context => {
  context.mock.method(console, "error", () => undefined);
  const failed = await run(async () => { throw new Error("git unavailable"); }, { file_path: "c.ts" });
  assert.equal(decision(failed.result), "deny");
  assert.deepEqual(failed.denied, [], "a broken check is not a claim denial");
  const missing = await run(async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }), { path: "opencode-shape.ts" });
  assert.equal(decision(missing.result), "deny");
  assert.deepEqual(missing.checked, []);
});

test("native Read follows the mode's read denial, and a failed mode check denies", async context => {
  context.mock.method(console, "error", () => undefined);
  const read = async (readModeToolDenial: (token: string) => Promise<string | null>) => {
    const asked: string[] = [];
    const hooks = createClaudeSessionHooks({
      cwd, onDenied: () => undefined, nudge: new ClaudeCommentaryNudge(), batch: recordingBatch().batch,
      check: async () => ({ allowed: true, pendingProposals: [], uncoveredPaths: [] }),
      readModeToolDenial: async token => { asked.push(token); return await readModeToolDenial(token); },
    });
    const hook = hooks.PreToolUse.find(({ matcher }) => matcher === "Read")!.hooks[0]!;
    const result = await hook({
      hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a.ts" }, tool_use_id: "tool-1",
      session_id: "session", transcript_path: "", cwd,
    } as never, "tool-1", { signal: new AbortController().signal });
    return { asked, decision: decision(result) };
  };
  assert.deepEqual(await read(async () => "Review mode denies read."), { asked: ["read"], decision: "deny" });
  assert.deepEqual(await read(async () => null), { asked: ["read"], decision: undefined });
  assert.equal((await read(async () => { throw new Error("offline"); })).decision, "deny");
});

test("tools that merely resemble Edit or Write are not judged", async () => {
  const { result, checked } = await run(async () => ({ allowed: false, pendingProposals: [], uncoveredPaths: [] }), { notebook_path: "a.ipynb" }, "NotebookEdit");
  assert.equal(decision(result), undefined);
  assert.deepEqual(checked, []);
});
