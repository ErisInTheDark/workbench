/*
 * No production exports. Regression wards protect what joins an activity run, what breaks one, and how its steps group.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { createAgentScreenshotSteerText } from "workbench-shared/workbench/thread/thread-steer-markers";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";

import {
  buildActivityRuns, getActivityRunPresentation, getActivitySegmentItems, getActivityStatusStep, getSettledActivitySegments,
} from "./thread-activity-runs";
import { buildRenderableBlocks, getRenderableBlockItems, type CommandItem, type ThreadRenderableBlock } from "./thread-render-blocks";

function command(id: string, text = "pwd"): CommandItem {
  return { id, type: "commandExecution", command: text, commandActions: [], cwd: "C:/repo", durationMs: 1,
    exitCode: 0, aggregatedOutput: "", pluginId: null, processId: null, scriptPath: null, source: "agent", status: "completed" };
}
function mcp(id: string, tool: string, args: Extract<ThreadItem, { type: "mcpToolCall" }>["arguments"]): Extract<ThreadItem, { type: "mcpToolCall" }> {
  return { id, type: "mcpToolCall", server: "wb", tool, arguments: args, status: "completed", result: null,
    error: null, durationMs: 1, appContext: null, pluginId: null, readOnlyHint: null };
}
function reasoning(id: string): ThreadItem {
  return { type: "reasoning", id, summary: [id], content: [] };
}
function edit(id: string, path: string): ThreadItem {
  return { id, type: "dynamicToolCall", namespace: "claude", tool: "Edit", arguments: { file_path: path },
    status: "completed", success: true, contentItems: null, durationMs: 1 };
}

/** OpenCode code mode: an `execute` wrapper whose wb calls are recorded as their own items in its call group. */
function codeWrapper(id: string, group: string, status: "completed" | "failed" = "completed"): ThreadItem {
  return { id, type: "dynamicToolCall", namespace: "opencode", tool: "execute", arguments: { code: "await tools.wb.shell({ command: 'pwd' })" },
    status, success: status === "completed", contentItems: null, durationMs: 1, toolCallGroupId: group };
}
function codeCall(id: string, group: string): ThreadItem {
  return {
    ...mcp(id, "shell", { command: "pwd", workdir: "C:/repo" }),
    result: { _meta: null, content: [], structuredContent: { cwd: "C:/repo", exitCode: 0, shell: "pwsh", stderr: "", stdout: "" } },
    toolCallGroupId: group,
  };
}

/** Runs as `run:[segment kinds and ids]`, other blocks as their kind and ids. */
function shape(items: ThreadItem[], context: Parameters<typeof buildActivityRuns>[1] = {}) {
  return buildActivityRuns(buildRenderableBlocks(items), context).map((block: ThreadRenderableBlock) => block.kind === "activityRun"
    ? ["run", block.segments.map(segment => [segment.kind, getActivitySegmentItems(segment).map(item => item.id)])]
    : [block.kind, getRenderableBlockItems(block).map(item => item.id)]);
}

test("code-mode wrappers stay inside the run: hidden behind their calls, or one code step when shown or failed", () => {
  const steps = [
    reasoning("think"), codeWrapper("wrap-a", "a"), codeCall("call-a", "a"),
    reasoning("again"), codeWrapper("wrap-b", "b"), codeCall("call-b", "b"),
  ];
  assert.deepEqual(shape(steps), [["run", [
    ["reasoning", ["think"]], ["commands", ["call-a"]], ["reasoning", ["again"]], ["commands", ["call-b"]],
  ]]]);
  assert.deepEqual(shape(steps.slice(0, 3), { codeDetails: true }), [["run", [
    ["reasoning", ["think"]], ["code", ["wrap-a"]], ["commands", ["call-a"]],
  ]]]);
  assert.deepEqual(shape([command("before"), codeWrapper("failed", "lost", "failed"), command("after")]), [["run", [
    ["commands", ["before"]], ["code", ["failed"]], ["commands", ["after"]],
  ]]]);
});

