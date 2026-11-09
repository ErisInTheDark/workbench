/*
 * No exports. Tests protect proof card placement, mode switch dividers, hidden control transport, final row counting, conversation boundaries across CLI and MCP, hidden turn-end replies, dedicated CLI row visibility, and skill-presented call placement.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import SkillMcpMatcherRuntime from "workbench-shared/workbench/skills/SkillMcpMatcherRuntime";
import type { JsonValue, ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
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
  buildCommandSequenceRenderSegments, buildRenderableBlocks, getRenderableBlockItems, getRenderableBlockKey, groupIncomingAgentMessageRuns,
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

test("context rollover capture removes its retired execute wrapper even when the wrapper fails", () => {
  const wrapper: ThreadItem = {
    type: "dynamicToolCall", id: "execute", namespace: "opencode",
    tool: "execute", toolCallGroupId: "execute", arguments: { code: "opaque code" }, status: "failed",
    success: false, contentItems: [{ type: "inputText", text: "interrupted" }], durationMs: 1,
  };
  const child = { ...mcp("child", "thread_compact", {}), toolCallGroupId: "execute" };
  const compaction = {
    id: "compaction", type: "contextCompaction", status: "completed",
  } as const satisfies ThreadItem;
  assert.deepEqual(
    buildRenderableBlocks([wrapper, compaction, child]).flatMap(getRenderableBlockItems).map(item => item.id),
    ["compaction"],
  );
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
function mcpWait(id: string, names: string[], status: "completed" | "inProgress" = "completed"): ThreadItem {
  return { ...mcp(id, "subagent_wait", { names }), status } as ThreadItem;
}
function mcpMessage(id: string, name: string, message = id): ThreadItem {
  return mcp(id, "message", { message, name });
}
function cliMessage(id: string, name: string, message = id): CommandItem {
  return command(id, `wb message --name ${name} --message ${message}`);
}
const blockShape = (block: ReturnType<typeof buildRenderableBlocks>[number]) => [
  block.kind === "agentMessageSequence" ? `agent:${block.state}` : block.kind,
  getRenderableBlockItems(block).map(item => item.id),
];

test("settled MCP waits ping-ponging with delivered messages fold into one exchange naming every target once", () => {
  const blocks = buildRenderableBlocks([
    mcpWait("w1", ["Rose", "Iris"]), note("m1", "Daisy"), mcpWait("w2", ["Rose", "Iris", "Daisy"]), note("m2", "Iris"),
    mcpWait("w3", ["rose", "Iris", "Daisy"]), note("m3", "Rose"),
    user("boundary"),
    mcpWait("lone", ["Rose"]), note("lone-reply", "Rose"), mcpWait("live", ["Rose"], "inProgress"),
  ]);
  assert.deepEqual(blocks.map(blockShape), [
    ["subagentCoordination", ["w1", "m1", "w2", "m2", "w3", "m3"]],
    ["item", ["boundary"]],
    ["subagentCoordination", ["lone", "lone-reply", "live"]],
  ]);
  const coordination = blocks[0]!;
  assert.ok(coordination.kind === "subagentCoordination");
  const exchange = coordination.blocks[0]!;
  assert.ok(exchange.kind === "subagentWaitExchange");
  assert.deepEqual(exchange.targets.map(target => target.value), ["Rose", "Iris", "Daisy"]);
  assert.deepEqual(exchange.messages.map(item => item.id), ["m1", "m2", "m3"]);
});

test("settling a subagent after waiting on its reply completes one coordination, CLI or MCP", () => {
  assert.deepEqual(buildRenderableBlocks([
    mcpWait("wait", ["Burdock"]), note("reply", "Burdock"), mcp("settle", "subagent_settle", { names: ["Burdock"] }),
  ]).map(blockShape), [["subagentCoordination", ["wait", "reply", "settle"]]]);
  assert.deepEqual(buildRenderableBlocks([
    mcpWait("wait", ["Burdock"]), note("reply", "Burdock"), command("stop", "wb subagent stop --name Burdock"),
  ]).map(blockShape), [["subagentCoordination", ["wait", "reply", "stop"]]]);
});

test("a coordination-only proof between a settle and the next wait stays inside the coordination; a mixed filing splits it", () => {
  const filing = (id: string, proofs: Record<string, string>) => mcpWithOutput(id, "thread_state", { proofs }, "Recorded.\ncoordination: complete.\n");
  const lanes = { "coordination.lanes": "2 ds41f of 8", "coordination.refill": "started Posy" };
  const around = (proof: ThreadItem, settle: ThreadItem = mcp("settle", "subagent_settle", { names: ["Burdock"] })) => buildRenderableBlocks([
    mcpWait("wait", ["Burdock"]), note("reply", "Burdock"), settle, proof, mcpWait("next", ["Posy"]),
  ]).map(block => block.kind);
  assert.deepEqual(around(filing("lanes", lanes)), ["subagentCoordination"]);
  assert.deepEqual(around(filing("lanes", lanes), command("settle", "wb subagent settle --name Burdock")), ["subagentCoordination"], "beside a CLI settle row too");
  assert.deepEqual(around(filing("mixed", { ...lanes, "plan.result": "a" })), ["subagentCoordination", "commandSequence", "item"]);
});

test("CLI waits fold only from blocks that are nothing but waits, and held messages never join an exchange", () => {
  const cliWait = (id: string, names: string[]) => command(id, `wb subagent wait ${names.map(name => `--name ${name}`).join(" ")}`);
  const folded = buildRenderableBlocks([cliWait("c1", ["Rose"]), note("m1", "Rose"), cliWait("c2", ["Rose", "Iris"]), note("m2", "Iris")]);
  assert.deepEqual(folded.map(blockShape), [["subagentCoordination", ["c1", "m1", "c2", "m2"]]]);

  const apart = buildRenderableBlocks([
    cliWait("mixed", ["Rose"]), command("pwd"), note("m1", "Rose"), cliWait("after", ["Rose"]), note("m2", "Rose"),
  ]);
  assert.deepEqual(apart.map(blockShape), [
    ["commandSequence", ["mixed", "pwd"]], ["subagentCoordination", ["m1", "after", "m2"]],
  ]);

  const held = buildRenderableBlocks([mcpWait("w1", ["Rose"]), note("held", "Rose", "pending"), mcpWait("w2", ["Rose"])]);
  assert.deepEqual(held.map(blockShape), [["subagentWaitExchange", ["w1", "w2"]], ["agent:held", ["held"]]]);
});

test("two-way messaging gets priority over existing wait exchanges and absorbs a final live wait", () => {
  const blocks = buildRenderableBlocks([
    mcpMessage("outgoing-fern", "Fern"),
    mcpWait("w1", ["Iris", "Rose", "Daisy", "Fern", "Poppy"]),
    note("incoming-iris", "Iris"),
    mcpWait("w2", ["Iris", "Rose", "Daisy", "Fern", "Poppy"]),
    note("incoming-rose", "Rose"),
    mcpMessage("outgoing-iris", "Iris"),
    mcpWait("live", ["Iris", "Rose"], "inProgress"),
  ]);

  assert.deepEqual(blocks.map(blockShape), [[
    "subagentCoordination",
    ["outgoing-fern", "w1", "incoming-iris", "w2", "incoming-rose", "outgoing-iris", "live"],
  ]]);
  const coordination = blocks[0]!;
  assert.ok(coordination.kind === "subagentCoordination");
  assert.deepEqual(coordination.blocks.map(blockShape), [
    ["item", ["outgoing-fern"]],
    ["subagentWaitExchange", ["w1", "incoming-iris", "w2", "incoming-rose"]],
    ["item", ["outgoing-iris"]],
    ["item", ["live"]],
  ]);
});

test("three one-way coordination items fold while shorter and held-message runs keep their render paths", () => {
  const oneWay = buildRenderableBlocks([
    mcpMessage("outgoing", "Iris"), mcpWait("wait", ["Iris"]), mcpMessage("outgoing-again", "Iris"),
  ]);
  assert.deepEqual(oneWay.map(blockShape), [[
    "subagentCoordination", ["outgoing", "wait", "outgoing-again"],
  ]]);
  assert.deepEqual(buildRenderableBlocks([
    mcpMessage("outgoing", "Iris"), mcpWait("wait", ["Iris"]),
  ]).map(blockShape), [
    ["item", ["outgoing"]], ["item", ["wait"]],
  ]);

  const held = buildRenderableBlocks([
    mcpMessage("outgoing", "Iris"), note("held", "Iris", "pending"), mcpWait("wait", ["Iris"]),
  ]);
  assert.deepEqual(held.map(blockShape), [
    ["item", ["outgoing"]], ["item", ["wait"]], ["agent:held", ["held"]],
  ]);
});

test("read-only CLI and MCP queue checks count toward coordination while queue joins do not", () => {
  const cases = [
    [
      mcp("queue-one", "subagent_queue", { queue: "machine" }),
      mcp("queue-two", "subagent_queue", { queue: "machine" }),
      mcp("queue-three", "subagent_queue", { queue: "machine" }),
    ],
    [
      command("queue-one", "wb subagent queue machine"),
      command("queue-two", "wb subagent queue machine"),
      command("queue-three", "wb subagent queue machine"),
    ],
  ];
  for (const items of cases) {
    assert.deepEqual(buildRenderableBlocks(items).map(blockShape), [[
      "subagentCoordination", ["queue-one", "queue-two", "queue-three"],
    ]]);
  }

  const joins = buildRenderableBlocks([
    mcp("join-one", "subagent_queue", { description: "tests", queue: "machine" }),
    mcp("join-two", "subagent_queue", { description: "tests", queue: "machine" }),
    mcp("join-three", "subagent_queue", { description: "tests", queue: "machine" }),
  ]);
  assert.deepEqual(joins.map(blockShape), [[
    "commandSequence", ["join-one", "join-two", "join-three"],
  ]]);
});

test("subagent claim transfers join adjacent coordination runs without absorbing ordinary arc actions", () => {
  const release = { ...mcp("release", "git_arc_release", { paths: ["src/one.ts"], toSubagent: "Iris" }), server: "wbex" };
  const adopt = { ...mcp("adopt", "git_arc_adopt", { name: "Iris", paths: ["src/two.ts"] }), server: "wbex" };
  const status = { ...mcp("status", "git_arc_status", {}), server: "wbex" };
  const blocks = buildRenderableBlocks([
    mcpMessage("message", "Iris"), release, adopt, status,
  ]);

  assert.deepEqual(blocks.map(blockShape), [
    ["subagentCoordination", ["message", "release", "adopt"]],
    ["item", ["status"]],
  ]);
});

test("CLI message and wait sequences qualify without reviving failed outgoing messages", () => {
  const coordinated = buildRenderableBlocks([
    cliMessage("outgoing", "Iris"),
    command("wait", "wb subagent wait --name Iris"),
    note("incoming", "Iris"),
  ]);
  assert.deepEqual(coordinated.map(blockShape), [[
    "subagentCoordination", ["outgoing", "wait", "incoming"],
  ]]);

  const failed = { ...cliMessage("failed", "Iris"), exitCode: 1, status: "failed" as const };
  assert.deepEqual(buildRenderableBlocks([failed, note("incoming", "Iris")]).map(blockShape), [
    ["commandSequence", ["failed"]], ["agent:delivered", ["incoming"]],
  ]);
  assert.deepEqual(buildRenderableBlocks([
    mcp("missing-message", "message", { name: "Iris" }),
    note("incoming", "Iris"),
  ]).map(blockShape), [
    ["item", ["missing-message"]], ["agent:delivered", ["incoming"]],
  ]);
});

test("one sender's messages in one delivery state share a bubble even when another sender interleaves", () => {
  const runs = groupIncomingAgentMessageRuns([
    note("d1", "Daisy"), note("i1", "Iris"), note("i2", "Iris"), note("d2", "Daisy"),
    note("i-held", "Iris", "failed"), note("d-held", "Daisy", "failed"), note("i-held-2", "Iris", "failed"), note("i-pending", "Iris", "pending"),
  ]);
  assert.deepEqual(runs.map(run => [run.deliveryState, run.items.map(item => item.id)]), [
    [null, ["d1", "d2"]], [null, ["i1", "i2"]], ["unsent", ["i-held", "i-held-2"]], ["unsent", ["d-held"]], ["pending", ["i-pending"]],
  ]);
  assert.deepEqual(runs[1]!.messages.map(message => message.message), ["i1", "i2"]);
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
  assert.deepEqual(outOfView.map(item => [item.id, item.type, item.command, item.cwd, item.shellWait?.shellItemId]), [
    ["wait-recorded", "commandExecution", "pnpm lint", "C:/repo", "elsewhere"],
    ["wait-live", "commandExecution", "pnpm test", "C:/project", "running"],
    ["wait-old", "mcpToolCall", undefined, undefined, undefined],
  ], "a wait with no evidence of its command stays an ordinary wb step");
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

test("successful subagent creation contributes to a qualifying coordination run", () => {
  const create = mcp("create", "subagent_create", {
    message: "inspect the renderer",
    name: "luna",
    profileId: "profile",
    title: "Inspect renderer",
    userVisibleSimpleVersion: "Asked luna to inspect the renderer.",
  });
  const blocks = buildRenderableBlocks([
    create,
    mcp("wait-one", "subagent_wait", { names: ["luna"] }),
    mcp("wait-two", "subagent_wait", { names: ["luna"] }),
  ]);

  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "subagentCoordination");
  assert.deepEqual(blocks[0] && getRenderableBlockItems(blocks[0]).map(item => item.id), [
    "create",
    "wait-one",
    "wait-two",
  ]);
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
