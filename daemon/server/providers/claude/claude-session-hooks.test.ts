/* No production exports. Tests protect the bridge's Claude session policy: commentary hint delivery, refusing questionnaires with unseen context, the Edit/Write claim gate behind its batch wait, mode-denied native reads, large reads kept short past the compaction notice, and tool batches built from session output. */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import type { HookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import ClaudeCommentaryNudge, { CLAUDE_COMMENTARY_HINT, CLAUDE_QUESTIONNAIRE_CONTEXT_HINT } from "./ClaudeCommentaryNudge";
import { WorkbenchAgentMcpRequestRegistry, type WorkbenchAgentBatchTurn } from "../../agent/workbench-agent-mcp-request-registry";
import type { WorkbenchFileClaimCheckResult } from "../../lib/workbench/file-claim-check";
import { claudeToolBatchCalls, claudeToolResults, createClaudeSessionHandlers, type ClaudeSessionPolicyOptions } from "./claude-session-hooks";
import type { ClaudeSessionHookStep } from "./ClaudeSessionHost";

const cwd = path.resolve("/repo");
const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const allowed: WorkbenchFileClaimCheckResult = { allowed: true, pendingProposals: [], uncoveredPaths: [] };
const base = { session_id: "session", transcript_path: "", cwd };

function policy(overrides: Partial<ClaudeSessionPolicyOptions> & { batchTurn?: WorkbenchAgentBatchTurn } = {}) {
  const commentary = new ClaudeCommentaryNudge();
  const denied: string[] = [];
  const checked: string[][] = [];
  const asked: string[] = [];
  let ended = 0;
  const { batchTurn = "ready", ...rest } = overrides;
  const handlers = createClaudeSessionHandlers({
    turn: scope => scope === "scope" ? { cwd, threadId, turnId, commentary } : null,
    checkFileClaims: async ({ paths }) => { checked.push(paths); return allowed; },
    recordNativeToolDenial: (_turn, toolUseId) => { denied.push(toolUseId); },
    readModeToolDenial: async ({ toolName }) => { asked.push(toolName); return null; },
    keepsResults: () => false,
    toolBatch: {
      awaitBatchTurn: async () => batchTurn,
      declareToolBatch: () => undefined, settleToolUse: () => undefined, endToolBatch: () => { ended += 1; },
    },
    ...rest,
  });
  /** Runs a hook to its answer, performing any wait step as the host would. */
  const hook = async (input: object, scope = "scope") => {
    const signal = new AbortController().signal;
    let step: ClaudeSessionHookStep = await handlers.hook(scope, { ...base, ...input } as HookInput, { toolUseId: "tool-1", signal });
    if ("wait" in step) {
      const value = await step.wait;
      step = await handlers.hook(scope, { ...base, ...input } as HookInput, { toolUseId: "tool-1", signal, waited: { value } });
    }
    assert.ok("output" in step);
    return step.output as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } };
  };
  return { handlers, hook, commentary, denied, checked, asked, ended: () => ended };
}

const edit = (toolInput: object, tool = "Edit") => ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, tool_use_id: "tool-1" });
const decision = (output: { hookSpecificOutput?: { permissionDecision?: string } }) => output.hookSpecificOutput?.permissionDecision;
const text = (words: string) => ({
  type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: words }, { type: "tool_use", id: "t", name: "Read", input: {} }] },
}) as unknown as SDKMessage;

test("plain assistant text the session showed reaches Claude as hint context after its tool batch and at a prose stop", async () => {
  const f = policy();
  const batch = () => f.hook({ hook_event_name: "PostToolBatch", tool_calls: [] });
  const stop = (last: string) => f.hook({ hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: last });
  assert.deepEqual(await batch(), {});
  f.handlers.observe("scope", text("Checking."));
  assert.equal((await batch()).hookSpecificOutput?.additionalContext, CLAUDE_COMMENTARY_HINT);
  assert.deepEqual(await stop("<wb:end />"), {});
  assert.equal((await stop("Done.")).hookSpecificOutput?.additionalContext, CLAUDE_COMMENTARY_HINT);
  assert.equal(f.ended(), 2, "each finished batch ends");
});