test("arc edit session calls are steps of the run around them, whether called directly, deferred or through the CLI", () => {
  const deferred = (id: string, tool: string) => mcp(id, "mcp_call", { server: "wb", tool, arguments: {} });
  assert.deepEqual(shape([
    command("help"), mcp("start", "git_arc_edit_start", { operations: [] }), deferred("apply", "git_arc_edit_apply"),
    command("end", "wb git arc edit end"), command("after"),
  ]), [["run", [["commands", ["help", "start", "apply", "end", "after"]]]]]);
});

test("reasoning, plain commands, file edits and native reads share one run; adjacent commands share one group", () => {
  assert.deepEqual(shape([
    reasoning("think"), command("one"), command("two"), reasoning("again"),
    edit("edit-a", "a.ts"), edit("edit-b", "b.ts"), command("three"),
    { id: "native-read", type: "dynamicToolCall", namespace: "claude", tool: "Read", arguments: { file_path: "c.ts" },
      status: "completed", success: true, contentItems: null, durationMs: 1 },
  ]), [["run", [
    ["reasoning", ["think"]],
    ["commands", ["one", "two"]],
    ["reasoning", ["again"]],
    ["files", ["edit-a", "edit-b"]],
    ["commands", ["three", "native-read"]],
  ]]]);
});

test("conversation and lifecycle rows break runs and keep their own blocks", () => {
  const boundaries: Array<[ThreadItem, string]> = [
    [{ type: "agentMessage", id: "boundary", text: "reply", phase: "commentary", memoryCitation: null, delivery: null, questions: null }, "agentCommentarySequence"],
    [command("boundary", 'wb git arc propose --title "Keep this visible"'), "commandSequence"],
    [command("boundary", "wb git arc scope"), "commandSequence"],
    [command("boundary", "wb git arc wait"), "commandSequence"],
    [command("boundary", 'wb task set --title "new title"'), "commandSequence"],
    [command("boundary", "wb task completed"), "commandSequence"],
    [command("boundary", "wb todo --required -- fix it"), "commandSequence"],
    [command("boundary", "wb task blocked"), "commandSequence"],
    [mcp("boundary", "task_set", { title: "new" }), "item"],
    [mcp("boundary", "task_completed", {}), "item"],
    [mcp("boundary", "task_blocked", {}), "item"],
    [mcp("boundary", "git_arc_propose", { title: "Keep this visible" }), "item"],
    [mcp("boundary", "git_arc_status", {}), "item"],
    [mcp("boundary", "todo", { text: "Fix it — later" }), "item"],
    [mcp("boundary", "feedback", { category: "bug", channel: "wb", report: "r", title: "t" }), "item"],
  ];
  for (const [boundary, kind] of boundaries) {
    assert.deepEqual(shape([command("before"), boundary, command("after")]), [
      ["run", [["commands", ["before"]]]],
      [kind, ["boundary"]],
      ["run", [["commands", ["after"]]]],
    ], JSON.stringify(boundary));
  }
});

function reply(id: string, senderName: string, senderThreadId: string, extra: { senderServer?: string } = {}): ThreadItem {
  return {
    clientId: null, id, type: "userMessage",
    content: [{ text: createWorkbenchAgentMessageText({ message: id, senderName, senderThreadId, ...extra }), text_elements: [], type: "text" }],
  };
}

test("subagent coordination joins the run: what was said as conversation, waits, stops and settles as plain rows", () => {
  const create = mcp("create", "subagent_create", { message: "go", name: "Mira", profileId: "p", title: "Fix", userVisibleSimpleVersion: "Fixing." });
  assert.deepEqual(shape([
    command("read"), create, mcp("tell", "message_agent", { message: "hi", name: "Mira" }),
    mcp("wait", "subagent_wait", { names: ["Mira"] }), mcp("settle", "subagent_settle", { names: ["Mira"] }), command("after"),
  ]), [["run", [
    ["commands", ["read"]], ["coordination", ["create", "tell"]], ["coordinationSteps", ["wait", "settle"]], ["commands", ["after"]],
  ]]]);
  // The CLI calls join the same way.
  assert.deepEqual(shape([command("read"), command("cli-tell", "wb message --name Mira --message hi"), command("cli-stop", "wb subagent stop --name Mira")]), [["run", [
    ["commands", ["read"]], ["coordination", ["cli-tell"]], ["coordinationSteps", ["cli-stop"]],
  ]]]);
});

