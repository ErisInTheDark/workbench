/*
 * No exports. Tests protect proof card placement, mode switch dividers, hidden control transport, final row counting, conversation boundaries across CLI and MCP, hidden turn-end replies, dedicated CLI row visibility, and skill-presented call placement.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import SkillMcpMatcherRuntime from "workbench-shared/workbench/skills/SkillMcpMatcherRuntime";
import type { JsonValue, ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { withWorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import { createAgentScreenshotSteerText } from "workbench-shared/workbench/thread/thread-steer-markers";
import { createWorkbenchAgentMessageOutput, createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import { createWorkbenchActivatedSkillsInput } from "workbench-shared/workbench/thread/thread-activated-skills";
import {
  createWorkbenchQuestionnaireResponseInput,
  createWorkbenchThreadRecoveryInput,
  createWorkbenchUnfinishedTurnInput,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import {
  buildCommandSequenceRenderSegments, buildRenderableBlocks, getRenderableBlockItems, groupIncomingAgentMessageRuns,
  reuseRenderableBlocks, hasSameBlockTimeline, isHiddenCommandExecution, type CommandItem,
} from "./thread-render-blocks";
import { foldCardBlocks } from "./thread-card-folds";

function command(id: string, text = "pwd"): CommandItem {
  return { id, type: "commandExecution", command: text, commandActions: [], cwd: "C:/repo", durationMs: 1,
    exitCode: 0, aggregatedOutput: "", pluginId: null, processId: null, scriptPath: null, source: "agent", status: "completed" };
}
function mcp(
  id: string,
  tool: string,
  args: Extract<ThreadItem, { type: "mcpToolCall" }>["arguments"],
): Extract<ThreadItem, { type: "mcpToolCall" }> {
  return { id, type: "mcpToolCall", server: "wb", tool, arguments: args, status: "completed", result: null,
    error: null, durationMs: 1, appContext: null, pluginId: null, readOnlyHint: null };
}
function mcpWithOutput(
  id: string,
  tool: string,
  args: Extract<ThreadItem, { type: "mcpToolCall" }>["arguments"],
  output: string,
): Extract<ThreadItem, { type: "mcpToolCall" }> {
  return {
    ...mcp(id, tool, args),
    result: { _meta: null, content: [{ text: output, type: "text" }], structuredContent: null },
  };
}
function user(id: string): Extract<ThreadItem, { type: "userMessage" }> {
  return { clientId: null, content: [{ text: id, text_elements: [], type: "text" }], id, type: "userMessage" };
}
function steer(id: string, status: "pending" | "sent" | "failed" | "interrupted") {
  return withWorkbenchInputState(user(id), { kind: "steer", status });
}

test("filings still owing items draw as rows until one completes every checklist, which carries them in its card", () => {
  const proof = (id: string, feedback: string, args: JsonValue = { proofs: { "plan.result": id } }) => (
    mcpWithOutput(id, "proof_of_work", args, `Recorded.\n${feedback}\n`)
  );
  const partial = (id: string) => proof(id, "plan: 1/3 resolved. Missing: plan.failure, plan.verify. File or defer them.");
  const running = { ...partial("running"), result: null, status: "inProgress" as const };
  const cards = (items: ThreadItem[]) => buildRenderableBlocks(items, { proofOfWorkFamilies: new Set(["recovery"]) })
    .flatMap(block => block.kind === "proofOfWork" ? [[block.earlier.map(item => item.id), block.items[0].id]] : []);
  const rows = (items: ThreadItem[]) => buildRenderableBlocks(items, { proofOfWorkFamilies: new Set(["recovery"]) })
    .filter(block => block.kind === "commandSequence").flatMap(block => getRenderableBlockItems(block).map(item => item.id));

  const loop = [partial("a"), command("work"), partial("b"), proof("c", "plan: complete.\nquality: complete."), partial("d"), proof("e", "quality: complete.")];
  assert.deepEqual(cards(loop), [[["a", "b"], "c"], [["d"], "e"]], "each card holds only the incomplete filings since the previous card");
  assert.deepEqual(rows(loop), ["a", "work", "b", "d"]);
  assert.deepEqual(cards([running]), [], "a running filing has no verdict yet");
  assert.deepEqual(cards([{ ...partial("expired"), result: null }]), [[[], "expired"]], "an expired result keeps its card");
  const hidden = proof("hidden", "recovery: 1/6 resolved. Missing: recovery.x. File or defer them.", { proofs: { "recovery.user_said": "x" } });
  assert.deepEqual(buildRenderableBlocks([hidden], { proofOfWorkFamilies: new Set(["recovery"]) }), [], "hidden-only filings never draw");
});

test("a successful mode switch draws as its own divider block, a refused one as a row", () => {
  const entered = mcpWithOutput("entered", "mode_set", { mode: "Brief" }, "Entered Brief.\n");
  const refused = { ...mcpWithOutput("refused", "mode_set", { mode: "Review" }, "Not entered Review."), status: "failed" as const };
  const blocks = buildRenderableBlocks([entered, refused]);
  assert.deepEqual(blocks.map(block => block.kind === "modeSwitch" ? `mode:${block.mode}` : block.kind), ["mode:Brief", "commandSequence"]);
});

test("thread_state mode lines carry the turn's earlier filings; refused calls draw nothing, other calls draw rows", () => {
  const state = (id: string, args: JsonValue, status: "completed" | "failed" = "completed") => ({ ...mcpWithOutput(id, "thread_state", args, "ok"), status });
  const proofs = state("proofs", { proofs: { "plan.result": "a" } });
  const refused = state("refused", { notApplicable: ["plan.verify"], mode: "Brief" }, "failed");
  const read = state("read", {});
  const brief = state("brief", { mode: "Brief", title: "Plan it" });
  const blocks = buildRenderableBlocks([proofs, refused, read, brief, state("after", { proofs: { "review.coverage": "b" } })]);
  assert.deepEqual(
    blocks.map(block => block.kind === "modeSwitch"
      ? `mode:${block.mode}:${block.earlier.map(item => item.id).join("+")}`
      : getRenderableBlockItems(block).map(item => item.id).join("+")),
    ["proofs+read", "mode:Brief:proofs+refused", "after"],
  );
});

test("transcript-hidden screenshots create no block, so the work around them stays together", () => {
  const image = { type: "image" as const, url: "/api/transcript-assets/thread/shot.png" };
  const screenshotSteer = (id: string, hidden: boolean): ThreadItem => ({
    clientId: null, content: [{ text: createAgentScreenshotSteerText({ hidden }), text_elements: [], type: "text" }, image],
    id, type: "userMessage",
  });
  const screenshotOutput: ThreadItem = {
    id: "shot-output", name: "screenshot", namespace: "workbench", type: "functionCallOutput",
    output: [{ text: createAgentScreenshotSteerText({ hidden: true }), type: "input_text" }, { image_url: image.url, type: "input_image" }],
  } as ThreadItem;
  const kinds = (items: ThreadItem[]) => buildRenderableBlocks(items).map(block => block.kind);
  assert.deepEqual(kinds([command("one"), screenshotSteer("hidden", true), command("two")]), ["commandSequence"]);
  assert.deepEqual(kinds([command("one"), screenshotOutput, command("two")]), ["commandSequence"]);
  assert.deepEqual(kinds([command("one"), screenshotSteer("shown", false), command("two")]), ["commandSequence", "item", "commandSequence"]);
});

test("calls a failed batch never started create no block, while real failures still show", () => {
  const notice = "Skipped: an earlier call in this batch failed. Read its result, then call this again if it still applies.";
  const failedMcp = (id: string, text: string): ThreadItem => ({
    ...mcpWithOutput(id, "message", { message: "hi", name: "Daisy" }, text), status: "failed",
  });
  const claudeEdit: Extract<ThreadItem, { type: "dynamicToolCall" }> = {
    id: "edit", type: "dynamicToolCall", namespace: "claude", tool: "Edit", arguments: { file_path: "a.ts", old_string: "a", new_string: "b" },
    status: "failed", contentItems: [{ type: "inputText", text: notice }], success: false, durationMs: null,
  };
  const blocks = (middle: ThreadItem) => buildRenderableBlocks([command("one"), middle, command("two")]);
  const shows = (middle: ThreadItem) => blocks(middle).flatMap(getRenderableBlockItems).some(item => item.id === middle.id);
  assert.deepEqual(blocks(failedMcp("skipped", notice)).map(block => block.kind), ["commandSequence"]);
  assert.deepEqual(blocks({ ...mcp("rg", "rg", { args: ["x"] }), status: "failed", error: { message: notice } }).map(block => block.kind), ["commandSequence"]);
  assert.equal(shows({ ...claudeEdit, contentItems: [{ type: "inputText", text: `Hook denied: ${notice}` }] }), false);
  assert.equal(shows(failedMcp("real", "Thread not found.")), true);
  assert.equal(shows(mcpWithOutput("printed", "rg", { args: ["Skipped"] }, notice)), true);
});

test("hidden Workbench transport creates no render block without hiding ordinary tag mentions", () => {
  const activated = createWorkbenchActivatedSkillsInput('<skill filename="example">Follow the workflow.</skill>');
  const questionnaireResponse = createWorkbenchQuestionnaireResponseInput({
    answers: { route: { answers: ["/auto"] } },
  });
  const transport: Extract<ThreadItem, { type: "userMessage" }> = {
    clientId: null,
    content: [...questionnaireResponse, activated],
    id: "questionnaire-skill",
    type: "userMessage",
  };

  assert.deepEqual(buildRenderableBlocks([transport]), []);
  assert.deepEqual(buildRenderableBlocks([{ ...transport, content: [] }]), []);
  for (const [id, content] of [
    ["resume", createWorkbenchThreadRecoveryInput()],
    ["unfinished", createWorkbenchUnfinishedTurnInput()],
  ] as const) {
    assert.deepEqual(buildRenderableBlocks([{ ...transport, content, id }]), [], id);
  }
  assert.deepEqual(
    buildRenderableBlocks([{ ...transport, content: [...transport.content, { text: "visible", text_elements: [], type: "text" }] }])
      .flatMap(getRenderableBlockItems)
      .map(({ id }) => id),
    [transport.id],
  );
  const mention = user("show `<wb:resume />` literally");
  assert.deepEqual(buildRenderableBlocks([mention]).flatMap(getRenderableBlockItems).map(({ id }) => id), [mention.id]);
});

test("delivered answer steers are the agent's copy, drawing only words typed beside them; background ones show until delivered", () => {
  const answerSteer = (id: string, content: UserInput[], status: "pending" | "failed" | "sent") => withWorkbenchInputState(
    { clientId: null, content, id, type: "userMessage" as const }, { kind: "steer", status },
  );
  const background = createWorkbenchQuestionnaireResponseInput(
    { answers: { seal: { answers: ["yes"] } } },
    { questionnaire: 3, questions: [{ id: "seal", question: "Seal it?" }], context: null },
  );
  const reaction = createWorkbenchQuestionnaireResponseInput(
    { answers: { call: { answers: ["up"] } } },
    { questionnaire: 1, questions: [{ id: "call", question: "Right call?", reaction: true }], context: null },
  );
  const blocking = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["/auto"] } } });
  const typed = [...background, { type: "text" as const, text: "also this", text_elements: [] }];
  const drawn = (status: "pending" | "failed" | "sent") => buildRenderableBlocks([
    answerSteer("background", background, status), answerSteer("reaction", reaction, status),
    answerSteer("blocking", blocking, status), answerSteer("typed", typed, status),
  ]).flatMap(getRenderableBlockItems).map(({ id }) => id);
  assert.deepEqual(drawn("sent"), ["typed"]);
  assert.deepEqual(drawn("pending"), ["background", "reaction", "typed"], "a blocking answer never waits as a steer");
  assert.deepEqual(drawn("failed"), ["background", "reaction", "typed"], "an undelivered one offers resend and dismiss");
});

test("native file attempts share file sequences without merging identities or crossing narrative", () => {
  const edit = (id: string): Extract<ThreadItem, { type: "dynamicToolCall" }> => ({
    id, type: "dynamicToolCall", namespace: "opencode", tool: "edit",
    arguments: { path: "same.ts" }, status: "inProgress", success: null, contentItems: null, durationMs: null,
  });
  const blocks = buildRenderableBlocks([
    edit("first"), { ...edit("placeholder"), arguments: {} }, edit("second"),
    user("boundary"), edit("hidden"), edit("third"),
  ], { dynamicToolCallIds: new Set(["hidden"]) });
  assert.deepEqual(blocks.map(block => block.kind === "item" ? block.item.id : block.items.map(item => item.id)),
    [["first", "second"], "boundary", ["third"]]);
  assert.equal(blocks[0]?.kind, "fileChangeSequence");
});

test("adjacent Claude Edit and Write calls group into one file sequence like other providers", () => {
  const claude = (id: string, tool: string): ThreadItem => ({
    id, type: "dynamicToolCall", namespace: "claude", tool, arguments: { file_path: `${id}.ts` },
    status: "completed", success: true, contentItems: null, durationMs: 1,
  });
  const emptyThought: ThreadItem = { id: "thought", type: "reasoning", summary: [], content: [""] };
  const blocks = buildRenderableBlocks([
    claude("write", "Write"), emptyThought, claude("edit", "Edit"), claude("read", "Read"), claude("later", "Edit"),
  ]);
  assert.deepEqual(blocks.map(block => [block.kind, getRenderableBlockItems(block).map(item => item.id)]), [
    ["fileChangeSequence", ["write", "edit"]], ["commandSequence", ["read"]], ["fileChangeSequence", ["later"]],
  ]);
});

test("provider-native read, search, and list calls join adjacent commands", () => {
  const native = (id: string, namespace: string, tool: string, args: Record<string, string>): ThreadItem => ({
    id, type: "dynamicToolCall", namespace, tool, arguments: args,
    status: "completed", success: true, contentItems: null, durationMs: 1,
  });
  const blocks = buildRenderableBlocks([
    command("one"),
    native("claude-read", "claude", "Read", { file_path: "src/a.ts" }),
    native("opencode-read", "opencode", "read", { path: "src/b.ts" }),
    native("mystery", "acme", "frobnicate", {}),
    command("two"),
  ]);
  assert.deepEqual(blocks.map(block => [block.kind, getRenderableBlockItems(block).map(item => item.id)]), [
    ["commandSequence", ["one", "claude-read", "opencode-read"]],
    ["item", ["mystery"]],
    ["commandSequence", ["two"]],
  ]);
});

test("captured children compact only their exact execute wrapper without deleting its evidence", () => {
  const wrapper = (id: string): ThreadItem => ({ type: "dynamicToolCall", id, namespace: "opencode",
    tool: "execute", toolCallGroupId: id, arguments: { code: "opaque code" }, status: "failed",
    success: false, contentItems: [{ type: "inputText", text: "wrapper failure" }], durationMs: 1 });
  const child = { ...mcp("child", "task_get", {}), toolCallGroupId: "parent-a" };
  const blocks = buildRenderableBlocks([wrapper("parent-a"), wrapper("parent-b"), child]);
  const a = blocks.find(block => block.kind === "item" && block.item.id === "parent-a");
  const b = blocks.find(block => block.kind === "item" && block.item.id === "parent-b");
  assert.ok(a?.kind === "item" && "hasCapturedChildren" in a && a.hasCapturedChildren);
  assert.ok(b?.kind === "item" && !("hasCapturedChildren" in b && b.hasCapturedChildren));
  assert.deepEqual(a.item, wrapper("parent-a"));
});

test("adjacent textual steers group only while their exact state matches", () => {
  const blocks = buildRenderableBlocks([
    steer("sent-a", "sent"),
    steer("sent-b", "sent"),
    steer("pending-a", "pending"),
    steer("pending-b", "pending"),
    steer("failed", "failed"),
    steer("interrupted", "interrupted"),
  ]);

  assert.deepEqual(blocks.map((block) => (
    block.kind === "userMessageSequence"
      ? { ids: block.items.map(({ id }) => id), kind: block.kind }
      : block.kind === "item"
        ? { id: block.item.id, kind: block.kind }
        : { ids: block.items.map(({ id }) => id), kind: block.kind }
  )), [
    { ids: ["sent-a", "sent-b"], kind: "userMessageSequence" },
    { ids: ["pending-a", "pending-b"], kind: "userMessageSequence" },
    { id: "failed", kind: "item" },
    { id: "interrupted", kind: "item" },
  ]);
});

test("incoming agent messages group while adjacent and held ones sit directly above held user steers", () => {
  const sender = { message: "note", senderName: "luna", senderThreadId: "child" };
  const incoming = (id: string, status?: "pending" | "failed") => {
    const item = { ...user(id), content: [{ text: createWorkbenchAgentMessageText(sender), text_elements: [], type: "text" as const }] };
    return status ? withWorkbenchInputState(item, { kind: "steer", status }) : item;
  };
  const native: ThreadItem = { ...createWorkbenchAgentMessageOutput(sender), id: "native", type: "functionCallOutput" };
  const blocks = buildRenderableBlocks([
    incoming("a"), native, mcp("boundary", "task_get", {}), incoming("b"),
    incoming("held-pending", "pending"), steer("mine", "pending"), incoming("held-failed", "failed"), incoming("c"),
  ]);
  assert.deepEqual(blocks.map(block => [
    block.kind === "agentMessageSequence" ? `agent:${block.state}` : block.kind,
    getRenderableBlockItems(block).map(item => item.id),
  ]), [
    ["agent:delivered", ["a", "native"]],
    ["commandSequence", ["boundary"]],
    ["agent:delivered", ["b"]],
    ["agent:held", ["held-pending", "held-failed"]],
    ["item", ["mine"]],
    ["agent:delivered", ["c"]],
  ]);
  assert.deepEqual(buildRenderableBlocks([incoming("only", "pending")]).map(block => block.kind), ["agentMessageSequence"]);
});

function note(id: string, senderName: string, status?: "pending" | "failed") {
  const item = { ...user(id), content: [{
    text: createWorkbenchAgentMessageText({ message: id, senderName, senderThreadId: senderName.toLowerCase() }),
    text_elements: [], type: "text" as const,
  }] };
  return status ? withWorkbenchInputState(item, { kind: "steer", status }) : item;
}

test("one sender's messages in one delivery state share a bubble even when another sender interleaves", () => {
  const runs = groupIncomingAgentMessageRuns([
    note("d1", "Daisy"), note("i1", "Iris"), note("i2", "Iris"), note("d2", "Daisy"),
    note("i-held", "Iris", "failed"), note("d-held", "Daisy", "failed"), note("i-held-2", "Iris", "failed"), note("i-pending", "Iris", "pending"),
  ]);
  assert.deepEqual(runs.map(run => [run.deliveryState, run.items.map(item => item.id)]), [
    [null, ["d1", "d2"]], [null, ["i1", "i2"]], ["unsent", ["i-held", "i-held-2"]], ["unsent", ["d-held"]], ["pending", ["i-pending"]],
  ]);
  assert.deepEqual(runs[1].messages.map(message => message.message), ["i1", "i2"]);
});

test("ordinary messages and non-message items remain steer grouping boundaries", () => {
  const blocks = buildRenderableBlocks([
    steer("before", "sent"),
    user("initial"),
    steer("after-a", "sent"),
    command("boundary"),
    steer("after-b", "sent"),
  ]);

  assert.deepEqual(blocks.map((block) => (
    block.kind === "userMessageSequence"
      ? block.items.map(({ id }) => id)
      : block.kind === "item" ? block.item.id : block.items.map(({ id }) => id)
  )), ["before", "initial", "after-a", ["boundary"], "after-b"]);
});

test("failed CLI task status calls keep their dedicated route and failure output", () => {
  for (const status of ["completed", "blocked"]) {
    const item = {
      ...command("rejected", `wb task ${status}`), exitCode: 1,
      aggregatedOutput: "Unsettled child mimi must be settled first.",
    };
    const segments = buildCommandSequenceRenderSegments({ items: [item] });
    assert.equal(segments.length, 1);
    assert.equal(segments[0]?.kind, "threadStatus");
    assert.ok(segments[0] && "item" in segments[0]);
    assert.equal(segments[0].item, item);
  }
});

test("already-matching task title sets stay in canonical items but leave no render block", () => {
  const rendered = buildRenderableBlocks([
    command("before"),
    { ...command("cli-noop", 'wb task set --title "same"'), aggregatedOutput: "Task title already matches\n" },
    mcpWithOutput("mcp-noop", "task_set", { title: "same" }, "Task title already matches\n"),
    command("after"),
    command("cli-change", 'wb task set --title "changed"'),
    mcpWithOutput("mcp-change", "task_set", { title: "changed" }, "Task title set: changed\n"),
  ]);

  assert.deepEqual(rendered.flatMap(getRenderableBlockItems).map(item => item.id), [
    "before", "after", "cli-change", "mcp-change",
  ]);
});

test("a shell wait renders as a copy of the yielded shell it collects, with the wait's own outcome", () => {
  const shell = { ...mcp("shell-1", "shell", { command: "pnpm build", yield_ms: 5_000 }), status: "inProgress" as const };
  const collected = {
    ...mcp("wait-1", "shell_wait", { shellId: "shell-1" }),
    result: { _meta: null, content: [], structuredContent: { cwd: "C:/repo", exitCode: 2, shell: "pwsh", stderr: "", stdout: "boom" } },
  };
  const waitEnded = (id: string, kind: string) => ({
    ...mcp(id, "shell_wait", { shellId: "shell-1", timeoutMs: 1_000 }),
    result: { _meta: null, content: [], structuredContent: { kind, version: 1 } },
  });
  // Both hand control back while the shell runs on, which is the shell yielding again.
  const [block, ...rest] = buildRenderableBlocks([shell, waitEnded("wait-2", "timedOut"), waitEnded("wait-3", "interruptedBySteer"), collected]);
  assert.equal(rest.length, 0);
  const [running, ...waits] = block ? getRenderableBlockItems(block) as CommandItem[] : [];
  assert.equal(running?.yieldMs, 5_000);
  assert.equal(running?.yielded, undefined, "a running shell's yield is live evidence, not a guess from its row");
  assert.deepEqual(
    waits.map(item => [item.id, item.type, item.command, item.exitCode, item.aggregatedOutput, item.shellWait]),
    [
      ["wait-2", "commandExecution", "pnpm build", null, "", { ended: "yielded", shellItemId: "shell-1" }],
      ["wait-3", "commandExecution", "pnpm build", null, "", { ended: "yielded", shellItemId: "shell-1" }],
      ["wait-1", "commandExecution", "pnpm build", 2, "boom", { ended: "collected", shellItemId: "shell-1" }],
    ],
  );
  const finishedShell = (id: string, structuredContent: JsonValue, status: "completed" | "failed") => ({
    ...mcp(id, "shell", { command: "pnpm build", yield_ms: 5_000 }), status,
    result: { _meta: null, content: [{ type: "text", text: "Stopped when its turn ended." }], structuredContent },
  });
  const finished = buildRenderableBlocks([
    finishedShell("done", { cwd: "C:/repo", exitCode: 0, shell: "pwsh", shellId: "done", stderr: "", stdout: "" }, "completed"),
    finishedShell("stopped", { shellId: "stopped" }, "failed"),
    finishedShell("quick", { cwd: "C:/repo", exitCode: 0, shell: "pwsh", stderr: "", stdout: "" }, "completed"),
  ]).flatMap(getRenderableBlockItems) as CommandItem[];
  assert.deepEqual(finished.map(item => [item.id, item.type, item.yielded]), [
    ["done", "commandExecution", true], ["stopped", "commandExecution", true], ["quick", "commandExecution", undefined],
  ], "a finished row says it yielded only when the daemon recorded its shell id");
  // A wait whose shell row is out of view still names it: from its own row once finished, from live state while waiting.
  const recorded = {
    ...mcp("wait-recorded", "shell_wait", { shellId: "elsewhere" }),
    result: { _meta: null, content: [], structuredContent: { cwd: "C:/repo", exitCode: 0, shell: "pwsh", stderr: "", stdout: "ok", command: "pnpm lint" } },
  };
  const live = { ...mcp("wait-live", "shell_wait", { shellId: "running" }), status: "inProgress" as const };
  const unnamed = mcp("wait-old", "shell_wait", { shellId: "gone" });
  const outOfView = buildRenderableBlocks([recorded, live, unnamed], {}, "C:/project", new Map([["running", "pnpm test"]]))
    .flatMap(getRenderableBlockItems) as CommandItem[];
  assert.deepEqual(outOfView.map(item => [item.id, item.type, item.command, item.cwd, item.shellWait]), [
    ["wait-recorded", "commandExecution", "pnpm lint", "C:/repo", { ended: "collected", shellItemId: "elsewhere" }],
    ["wait-live", "commandExecution", "pnpm test", "C:/project", { ended: null, shellItemId: "running" }],
    ["wait-old", "commandExecution", "", "C:/project", { ended: null, shellItemId: "gone", unnamed: true }],
  ], "a wait with no evidence of its command still draws as a wait, unnamed");
});

test("a wait on a yielded call that is no shell draws nothing beside that call's own row", () => {
  const call = { ...mcp("call-1", "mcp_call", { server: "browser", tool: "navigate", yield_ms: 1_000 }), status: "inProgress" as const };
  const wait = { ...mcp("wait-1", "shell_wait", { shellId: "call-1" }), status: "inProgress" as const };
  const ids = buildRenderableBlocks([call, wait]).flatMap(getRenderableBlockItems).map(item => item.id);
  assert.deepEqual(ids, ["call-1"]);
});

test("consecutive non-final agent messages share one commentary block until another row intervenes", () => {
  const reply = (id: string, phase: Extract<ThreadItem, { type: "agentMessage" }>["phase"]): ThreadItem => ({
    type: "agentMessage", id, text: id, phase, memoryCitation: null, delivery: null, questions: null,
  });
  const blocks = buildRenderableBlocks([
    reply("a", "commentary"), reply("b", null), command("run"), reply("c", "commentary"), reply("final", "final_answer"),
  ]);
  assert.deepEqual(blocks.map(block => [block.kind, getRenderableBlockItems(block).map(item => item.id)]), [
    ["agentCommentarySequence", ["a", "b"]],
    ["commandSequence", ["run"]],
    ["agentCommentarySequence", ["c"]],
    ["item", ["final"]],
  ]);
});

test("completed user file messages join commentary as the Markdown the user read; unfinished ones stay calls", () => {
  const shown = (id: string, tool: string, args: JsonValue, status: "completed" | "inProgress" = "completed") => ({
    ...mcp(id, tool, args), status,
    result: status === "completed" ? { _meta: null, content: [{ text: "Delivered 2 lines to the user.", type: "text" as const }], structuredContent: { markdown: `${id}\nreport` } } : null,
  });
  const reply: ThreadItem = { type: "agentMessage", id: "note", text: "note", phase: "commentary", memoryCitation: null, delivery: null, questions: null };
  const items: ThreadItem[] = [
    reply,
    shown("direct", "message_user_file", { messageFile: "report.md" }),
    shown("deferred", "mcp_call", { server: "wb", tool: "message_user_file", arguments: { messageFile: "report.md" } }),
    shown("running", "message_user_file", { messageFile: "report.md" }, "inProgress"),
  ];
  const blocks = buildRenderableBlocks(items);

  assert.equal(blocks[0]?.kind, "agentCommentarySequence");
  assert.deepEqual(getRenderableBlockItems(blocks[0]).map(item => item.type === "agentMessage" ? item.text : null), [
    "note", "direct\nreport", "deferred\nreport",
  ]);
  assert.notEqual(blocks.at(-1)?.kind, "agentCommentarySequence");
  assert.equal(getRenderableBlockItems(buildRenderableBlocks(items)[0])[1], getRenderableBlockItems(blocks[0])[1], "rebuilds keep each message's identity");
});

test("every CLI command with a dedicated renderer stays visible", () => {
  for (const command of [
    ...["start", "end", "read", "snapshot", "screenshot"].map(action => `wb vis ${action} mockups/chart.tsx`),
    "wb git arc wait --ref abc123", "wb git arc start", "wb subagent wait --name Lumi",
    "wb task completed", 'wb task set --title "new"', "wb thread recall",
    "wb todo --required -- fix it", "wb todo remove -- 3",
  ]) {
    assert.equal(isHiddenCommandExecution(command), false, command);
  }
});

test("native plan items are excluded from render blocks", () => {
  const plan: ThreadItem = { type: "plan", id: "native-plan", text: "unsupported" };
  assert.deepEqual(buildRenderableBlocks([plan]), []);
});

test("new transcript items retain unrelated blocks but invalidate an extended group or replaced item", () => {
  const first = command("first");
  const second = user("second");
  const previous = buildRenderableBlocks([first, second]);
  const appended = reuseRenderableBlocks(previous, buildRenderableBlocks([first, second, user("third")]));
  assert.equal(appended[0], previous[0]);
  assert.equal(appended[1], previous[1]);

  const extended = reuseRenderableBlocks(previous, buildRenderableBlocks([first, command("next"), second]));
  assert.notEqual(extended[0], previous[0]);
  assert.equal(extended[1], previous[1]);

  const replaced = reuseRenderableBlocks(previous, buildRenderableBlocks([{ ...first, status: "failed" }, second]));
  assert.notEqual(replaced[0], previous[0]);
  assert.equal(replaced[1], previous[1]);
});

test("turn-end marker replies stay hidden in every message phase without hiding ordinary replies", () => {
  const reply = (id: string, text: string, phase: Extract<ThreadItem, { type: "agentMessage" }>["phase"]): ThreadItem => ({
    type: "agentMessage", id, text, phase, memoryCitation: null, delivery: null, questions: null,
  });
  for (const phase of ["final_answer", "commentary", null] as const) {
    const blocks = buildRenderableBlocks([reply("answer", "done\n<wb:end />", phase), reply("end", "\n<wb:end />\n", phase)]);
    assert.deepEqual(blocks.flatMap(getRenderableBlockItems).map(item => item.id), ["answer"]);
  }
});

test("calls a skill presents become steps, stitched same-family cards or nothing, and stay ordinary without its matchers", async () => {
  const code = `var __wbSkillMcpMatchers = { default: [call => {
    if (call.server !== "azure-devops") return null;
    const verb = ["Running", "Ran"];
    const { action } = call.arguments;
    if (action === "list") return { verb };
    if (action === "queue") return { verb, display: { card: "builds" } };
    if (action === "release") return { verb, display: { card: "releases", open: true } };
    if (action === "secret") return { verb, display: "hidden" };
    return null;
  }] };`;
  const runtime = new SkillMcpMatcherRuntime(await newQuickJSWASMModuleFromVariant(variant), [{
    code, revision: createHash("sha256").update(code).digest("hex"), skillName: "devops", skillPath: "/skills/devops/SKILL.md",
  }]);
  try {
    const call = (id: string, action: string) => ({ ...mcp(id, "pipelines_build", { action }), server: "azure-devops" });
    const items = [
      call("list", "list"), call("queue-1", "queue"),
      mcp("queue-2", "mcp_call", { server: "azure-devops", tool: "pipelines_build", arguments: { action: "queue" } }),
      call("secret", "secret"), call("release", "release"), command("pwd"),
    ];
    const shape = (blocks: ReturnType<typeof buildRenderableBlocks>) => blocks.map(block => [
      block.kind, getRenderableBlockItems(block).map(item => item.id),
    ]);
    const placed = buildRenderableBlocks(items, {}, ".", undefined, { skillMcpMatchers: runtime });
    assert.deepEqual(shape(placed), [
      ["commandSequence", ["list"]],
      ["skillMcpCard", ["queue-1"]], ["skillMcpCard", ["queue-2"]], ["skillMcpCard", ["release"]],
      ["commandSequence", ["pwd"]],
    ]);
    assert.deepEqual(shape(foldCardBlocks(placed)), [
      ["commandSequence", ["list"]],
      ["cardSequence", ["queue-1", "queue-2"]], ["skillMcpCard", ["release"]],
      ["commandSequence", ["pwd"]],
    ]);
    assert.deepEqual(shape(buildRenderableBlocks(items)).map(([kind]) => kind), ["item", "item", "commandSequence", "item", "item", "commandSequence"]);
  } finally {
    runtime.dispose();
  }
});

test("block timing changes only when one of its own item observations changes", () => {
  const [block] = buildRenderableBlocks([command("first")]);
  assert.ok(block);
  const first = { itemId: "first", startedAt: 1, firstSeenAt: 1, lastSeenAt: 2, completedAt: 2 };
  const other = { itemId: "other", startedAt: 3, firstSeenAt: 3, lastSeenAt: 4, completedAt: 4 };
  assert.equal(hasSameBlockTimeline(block, [first], [first, other]), true);
  assert.equal(hasSameBlockTimeline(block, [first], [{ ...first, completedAt: 5 }, other]), false);
});

test("an arc call stays its own card, and a row that also ran other commands joins the run as well", () => {
  const arcOnly = command("arc-only", "wb git arc held");
  const mixed = { ...command("mixed", "wb git arc held > out/probe.json; (Get-Item out/probe.json).Length"), shell: "pwsh" as const };
  const shape = (segments: ReturnType<typeof buildCommandSequenceRenderSegments>) => segments.map(segment => (
    "items" in segment ? [segment.kind, segment.items.map(({ id }) => id)] : "item" in segment ? [segment.kind, segment.item.id] : [segment.kind]
  ));
  assert.deepEqual(shape(buildCommandSequenceRenderSegments({ items: [arcOnly] })), [["gitArc", "arc-only"]]);
  assert.deepEqual(shape(buildCommandSequenceRenderSegments({ items: [mixed, command("after")] })), [
    ["gitArc", "mixed"], ["commands", ["mixed", "after"]],
  ]);
});