const ask = (f: ReturnType<typeof policy>) => f.hook({ hook_event_name: "PreToolUse", tool_name: "mcp__wb__request_user_input", tool_input: {}, tool_use_id: "tool-1" });
const blocks = (...content: object[]) => ({ type: "assistant", parent_tool_use_id: null, message: { id: "msg", content } }) as unknown as SDKMessage;
const call = (name: string, id = "t") => ({ type: "tool_use", id, name, input: {} });

test("a questionnaire is refused only while the text introducing it went unseen", async () => {
  const f = policy();
  assert.equal(decision(await ask(f)), undefined, "a questionnaire after no plain text goes through");
  f.handlers.observe("scope", blocks({ type: "text", text: "Here is the plan." }, call("mcp__wb__request_user_input", "tool-1")));
  const refused = await ask(f);
  assert.equal(decision(refused), "deny");
  assert.equal(refused.hookSpecificOutput?.permissionDecisionReason, CLAUDE_QUESTIONNAIRE_CONTEXT_HINT);
  assert.equal(decision(await ask(f)), undefined, "asking again goes through");
  assert.equal(f.commentary.afterToolBatch(), null, "the refusal already said why, so the batch adds no second hint");
});

test("a questionnaire whose batch messages the user after the plain text goes through, and the text still earns its hint", async () => {
  const f = policy();
  f.handlers.observe("scope", blocks(
    { type: "text", text: "Sending the note and its ask." }, call("mcp__wb__message_user"), call("mcp__wb__request_user_input", "tool-1"),
  ));
  assert.equal(decision(await ask(f)), undefined);
  assert.equal(f.commentary.afterToolBatch(), CLAUDE_COMMENTARY_HINT);
});

test("a session this generation holds no turn for gets no decision and changes nothing", async () => {
  const f = policy();
  f.handlers.observe("other", text("Elsewhere."));
  assert.deepEqual(await f.hook(edit({ file_path: "a.ts" }), "other"), {});
  assert.deepEqual([f.checked, f.ended(), f.commentary.afterToolBatch()], [[], 0, null]);
});

test("a claimed path passes without a decision, resolved against the turn's cwd", async () => {
  const f = policy();
  assert.equal(decision(await f.hook(edit({ file_path: "src/a.ts" }))), undefined);
  assert.deepEqual(f.checked, [[path.resolve(cwd, "src/a.ts")]]);
  assert.deepEqual(f.denied, []);
});

test("an unclaimed path is denied and reported for transcript presentation", async () => {
  const target = path.resolve(cwd, "b.ts");
  const f = policy({ checkFileClaims: async () => ({ allowed: false, pendingProposals: [], uncoveredPaths: [target] }) });
  assert.equal(decision(await f.hook(edit({ file_path: target }, "Write"))), "deny");
  assert.deepEqual(f.denied, ["tool-1"]);
});

test("an edit whose batch turn was skipped or interrupted is denied without a claim check", async () => {
  for (const batchTurn of ["skipped", "interrupted"] as const) {
    const f = policy({ batchTurn });
    assert.equal(decision(await f.hook(edit({ file_path: "a.ts" }))), "deny");
    assert.deepEqual(f.checked, []);
  }
});

test("an edit waits for its batch turn as a step, before any claim check", async () => {
  const f = policy();
  const step = await f.handlers.hook("scope", { ...base, ...edit({ file_path: "a.ts" }) } as HookInput, { toolUseId: "tool-1", signal: new AbortController().signal });
  assert.ok("wait" in step);
  assert.equal(await step.wait, "ready");
  assert.deepEqual(f.checked, []);
});