test("agent messages join or open a run; the parent's messages and MCP events stay their own blocks like steers", () => {
  const tell = mcp("tell", "message_agent", { message: "hi", name: "Mira" });
  assert.deepEqual(shape([command("read"), tell, reply("answer", "Mira", "mira-thread"), command("after")]), [["run", [
    ["commands", ["read"]], ["coordination", ["tell", "answer"]], ["commands", ["after"]],
  ]]]);
  assert.deepEqual(shape([reply("opener", "Mira", "mira-thread"), command("read")]), [["run", [
    ["coordination", ["opener"]], ["commands", ["read"]],
  ]]]);
  const parent = { parentThreadId: "parent-thread" };
  assert.deepEqual(shape([reply("brief", "Lily", "parent-thread"), command("read")], parent), [
    ["agentMessageSequence", ["brief"]], ["run", [["commands", ["read"]]]],
  ]);
  assert.deepEqual(shape([command("read"), reply("steer", "Lily", "parent-thread"), command("after")], parent), [
    ["run", [["commands", ["read"]]]], ["agentMessageSequence", ["steer"]], ["run", [["commands", ["after"]]]],
  ]);
  assert.deepEqual(shape([tell, reply("events", "Mira", "mira-thread", { senderServer: "calendar" })]), [
    ["run", [["coordination", ["tell"]]]], ["agentMessageSequence", ["events"]],
  ]);
  // Delivered together, the parent's words still leave the subagent's reply in its run.
  const mixed = buildActivityRuns(buildRenderableBlocks([
    command("read"), reply("answer", "Mira", "mira-thread"), reply("steer", "Lily", "parent-thread"), reply("more", "Lily", "parent-thread"),
  ]), parent);
  assert.deepEqual(mixed.map(block => [block.kind, block.kind === "agentMessageSequence" && block.fromParent === true]), [
    ["activityRun", false], ["agentMessageSequence", true],
  ]);
  assert.deepEqual(getRenderableBlockItems(mixed[1]!).map(item => item.id), ["steer", "more"]);
});

test("messages to the parent stay their own rows, wherever they are sent", () => {
  for (const toParent of [mcp("up", "message_agent", { message: "done", parent: true }), command("up", "wb message agent --parent --message done")]) {
    assert.deepEqual(shape([command("read"), toParent, command("after")]).map(([kind]) => kind), ["run", toParent.type === "mcpToolCall" ? "item" : "commandSequence", "run"]);
  }
});

test("claim transfers with subagents and failed coordination calls are steps; transfers with other threads end the run", () => {
  const failed = (item: Extract<ThreadItem, { type: "mcpToolCall" }>) => ({ ...item, status: "failed" as const, error: { message: "no plan" } });
  const adoptById = (id: string, identities: object[]) => ({
    ...mcp(id, "git_arc_adopt", { threadId: "child-thread" }),
    result: { _meta: null, content: [], structuredContent: { subagentIdentities: identities } },
  });
  const child = { directSubagentIndex: 0, name: "Lovage", parentThreadId: "me", threadId: "child-thread" };
  assert.deepEqual(shape([
    command("read"), failed(mcp("give-failed", "git_arc_release", { paths: ["a.ts"], toSubagent: "Lovage" })),
    command("search"), mcp("give", "git_arc_release", { paths: ["a.ts"], toSubagent: "Lovage" }),
    mcp("take", "git_arc_adopt", { name: "Lovage" }), adoptById("take-id", [child]),
    command("cli-give", "wb git arc release --to-subagent Lovage -- a.ts"),
    failed(mcp("tell-failed", "message_agent", { message: "hi", name: "Mira" })), command("after"),
  ]), [["run", [
    ["commands", ["read"]], ["coordinationSteps", ["give-failed"]], ["commands", ["search"]],
    ["coordinationSteps", ["give", "take", "take-id", "cli-give", "tell-failed"]], ["commands", ["after"]],
  ]]]);
  for (const boundary of [
    adoptById("boundary", []), mcp("boundary", "git_arc_release", { paths: ["a.ts"] }), mcp("boundary", "git_arc_release", { disown: true }),
  ]) {
    assert.deepEqual(shape([command("before"), boundary, command("after")]).map(([kind]) => kind), ["run", "item", "run"], JSON.stringify(boundary.arguments));
  }
});