test("a message's calls become its batch and their streamed results settle it, so an edit after a failed edit still runs", async () => {
  const toolBatch = new WorkbenchAgentMcpRequestRegistry();
  const f = policy({ toolBatch });
  f.handlers.observe("scope", { type: "assistant", parent_tool_use_id: null, message: { id: "msg", content: [
    { type: "tool_use", id: "edit-1", name: "Edit", input: { file_path: "a.ts" } },
    { type: "tool_use", id: "tool-1", name: "Edit", input: { file_path: "a.ts" } },
  ] } } as unknown as SDKMessage);
  // A rejected input fails before any hook runs; only its result block reports it.
  f.handlers.observe("scope", { type: "user", parent_tool_use_id: null, message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "edit-1", is_error: true, content: "String to replace not found in file." },
  ] } } as unknown as SDKMessage);
  assert.equal(decision(await f.hook(edit({ file_path: "a.ts" }))), undefined);
  assert.deepEqual(f.checked, [[path.resolve(cwd, "a.ts")]]);
  f.handlers.observe("scope", { type: "result" } as unknown as SDKMessage);
  assert.equal(await toolBatch.awaitBatchTurn("tool-1", new AbortController().signal, "Edit", 0), "ready", "the finished batch holds nothing");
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
  const f = policy({ checkFileClaims: async () => ({ allowed: false, pendingProposals: [{ paths: [target], proposalId: "p1" }], uncoveredPaths: [] }) });
  assert.equal(decision(await f.hook(edit({ file_path: target }))), "deny");
  assert.deepEqual(f.denied, []);
});

test("claim check failures and unreadable paths deny rather than letting the edit through", async context => {
  context.mock.method(console, "error", () => undefined);
  const failed = policy({ checkFileClaims: async () => { throw new Error("git unavailable"); } });
  assert.equal(decision(await failed.hook(edit({ file_path: "c.ts" }))), "deny");
  assert.deepEqual(failed.denied, [], "a broken check is not a claim denial");
  const missing = policy();
  assert.equal(decision(await missing.hook(edit({ path: "opencode-shape.ts" }))), "deny");
  assert.deepEqual(missing.checked, []);
});

test("native Read follows the mode's read denial, and a failed mode check denies", async context => {
  context.mock.method(console, "error", () => undefined);
  const read = async (readModeToolDenial: () => Promise<string | null>) => {
    const asked: string[] = [];
    const f = policy({ readModeToolDenial: async ({ toolName }) => { asked.push(toolName); return await readModeToolDenial(); } });
    const output = await f.hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a.ts" }, tool_use_id: "tool-1" });
    return { asked, decision: decision(output) };
  };
  assert.deepEqual(await read(async () => "Review mode denies read."), { asked: ["read"], decision: "deny" });
  assert.deepEqual(await read(async () => null), { asked: ["read"], decision: undefined });
  assert.equal((await read(async () => { throw new Error("offline"); })).decision, "deny");
});

test("a large Read is kept short only while its thread is past the compaction notice, and a failure keeps the original", async context => {
  context.mock.method(console, "error", () => undefined);
  const content = Array.from({ length: 4_000 }, (_, index) => `const value${index} = compute(${index}, "padding text here");`).join("\n");
  const response = { type: "text", file: { filePath: "a.ts", content, numLines: 4_000, startLine: 1, totalLines: 4_000 } };
  const read = (tool = "Read") => ({ hook_event_name: "PostToolUse", tool_name: tool, tool_input: {}, tool_response: response, tool_use_id: "tool-1" });
  type Kept = { hookSpecificOutput?: { updatedToolOutput?: { file: { numLines: number } }; additionalContext?: string } };
  assert.deepEqual(await policy().hook(read()), {}, "before the notice reads arrive whole");
  const kept = policy({ keepsResults: id => id === threadId });
  const output = await kept.hook(read()) as Kept;
  assert.ok((output.hookSpecificOutput?.updatedToolOutput?.file.numLines ?? 4_000) < 4_000);
  assert.match(output.hookSpecificOutput?.additionalContext ?? "", /offset and limit/u);
  assert.deepEqual(await kept.hook(read("Edit")), {}, "only Read results are rewritten");
  const broken = policy({ keepsResults: () => { throw new Error("offline"); } });
  assert.deepEqual(await broken.hook(read()), {});
});

test("tools that merely resemble Edit or Write are not judged", async () => {
  const f = policy({ checkFileClaims: async () => ({ allowed: false, pendingProposals: [], uncoveredPaths: [] }) });
  assert.equal(decision(await f.hook(edit({ notebook_path: "a.ipynb" }, "NotebookEdit"))), undefined);
  assert.deepEqual(f.checked, []);
});