test("arc reads, plans, vis, recall and queue checks are steps inside the surrounding command group, while proposals stay cards", () => {
  const steps = [
    command("before"),
    command("compare-cli", "wb git arc compare"), mcp("diff-mcp", "git_arc_diff", {}), mcp("claims-mcp", "git_arc_claims", { inherit: true, addPaths: ["a.ts"] }),
    command("plan-cli", "wb git plan claims -m intent -- a.ts"), mcp("plan-mcp", "git_plan_claims", { intentName: "intent", addPaths: ["a.ts"] }),
    command("continue-cli", "wb git arc continue"),
    command("vis-cli", "wb vis start mockups/a.tsx"),
    command("recall-cli", "wb thread recall"), mcp("recall-mcp", "thread_recall", {}),
    command("queue-cli", "wb subagent queue machine"), mcp("queue-mcp", "subagent_queue", { queue: "machine" }),
    command("after"),
  ];
  assert.deepEqual(shape(steps), [["run", [["commands", steps.map(step => step.id)]]]]);
  assert.deepEqual(shape([command("before"), mcp("propose", "git_arc_propose", { title: "Keep this visible" }), command("after")]).map(([kind]) => kind),
    ["run", "item", "run"]);
});

test("sleeps join runs as their own untinted steps, splitting the command group around them", () => {
  assert.deepEqual(shape([command("before"), command("nap", "Start-Sleep -Seconds 120"), command("after")]), [
    ["run", [["commands", ["before"]], ["sleep", ["nap"]], ["commands", ["after"]]]],
  ]);
});

/** The one run the items build. */
function runOf(items: ThreadItem[]) {
  const run = buildActivityRuns(buildRenderableBlocks(items)).find(block => block.kind === "activityRun");
  if (run?.kind !== "activityRun") throw new Error("Expected one activity run.");
  return run;
}
const running = (id: string, text: string): ThreadItem => ({ ...command(id, text), durationMs: null, exitCode: null, status: "inProgress" });
const failedEdit = (id: string): ThreadItem => ({ id, type: "dynamicToolCall", namespace: "claude", tool: "Edit",
  arguments: { file_path: "C:/repo/a.ts" }, status: "failed", success: false, contentItems: null, durationMs: 1 });

test("a run is a card summarising several steps, and otherwise its one step", () => {
  assert.equal(getActivityRunPresentation(runOf([reasoning("lone")]).segments, false), "bare");
  assert.equal(getActivityRunPresentation(runOf([reasoning("first"), command("run")]).segments, false), "card");
  // Retries of one file stitch into one row, so they are one step.
  assert.equal(getActivityRunPresentation(runOf([failedEdit("one"), failedEdit("two"), failedEdit("three")]).segments, false), "bare");
  // A live run keeps its card so its status row never jumps, except a lone reasoning, sleep or command step, which
  // shows its own progress and stays the same row from start to finish.
  assert.equal(getActivityRunPresentation(runOf([reasoning("thinking")]).segments, true), "bare");
  assert.equal(getActivityRunPresentation(runOf([reasoning("thinking"), running("build", "cargo build")]).segments, true), "card");
  assert.equal(getActivityRunPresentation(runOf([running("nap", "Start-Sleep -Seconds 120")]).segments, true), "bare");
  assert.equal(getActivityRunPresentation(runOf([running("build", "cargo build")]).segments, true), "bare");
  assert.equal(getActivityRunPresentation(runOf([command("built", "cargo build")]).segments, true), "bare");
  // A call that shows as several step rows (a multi-step Browse run) is several steps.
  assert.equal(getActivityRunPresentation(runOf([command("browse", "wb browse run")]).segments, false, () => 3), "card");
});

test("a run's summary counts only finished steps", () => {
  const settled = getSettledActivitySegments(runOf([command("done"), running("busy", "node build.js")]).segments);
  assert.deepEqual(settled.flatMap(segment => getActivitySegmentItems(segment).map(item => item.id)), ["done"]);
});

test("a card's status is the newest step actually running, else the newest that happened", () => {
  const status = (items: ThreadItem[], queued: readonly string[] = []) => {
    const step = getActivityStatusStep(runOf(items).segments, id => queued.includes(id));
    return step ? [step.kind, getActivitySegmentItems(step).map(item => item.id)] : null;
  };
  // A running step wins over anything that finished after it in the run.
  assert.deepEqual(status([command("done"), running("busy", "cargo build"), reasoning("after")]), ["commands", ["busy"]]);
  // Queued shells have not started, so the newest admitted one is what runs.
  assert.deepEqual(status([running("first", "cargo build"), running("waiting", "cargo test")], ["waiting"]), ["commands", ["first"]]);
  // With nothing running, the newest step stands in, narrowed to its one item.
  assert.deepEqual(status([command("one"), command("two"), reasoning("why")]), ["reasoning", ["why"]]);
  assert.deepEqual(status([reasoning("why"), command("one"), command("two")]), ["commands", ["two"]]);
  // Everything still queued: the newest finished step, not a call that has not begun.
  assert.deepEqual(status([command("one"), running("waiting", "cargo test")], ["waiting"]), ["commands", ["one"]]);
  // Repeated edits of one file are one stitched step, so the status keeps all of them.
  assert.deepEqual(status([edit("other", "C:/repo/b.ts"), edit("e1", "C:/repo/a.ts"), edit("e2", "C:/repo/a.ts")]), ["files", ["e1", "e2"]]);
});

test("reasoning with nothing to show adds no step, and a run of only that renders nothing", () => {
  const blank = (id: string): ThreadItem => ({ type: "reasoning", id, summary: [""], content: [] });
  assert.deepEqual(shape([blank("hidden")]), []);
  assert.deepEqual(shape([blank("hidden"), command("one")]), [["run", [["commands", ["one"]]]]]);
});

test("matcher-named vis checks group like other commands while unnamed dedicated rows stand alone", () => {
  assert.deepEqual(shape([command("before"), command("shot", "wb vis screenshot mockups/a.tsx"), command("after")]), [
    ["run", [["commands", ["before", "shot", "after"]]]],
  ]);
});

function screenshotSteer(id: string, url: string): ThreadItem {
  return { id, type: "userMessage", clientId: null, content: [
    { type: "text", text: createAgentScreenshotSteerText(), text_elements: [] },
    { type: "image", url },
  ] };
}

test("CLI and MCP Browse calls join runs, and their screenshot steers fold into the step that took them", () => {
  const cli = command("cli", 'wb browse run --session lab --command "open http://localhost:3002" --command screenshot');
  const tool = { ...mcp("tool", "browse_run", { commands: ["snapshot --compact"], session: "lab" }) };
  assert.deepEqual(shape([command("before"), cli, tool, command("after")]), [
    ["run", [["commands", ["before", "cli", "tool", "after"]]]],
  ]);

  const shown = new Set(["/asset/shot.png"]);
  const items = [cli, screenshotSteer("shot", "/asset/shot.png"), command("after")];
  const folded = buildActivityRuns(buildRenderableBlocks(items), { browseScreenshotUrls: shown });
  assert.deepEqual(folded.map(block => [block.kind, getRenderableBlockItems(block).map(item => item.id)]), [
    ["activityRun", ["cli", "after"]],
  ]);

  const unrelated = buildActivityRuns(buildRenderableBlocks([cli, screenshotSteer("vis", "/asset/vis.png"), command("after")]), { browseScreenshotUrls: shown });
  assert.deepEqual(unrelated.map(block => block.kind), ["activityRun", "item", "activityRun"]);
});

test("hidden calls leave no step and agent-only patch recovery context is never shown", () => {
  assert.deepEqual(shape([
    command("one"), mcp("hidden", "request_user_input", {}), command("two"),
    { id: "recovery", type: "functionCallOutput", namespace: "workbench", name: "patch_recovery", output: "context" },
  ]), [["run", [["commands", ["one", "two"]]]]]);
});
