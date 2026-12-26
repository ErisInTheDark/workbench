/*
 * Exports:
 * - No production exports; protect shell/MCP routing and argument semantics.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import type { JsonValue } from "workbench-shared/codex/generated/app-server/serde_json/JsonValue";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { tokenizeCommand } from "./command-matchers/helpers.ts";
import type { ThreadCommandDisplayPart } from "./command-matchers/types.ts";
import {
  WORKBENCH_COMMAND_PRESENTATION_NAMES,
  type WorkbenchCommandPresentationName,
} from "./command-matchers/workbench-command-rendering.ts";
import {
  formatWorkbenchCliCommand,
  getWorkbenchMcpShellWaitCommandItem,
  getWorkbenchShellWaitSummaryDisplay,
  readWorkbenchShellWaitTarget,
} from "./command-matchers/workbench-mcp.ts";

import {
  getGitArcMatcherAction,
  getNativeFileChanges,
  getThreadCommandDisplay,
  isNativeFileOperation,
  getThreadCommandExecutionOutcome,
  getThreadCommandOutcomeDisplay,
  getWorkbenchThreadRecallSummaryDisplay,
  getWorkbenchCommandRouteSummaryDisplay,
  getWorkbenchMcpCommandDisplay,
  getWorkbenchMcpCommandRoute,
  getWorkbenchMcpShellCommandItem,
  shouldUseWorkbenchMcpSpecializedRenderer,
  parseGitCheckpointCompareOutput,
  parseGitCheckpointCommitCommand,
  parseGitCheckpointDiffOutput,
  parseGitCheckpointProposalId,
  parseGitArcCommand,
  parseWorkbenchFeedbackCommand,
  parseWorkbenchMessageCommand,
  parseWorkbenchSubagentCommand,
  parseWorkbenchTaskStatusCommand,
  parseWorkbenchTaskTitleCommand,
  parseWorkbenchThreadRecallCommand,
  parseWorkbenchTodoCommand,
} from "./thread-command-matchers.ts";

const require = createRequire(import.meta.url);
const { listWorkbenchAgentCommands } = require("../../../../daemon/server/lib/workbench/commands/workbench-agent-command-registry.ts") as typeof import("../../../../daemon/server/lib/workbench/commands/workbench-agent-command-registry.ts");
const { getWorkbenchAgentCommandToolName } = require("../../../../daemon/server/lib/workbench/commands/workbench-agent-command-definition.ts") as typeof import("../../../../daemon/server/lib/workbench/commands/workbench-agent-command-definition.ts");
const PROJECT_ROOT = "C:/git/web/workbench";

test("repo warming shares CLI and MCP presentation including refs and failure outcomes", () => {
  for (const [operand, url, ref] of [
    ["https://github.com/openai/codex.git", "https://github.com/openai/codex.git", undefined],
    ["git@github.com:openai/codex.git@feature/one", "git@github.com:openai/codex.git", "feature/one"],
    ["ssh://git@github.com/openai/codex.git@release", "ssh://git@github.com/openai/codex.git", "release"],
  ] as const) {
    const cli = getThreadCommandDisplay({
      command: `wb git repo "${operand}" --kind branch`, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT,
    });
    const mcp = getWorkbenchMcpCommandDisplay({
      server: "wbex", tool: "git_repo", argumentsValue: { url, ...(ref ? { ref } : {}), kind: "branch" },
    });
    assert.ok(mcp);
    assert.ok(cli.claimedBy);
    assert.deepEqual(cli.summaryParts, mcp.summaryParts);
    assert.deepEqual(cli.ongoingSummaryParts, mcp.ongoingSummaryParts);
    assert.ok(codeOperands(mcp.summaryParts).includes(url));
    if (ref) assert.ok(codeOperands(mcp.summaryParts).includes(ref));
    assert.deepEqual(getThreadCommandOutcomeDisplay(cli, "failed").summaryParts,
      getThreadCommandOutcomeDisplay(mcp, "failed").summaryParts);
  }
  for (const command of [
    "wb git repo", "wb git repo https://host/team/repo@",
    "wb git repo https://host/team/repo --kind invalid", "wb git repo https://host/team/repo extra",
  ]) {
    assert.equal(getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT }).claimedBy, null);
  }
});

test("templated spawns and messages read the text they sent from their row, directly or through mcp_call", () => {
  const brief = "one task: sweep the registrations";
  const row = (tool: string, argumentsValue: JsonValue): Extract<ThreadItem, { type: "mcpToolCall" }> => ({
    type: "mcpToolCall", id: tool, server: "wb", tool, status: "completed", arguments: argumentsValue, appContext: null, pluginId: null,
    readOnlyHint: null, error: null, durationMs: 1,
    result: { content: [{ type: "text", text: "ok\n" }], structuredContent: { renderedInput: { message: brief } }, _meta: null },
  });
  const message = (item: Extract<ThreadItem, { type: "mcpToolCall" }>) => {
    const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, item, server: item.server, tool: item.tool });
    return route?.kind === "specialized" && (route.operation.kind === "subagent" || route.operation.kind === "message")
      ? route.operation.operation.message : undefined;
  };
  const create = { messageFile: "briefs/worker.md", name: "Taffy", profileId: "haiku", title: "Sweep" };
  assert.equal(message(row("subagent_create", create)), brief);
  assert.equal(message(row("message_agent", { messageFile: "briefs/ping.md", name: "Taffy" })), brief);
  assert.equal(message(row("mcp_call", { server: "wb", tool: "subagent_create", arguments: create })), brief);
  // A plain message keeps its own text.
  assert.equal(message(row("message_agent", { message: "hello", name: "Taffy" })), "hello");
});

test("adoption commands retain the source selector in transcript intent", () => {
  assert.deepEqual(parseGitArcCommand("wb git arc adopt --name mira")?.source, { name: "mira" });
  assert.deepEqual(parseGitArcCommand("wb git arc adopt --thread child-id")?.source, { threadId: "child-id" });
  assert.equal(parseGitArcCommand("wb git arc adopt --name mira --thread child-id"), null);
  const handed = parseGitArcCommand("wb git arc adopt --thread child-id --transfer-stash --release-to-subagent juno -- src/a.ts");
  assert.deepEqual([handed?.source, handed?.releaseToSubagent, handed?.paths], [{ threadId: "child-id" }, "juno", ["src/a.ts"]]);
  assert.deepEqual(parseGitArcCommand("wb git arc adopt --name mira --discard-stash")?.source, { name: "mira" });
  const route = getWorkbenchMcpCommandRoute({
    server: "wbex", tool: "git_arc_adopt", argumentsValue: { name: "mira", releaseToSubagent: "juno" },
  });
  assert.equal(route?.kind, "specialized");
  if (route?.kind === "specialized" && route.operation.kind === "gitArc") {
    assert.equal(route.operation.operation.action, "adopt");
    assert.deepEqual(route.operation.operation.source, { name: "mira" });
    assert.equal(route.operation.operation.releaseToSubagent, "juno");
  }
});

test("release-to-child commands retain the destination and selected claim paths", () => {
  const cli = parseGitArcCommand("wb git arc release --to-subagent mira -- api:src/one.ts");
  assert.equal(cli?.action, "release");
  assert.equal(cli?.toSubagent, "mira");
  assert.deepEqual(cli?.paths, ["api:src/one.ts"]);
  assert.equal(parseGitArcCommand("wb git arc release --to-subagent mira --disown -- api:src/one.ts"), null);
  const route = getWorkbenchMcpCommandRoute({
    server: "wbex", tool: "git_arc_release",
    argumentsValue: { toSubagent: "mira", paths: ["api:src/one.ts"] },
  });
  assert.equal(route?.kind, "specialized");
  if (route?.kind === "specialized" && route.operation.kind === "gitArc") {
    assert.equal(route.operation.operation.action, "release");
    assert.equal(route.operation.operation.toSubagent, "mira");
    assert.deepEqual(route.operation.operation.paths, ["api:src/one.ts"]);
  }
});

test("plan-selected release commands retain the destination and plan edits with no selected paths", () => {
  const bare = parseGitArcCommand("wb git arc release --to-subagent mira --from-plan");
  assert.equal(bare?.toSubagent, "mira");
  assert.equal(bare?.fromPlan, true);
  assert.deepEqual(bare?.paths, []);
  const cli = parseGitArcCommand("wb git arc release --to-subagent mira --from-plan --leave-stash -- src/extra.ts -src/keep.ts");
  assert.deepEqual(cli?.paths, ["src/extra.ts"]);
  assert.deepEqual(cli?.removePaths, ["src/keep.ts"]);
  assert.equal(parseGitArcCommand("wb git arc release --from-plan"), null);
  assert.equal(parseGitArcCommand("wb git arc release --to-subagent mira")?.fromPlan, undefined);
  const route = getWorkbenchMcpCommandRoute({
    server: "wbex", tool: "git_arc_release",
    argumentsValue: { toSubagent: "mira", fromPlan: true, addPaths: ["src/extra.ts"], removePaths: ["src/keep.ts"] },
  });
  assert.equal(route?.kind, "specialized");
  if (route?.kind === "specialized" && route.operation.kind === "gitArc") {
    assert.equal(route.operation.operation.fromPlan, true);
    assert.deepEqual(route.operation.operation.paths, ["src/extra.ts"]);
    assert.deepEqual(route.operation.operation.removePaths, ["src/keep.ts"]);
  }
});

test("combined scope transcript intent preserves literal MCP paths and CLI operations", () => {
  const cli = parseGitArcCommand("wb git plan claims --inherit -- new.ts -old.ts '*dirty.ts'");
  assert.deepEqual(cli?.paths, ["new.ts"]);
  assert.deepEqual(cli?.removePaths, ["old.ts"]);
  assert.deepEqual(cli?.adoptPaths, ["dirty.ts"]);
  const mcp = getWorkbenchMcpCommandRoute({
    server: "wbex",
    tool: "git_arc_claims",
    argumentsValue: { inherit: true, addPaths: ["-literal.ts"], removePaths: ["old.ts"], adoptPaths: ["dirty.ts"] },
  });
  assert.equal(mcp?.kind, "specialized");
  if (mcp?.kind !== "specialized" || mcp.operation.kind !== "gitArc") assert.fail("Expected Git arc route");
  assert.deepEqual(mcp.operation.operation.paths, ["-literal.ts"]);
  assert.deepEqual(mcp.operation.operation.removePaths, ["old.ts"]);
});

type McpToolCallItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

function shellMcpItem(overrides: Partial<McpToolCallItem> = {}): McpToolCallItem {
  return {
    appContext: null,
    arguments: { command: "Get-ChildItem src" },
    durationMs: null,
    error: null,
    id: "shell-one",
    pluginId: null,
    readOnlyHint: false,
    result: null,
    server: "wb",
    status: "inProgress",
    tool: "shell",
    type: "mcpToolCall",
    ...overrides,
  };
}

test("wb rm MCP calls render as one delete row per path and fail as danger", () => {
  const removal = shellMcpItem({ arguments: { paths: ["src/old.ts", "notes.md"] }, id: "rm-one", status: "completed", tool: "rm" });
  assert.equal(isNativeFileOperation(removal), true);
  if (!isNativeFileOperation(removal)) assert.fail("Expected a file operation");
  assert.deepEqual(getNativeFileChanges(removal).map(({ change, danger }) => [change.path, change.kind.type, danger]), [
    ["src/old.ts", "delete", false],
    ["notes.md", "delete", false],
  ]);
  const failed = { ...removal, status: "failed" as const };
  assert.deepEqual(getNativeFileChanges(failed).map(({ danger }) => danger), [true, true]);
  assert.equal(isNativeFileOperation(shellMcpItem({ arguments: { file: "AGENTS.md" }, tool: "toc" })), false);
});

function assertRouteOnlyDisplay(
  display: ReturnType<typeof getThreadCommandDisplay>,
  claimedBy: string,
) {
  assert.equal(display.claimedBy, claimedBy);
  assert.equal(display.omitFromDisplay, true);
  assert.deepEqual(display.summaryParts, []);
  // The live status row still needs the running action's verb.
  assert.match(display.ongoingSummaryText, /^[A-Z][a-z]+ing\b/u);
}

function displayPartKinds(parts: readonly ThreadCommandDisplayPart[]) {
  return parts.map((part) => part.type === "text" ? part.variant ?? "plain" : part.type);
}

function codeOperands(parts: readonly ThreadCommandDisplayPart[]) {
  return parts.flatMap((part) => part.type === "pattern"
    ? [part.pattern]
    : part.type === "text" && part.variant === "code" ? [part.text] : []);
}

function pathOperands(parts: readonly ThreadCommandDisplayPart[]) {
  return parts.flatMap((part) => part.type === "path" ? [part.path] : []);
}

function representativeMcpArguments(name: WorkbenchCommandPresentationName) {
  switch (name) {
    case "git_repo": return { url: "https://github.com/openai/codex.git" };
    case "skill": return { name: "react" };
    case "toc": return { file: "AGENTS.md" };
    case "rg": return { args: ["-n", "needle", "webapp"] };
    case "tokens": return { text: "count me" };
    case "feedback": return {
      category: "waste", channel: "wb", report: "diff printed lockfile churn", title: "Lockfile diff noise",
    };
    case "request_user_input": return { questions: [{ header: "details", id: "details", options: [], question: "What should change?" }] };
    case "thread_state": return { title: "Render typed wb tools" };
    case "vis_start":
    case "vis_end":
    case "vis_read":
    case "vis_snapshot":
    case "vis_screenshot": return { path: "mockups/chart.html" };
    case "vis_test": return { markup: '<Card content="hello" />' };
    case "message_wait":
    case "subagent_wait":
    case "subagent_stop":
    case "subagent_settle": return { names: ["Lumi"] };
    case "message": return { message: "continue", parent: true };
    case "subagent_create": return {
      message: "inspect",
      name: "Lumi",
      profileId: "profile",
      title: "Inspect",
      userVisibleSimpleVersion: "Asked Lumi to inspect.",
    };
    case "browse_run": return { commands: ["snapshot --compact"], session: "rendering" };
    case "browse_stop": return { force: true, session: "rendering" };
    case "browse_forget": return { force: false, session: "rendering" };
    default: return {};
  }
}

test("wb skill CLI and MCP calls share the existing known-skill display", () => {
  const knownSkills = [{
    description: "Use for frontend work.",
    name: "react",
    path: "C:/skills/react/SKILL.md",
    relativePath: "skills/react/SKILL.md",
  }];
  const cli = getThreadCommandDisplay({
    command: "wb skill react", commandActions: [], cwd: PROJECT_ROOT, knownSkills,
    projectRootPath: PROJECT_ROOT,
  });
  const mcp = getWorkbenchMcpCommandDisplay({
    argumentsValue: { name: "react" }, context: { knownSkills }, server: "wb", tool: "skill",
  });
  assert.ok(mcp);
  assert.deepEqual(mcp.summaryParts, cli.summaryParts);
  assert.deepEqual(mcp.ongoingSummaryParts, cli.ongoingSummaryParts);
  assert.equal(cli.summaryStats.skillLoads, 1);
  assert.deepEqual(cli.summaryParts.filter(part => part.type === "skill"), [{
    name: "react", path: "C:/skills/react/SKILL.md", type: "skill",
  }]);
  assert.deepEqual(getThreadCommandOutcomeDisplay(mcp, "failed").summaryParts,
    getThreadCommandOutcomeDisplay(cli, "failed").summaryParts);

  const stale = getWorkbenchMcpCommandDisplay({
    argumentsValue: { name: "react" }, server: "wb", tool: "skill",
  });
  assert.ok(stale);
  assert.equal(stale.summaryStats.skillLoads, 1);
  assert.equal(stale.summaryParts.some(part => part.type === "skill"), false);
  for (const command of ["wb skill react extra", "wb skill Bad/Name"]) {
    assert.equal(getThreadCommandDisplay({
      command, commandActions: [], cwd: PROJECT_ROOT, knownSkills,
    }).claimedBy, null);
  }
  assert.equal(getWorkbenchMcpCommandDisplay({
    argumentsValue: { name: "Bad/Name" }, server: "wb", tool: "skill",
  }), null);
});

test("wb skill locate shares CLI and MCP display as a path check, never a Skill Load", () => {
  const knownSkills = [{
    description: "Use for frontend work.", name: "react",
    path: "C:/skills/react/SKILL.md", relativePath: "skills/react/SKILL.md",
  }];
  const mcp = getWorkbenchMcpCommandDisplay({
    argumentsValue: { locate: true, name: "react" }, context: { knownSkills }, server: "wb", tool: "skill",
  });
  assert.ok(mcp);
  for (const command of ["wb skill --locate react", "wb skill react --locate"]) {
    const cli = getThreadCommandDisplay({
      command, commandActions: [], cwd: PROJECT_ROOT, knownSkills, projectRootPath: PROJECT_ROOT,
    });
    assert.deepEqual(cli.summaryParts, mcp.summaryParts);
    assert.equal(cli.summaryStats.skillLoads, 0);
    assert.equal(cli.summaryStats.pathChecks, 1);
  }
  assert.equal(getThreadCommandDisplay({
    command: "wb skill --locate", commandActions: [], cwd: PROJECT_ROOT, knownSkills,
  }).claimedBy, null);
});

function workbenchMcpServerForTool(tool: string) {
  const definition = listWorkbenchAgentCommands()
    .find((candidate) => getWorkbenchAgentCommandToolName(candidate) === tool);
  if (!definition) throw new Error(`Unknown Workbench MCP tool: ${tool}`);
  return definition.mcpCodeModeEligible ? "wb" : "wbex";
}

test("every exposed typed wb MCP tool and every Git arc tool has a semantic route", () => {
  const commands = listWorkbenchAgentCommands();
  const isGitArc = (definition: (typeof commands)[number]) => definition.words[0] === "git" && ["arc", "plan"].includes(definition.words[1] ?? "");
  const exposedNames = commands
    .filter((definition) => !definition.mcpDeferred || isGitArc(definition))
    .map(getWorkbenchAgentCommandToolName)
    .sort();
  // A Git arc CLI call no matcher names renders as an "unrecognised action" card.
  const unrecognised = commands.filter(isGitArc).map(definition => `wb ${definition.words.join(" ")}`).filter(command => (
    getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT }).claimedBy === "git-arc.unknown"
  ));
  assert.deepEqual(unrecognised, []);
  for (const tool of exposedNames) {
    assert.ok((WORKBENCH_COMMAND_PRESENTATION_NAMES as readonly string[]).includes(tool), tool);
    assert.ok(getWorkbenchMcpCommandRoute({
      argumentsValue: representativeMcpArguments(tool as WorkbenchCommandPresentationName),
      server: workbenchMcpServerForTool(tool),
      tool,
    }), tool);
  }
  const wait = commands.find((definition) => definition.words.join("_") === "git_arc_wait");
  assert.deepEqual(wait?.effects, {});
  assert.equal(wait?.mcpRuntimeDrainPolicy, "preserve-across-reload");
  assert.equal(wait?.mcpSteerInterruptible, true);
  const subagentWait = commands.find((definition) => definition.words.join("_") === "subagent_wait");
  assert.equal(subagentWait?.mcpRuntimeDrainPolicy, "preserve-across-reload");
  assert.equal(subagentWait?.mcpSteerInterruptible, true);
  const subagentCreate = commands.find((definition) => definition.words.join("_") === "subagent_create");
  assert.equal(subagentCreate?.inputSchema.safeParse({
    message: "inspect",
    name: "Lumi",
    profileId: "profile",
    title: "Inspect",
  }).success, false);
  const feedback = commands.find((definition) => definition.words.join("_") === "feedback");
  assert.equal(feedback?.inputSchema.safeParse({
    category: "waste",
    channel: "wb",
    report: "diff printed lockfile churn",
  }).success, false);
  const questionnaire = commands.find((definition) => definition.words.join("_") === "request_user_input");
  assert.deepEqual(questionnaire?.effects, {});
  assert.equal(questionnaire?.mcpCodeModeEligible, true);
  assert.equal(questionnaire?.mcpRuntimeDrainPolicy, "preserve-across-reload");
  assert.equal(questionnaire?.mcpSteerInterruptible, undefined);
  assert.equal(getWorkbenchMcpCommandDisplay({
    argumentsValue: representativeMcpArguments("request_user_input"),
    server: "wb",
    tool: "request_user_input",
  })?.omitFromDisplay, true);
});

test("feedback CLI and MCP routes preserve one titled report intent", () => {
  const command = 'wb feedback --channel wb --category waste --title "Lockfile diff noise" -- "diff printed lockfile churn"';
  const expected = {
    category: "waste",
    channel: "wb",
    report: "diff printed lockfile churn",
    title: "Lockfile diff noise",
  };
  assert.deepEqual(parseWorkbenchFeedbackCommand(command), expected);
  assert.deepEqual(parseWorkbenchFeedbackCommand("wb feedback --channel wb --category waste -- report"), {
    category: "waste",
    channel: "wb",
    report: "report",
    title: "Feedback report",
  });
  assert.deepEqual(parseWorkbenchFeedbackCommand('wb feedback --channel wb --category waste -- "report mentions --title fake"'), {
    category: "waste",
    channel: "wb",
    report: "report mentions --title fake",
    title: "Feedback report",
  });

  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: expected,
    server: "wb",
    tool: "feedback",
  });
  assert.equal(route?.kind, "specialized");
  if (route?.kind !== "specialized" || route.operation.kind !== "feedback") assert.fail("Expected feedback route");
  assert.deepEqual(route.operation.operation, expected);
});

test("todo CLI and MCP calls share one intent and own their row", () => {
  const cases = [
    ["wb todo --required -- fix the gremlin", "todo", { required: true, text: "fix the gremlin" }, { action: "add", required: true, text: "fix the gremlin" }],
    ["wb todo -- polish", "todo", { text: "polish" }, { action: "add", required: false, text: "polish" }],
    ["wb todo", "todo", {}, { action: "list" }],
    ["wb todo remove -- 2 5", "todo_remove", { ids: [2, 5] }, { action: "remove", ids: [2, 5] }],
  ] satisfies Array<[string, string, JsonValue, unknown]>;
  for (const [command, tool, argumentsValue, operation] of cases) {
    assert.deepEqual(parseWorkbenchTodoCommand(command), operation, command);
    assert.equal(getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT }).ownRow, true, command);
    const route = getWorkbenchMcpCommandRoute({ argumentsValue, server: "wb", tool });
    if (route?.kind !== "specialized" || route.operation.kind !== "todo") assert.fail(`Expected todo route for ${tool}`);
    assert.deepEqual(route.operation.operation, operation, command);
  }
  for (const command of ["wb todo --required", "wb todo remove -- nope", "wb todo --help", "wb todo --bogus -- text"]) {
    assert.equal(parseWorkbenchTodoCommand(command), null, command);
  }
});

test("MCP server CLI and MCP calls read as their intent, and enable requests leave the row to their decision card", () => {
  const display = (command: string) => getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
  assert.equal(display("wb mcp tools --include-disabled -- drive search").summaryText, "Searched all MCP tools for drive search");
  assert.equal(display("wb mcp tools --server pd-connect").summaryText, "Listed pd-connect MCP tools");
  assert.equal(display("wb mcp call --server pd-connect --tool google_drive-search-files --arguments-json '{}'").summaryText,
    "Ran Google drive search files on pd-connect");
  assert.equal(display("wb mcp request --server pd-connect --tool google_drive-search-files --justification 'Find docs'").omitFromDisplay, true);
  const call = getWorkbenchMcpCommandRoute({ argumentsValue: { server: "pd-connect", tool: "list_issues", arguments: {} }, server: "wb", tool: "mcp_call" });
  assert.ok(call?.kind === "simple");
  assert.equal(getWorkbenchMcpCommandRoute({ argumentsValue: { server: "pd-connect", tool: "x", justification: "y" }, server: "wb", tool: "mcp_request" })
    ?.rendering.result.omitFromDisplay, true);
  assert.equal(display("wb mcp download --server composio --url https://files.example.test/x --name 'Doc.html'").summaryText,
    "Downloaded Doc.html from composio");
  const download = getWorkbenchMcpCommandRoute({
    argumentsValue: { server: "wb", tool: "mcp_download", arguments: { server: "composio", url: "https://files.example.test/x" } },
    server: "wb", tool: "mcp_call",
  });
  assert.ok(download?.kind === "specialized" && download.operation.kind === "mcpDownload");
  assert.deepEqual(download.operation, { kind: "mcpDownload", server: "composio", url: "https://files.example.test/x", name: null });
  // A subscription edit is its own card naming what it sets and carrying any new notes; empty notes clear them.
  const edit = (fields: Record<string, unknown>) => getWorkbenchMcpCommandRoute({
    argumentsValue: { server: "wb", tool: "mcp_edit_subscription", arguments: { id: "bf236c31", ...fields } }, server: "wb", tool: "mcp_call",
  });
  const edited = edit({ title: "Lane check", deliveryDetails: " Post the lanes table. " });
  assert.ok(edited?.kind === "specialized");
  assert.deepEqual(edited.operation, { kind: "mcpEditSubscription", changed: ["title", "notes"], deliveryDetails: "Post the lanes table." });
  const cleared = edit({ deliveryDetails: "" });
  assert.ok(cleared?.kind === "specialized");
  assert.deepEqual(cleared.operation, { kind: "mcpEditSubscription", changed: ["notes"], deliveryDetails: "" });
  const moved = edit({ arguments: { every: "30m" }, maxPerHour: 3 });
  assert.ok(moved?.kind === "specialized");
  assert.deepEqual(moved.operation, { kind: "mcpEditSubscription", changed: ["trigger", "limit"], deliveryDetails: null });
  assert.equal(display("wb mcp edit subscription --id bf236c31 --title 'Lane check' --no-keep-awake").summaryText,
    "Edited subscription title, keep-awake");
  // Sign-in requests are owned by their composer request and decision card, whether run by CLI or deferred through mcp_call.
  assert.equal(display("wb mcp authorize --server eris --url https://accounts.example.test/auth --justification 'Sign in'").omitFromDisplay, true);
  assert.equal(getWorkbenchMcpCommandRoute({
    argumentsValue: { server: "wb", tool: "mcp_authorize", arguments: { server: "eris", url: "https://accounts.example.test/auth", justification: "Sign in" } },
    server: "wb", tool: "mcp_call",
  })?.rendering.result.omitFromDisplay, true);
  // Connect and register requests are owned the same way.
  assert.equal(display("wb mcp connect --name scratch --url http://127.0.0.1:4100/mcp --justification 'Try it'").omitFromDisplay, true);
  assert.equal(display("wb mcp register --name sim --command 'node sim.mjs' --justification 'Keep it'").omitFromDisplay, true);
  for (const [tool, args] of [
    ["mcp_connect", { name: "scratch", url: "http://127.0.0.1:4100/mcp", justification: "Try it" }],
    ["mcp_register", { name: "sim", command: "node sim.mjs", justification: "Keep it" }],
  ] as const) {
    assert.equal(getWorkbenchMcpCommandRoute({ argumentsValue: { server: "wb", tool, arguments: args }, server: "wb", tool: "mcp_call" })
      ?.rendering.result.omitFromDisplay, true, tool);
  }
});

test("vis markup checks use the vis presentation", () => {
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: { markup: '<TrelloCard labels={[1, 3]} content="hello" />' },
    server: "wb",
    tool: "vis_test",
  });
  assert.ok(route?.kind === "specialized" && route.operation.kind === "vis");
  assert.equal(route.operation.operation.action, "test");
});

test("mcp_call on server wb presents as the deferred Workbench tool it ran", () => {
  const edit = getWorkbenchMcpCommandRoute({
    argumentsValue: { server: "wb", tool: "git_arc_edit_apply", arguments: {} }, server: "wbex", tool: "mcp_call",
  });
  assert.ok(edit?.kind === "specialized" && edit.operation.kind === "gitArc");
  assert.equal(edit.operation.operation.action, "edit");
  assert.equal(edit.operation.operation.editStep, "apply");
  const vis = getWorkbenchMcpCommandRoute({
    argumentsValue: { server: "wb", tool: "vis_screenshot", arguments: { path: "mockups/a.tsx" } }, server: "wb", tool: "mcp_call",
  });
  assert.deepEqual(vis, getWorkbenchMcpCommandRoute({ argumentsValue: { path: "mockups/a.tsx" }, server: "wb", tool: "vis_screenshot" }));
});

test("wb CLI commands quote each argument so the command parses back to the same words", () => {
  const argv = ["transcript", "search", "--query", "two words", "it's", 'say "hi"', "back\\slash", "plain-word"];
  const command = formatWorkbenchCliCommand(argv);
  assert.match(command, /^wb transcript search --query /u);
  assert.deepEqual(tokenizeCommand(command), ["wb", ...argv]);
});

test("wb CLI calls recorded as tool rows read as the shell rows they replace", () => {
  const cliRow = (tool: string, cliArgv: string[], argumentsValue: JsonValue = {}) => shellMcpItem({
    arguments: argumentsValue, cliArgv, id: `cli-${tool}`, status: "completed", tool,
  });
  for (const [tool, cliArgv] of [
    ["debug_cpu", ["debug", "cpu", "--process", "app", "--seconds", "60"]],
    ["transcript_search", ["transcript", "search", "--query", "two words", "--limit", "5"]],
    ["dirt", ["dirt", "--claimed"]],
  ] satisfies Array<[string, string[]]>) {
    const item = cliRow(tool, cliArgv);
    const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, item, server: item.server, tool });
    const shown = getWorkbenchCommandRouteSummaryDisplay(route);
    const shell = getThreadCommandDisplay({
      command: formatWorkbenchCliCommand(cliArgv), commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT,
    });
    assert.ok(shown, tool);
    assert.deepEqual(shown.summaryParts, shell.summaryParts, tool);
    assert.deepEqual(shown.ongoingSummaryParts, shell.ongoingSummaryParts, tool);
  }
  const todo = cliRow("todo", ["todo", "--", "Fix it — later"], { text: "Fix it — later" });
  const todoRoute = getWorkbenchMcpCommandRoute({ argumentsValue: todo.arguments, item: todo, server: todo.server, tool: todo.tool });
  assert.ok(todoRoute?.kind === "specialized" && todoRoute.operation.kind === "todo");
});

test("simple typed wb MCP calls share argument-sensitive CLI presentations", () => {
  const cases = [
    ['wb toc "docs/guide file.md"', "toc", { file: "docs/guide file.md" }],
    ["wb thread refresh", "thread_refresh", {}],
    ["wb tokens -- count-me", "tokens", { text: "count-me" }],
    ["wb tokens instructions", "tokens_instructions", {}],
    ["wb tokens project", "tokens_project", {}],
    ["wb tokens skill react", "tokens_skill", { name: "react" }],
    ["wb git add -- src/a.ts", "git_add", { paths: ["src/a.ts"] }],
    ["wb thread state", "thread_state", {}],
    ["wb subagent list", "subagent_list", {}],
    ['wb browse run --thread thread-one --session rendering --summary "Check page" --command "snapshot --compact"', "browse_run", { commands: ["snapshot --compact"], session: "rendering", summary: "Check page" }],
  ] satisfies Array<[string, string, JsonValue]>;

  for (const [command, tool, argumentsValue] of cases) {
    const cli = getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
    const mcp = getWorkbenchMcpCommandDisplay({
      argumentsValue,
      server: workbenchMcpServerForTool(tool),
      tool,
    });
    assert.ok(mcp, tool);
    assert.equal(mcp.claimedBy, cli.claimedBy, tool);
    assert.deepEqual(mcp.summaryParts, cli.summaryParts, tool);
    assert.deepEqual(mcp.ongoingSummaryParts, cli.ongoingSummaryParts, tool);
    assert.deepEqual(mcp.summaryStats, cli.summaryStats, tool);
    assert.deepEqual(getThreadCommandOutcomeDisplay(mcp, "failed").summaryParts, getThreadCommandOutcomeDisplay(cli, "failed").summaryParts, tool);
  }
});

test("every valid simple typed wb MCP route emphasizes its important target", () => {
  const cases = [
    ["rg", { args: ["-n", "needle", "webapp"] }, ["plain", "pattern", "plain", "path"]],
    ["thread_state", {}, ["plain", "primary"]],
    ["thread_refresh", {}, ["plain", "primary"]],
    ["git_add", { paths: ["src/a.ts"] }, ["plain", "primary"]],
    ["git_unstage", { paths: ["src/a.ts"] }, ["plain", "primary"]],
    ["git_commit", { description: "Details", title: "Commit" }, ["plain", "primary"]],
    ["subagent_list", {}, ["plain", "primary"]],
    ["subagent_profiles", {}, ["plain", "primary"]],
    ["browse_run", { commands: ["snapshot --compact"] }, ["plain", "primary"]],
    ["browse_sessions", {}, ["plain", "primary"]],
    ["browse_stop", { session: "rendering" }, ["plain", "primary", "plain", "code"]],
    ["browse_forget", { session: "rendering" }, ["plain", "primary", "plain", "code"]],
  ] satisfies Array<[string, JsonValue, string[]]>;

  for (const [tool, argumentsValue, expectedKinds] of cases) {
    const display = getWorkbenchMcpCommandDisplay({
      argumentsValue,
      server: workbenchMcpServerForTool(tool),
      tool,
    });
    assert.ok(display, tool);
    assert.deepEqual(displayPartKinds(display.summaryParts), expectedKinds, tool);
    assert.deepEqual(displayPartKinds(display.ongoingSummaryParts), expectedKinds, tool);
  }
});

test("hidden reload commands keep their raw operands out of thread rendering", () => {
  const reload = getThreadCommandDisplay({
    command: "wb reload --server:core+mcp",
    commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT,
  });
  assert.equal(reload.claimedBy, "workbench-cli.reload");
  assert.deepEqual(codeOperands(reload.summaryParts), []);
  const dirt = getThreadCommandDisplay({
    command: "wb dirt",
    commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT,
  });
  assert.equal(dirt.claimedBy, "workbench-cli.dirt");
  assert.deepEqual(codeOperands(dirt.summaryParts), []);
  assert.equal(getThreadCommandDisplay({
    command: "wb daemon reload --server:mcp",
    commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT,
  }).claimedBy, null);
});

test("reload help remains a read-only command instead of rendering reload activity", () => {
  for (const command of [
    "wb reload --help",
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command \'wb reload --help\'',
  ]) {
    assert.notEqual(getThreadCommandDisplay({
      command,
      commandActions: [],
      cwd: PROJECT_ROOT,
      projectRootPath: PROJECT_ROOT,
    }).claimedBy, "workbench-cli.reload");
  }
});

test("specialized typed wb MCP calls share CLI claims without duplicate summaries", () => {
  const cases = [
    ["wb thread state --status blocked", "thread_state", { status: "blocked" }],
    ['wb thread state --title "Render typed wb tools"', "thread_state", { title: "Render typed wb tools" }],
    ["wb subagent wait --name Lumi --name Nova", "subagent_wait", { names: ["Lumi", "Nova"] }],
    ['wb message agent --thread review-target --message "progress"', "message_agent", { message: "progress", threadId: "review-target" }],
    ["wb git arc wait", "git_arc_wait", {}],
    ["wb git arc release --disown", "git_arc_release", { disown: true }],
    ["wb git stash arc", "git_stash_arc", {}],
    ["wb git unstash arc", "git_unstash_arc", {}],
    // The earlier CLI form keeps rendering as the same arc stash card.
    ["wb git arc stash", "git_stash_arc", {}],
    ["wb git stash dirt --name perf-a -- src/a.ts", "git_stash_dirt", { name: "perf-a", paths: ["src/a.ts"] }],
    ["wb git unstash dirt --name perf-a --discard", "git_unstash_dirt", { discard: true, name: "perf-a" }],
    ["wb git arc compare", "git_arc_compare", { paths: [] }],
    ["wb git arc status --full=dirty,clean", "git_arc_status", { full: ["dirty", "clean"] }],
    ["wb thread recall", "thread_recall", {}],
  ] satisfies Array<[string, string, JsonValue]>;

  for (const [command, tool, argumentsValue] of cases) {
    const cli = getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
    const route = getWorkbenchMcpCommandRoute({
      argumentsValue,
      server: workbenchMcpServerForTool(tool),
      tool,
    });
    assert.equal(route?.kind, "specialized", tool);
    if (!route || route.kind !== "specialized") continue;
    assert.equal(route.rendering.claimedBy, cli.claimedBy, tool);
    assert.deepEqual(route.rendering.result.summaryParts, [], tool);
    assert.equal(route.rendering.result.omitFromDisplay, true, tool);
  }
});

test("proposal acceptance waits share simple CLI and MCP rendering", () => {
  const command = 'wb git arc wait --proposal "*"';
  const cli = getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: { proposalId: "*" },
    server: "wbex",
    tool: "git_arc_wait",
  });

  assert.equal(route?.kind, "simple");
  assert.equal(route?.rendering.claimedBy, cli.claimedBy);
});

test("non-wb and unknown MCP tools keep generic rendering", () => {
  assert.equal(getWorkbenchMcpCommandDisplay({ argumentsValue: {}, server: "other", tool: "git_arc_compare" }), null);
  assert.equal(getWorkbenchMcpCommandDisplay({ argumentsValue: {}, server: "wb", tool: "future_command" }), null);
  assert.equal(getWorkbenchMcpCommandDisplay({ argumentsValue: {}, server: "wbex", tool: "future_command" }), null);
  assert.equal(getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "other", tool: "git_arc_compare" }), null);
  assert.equal(getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "wb", tool: "future_command" }), null);
  assert.equal(getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "wbex", tool: "future_command" }), null);
});

test("message wait CLI and MCP presentation preserve the same mixed sender selection", () => {
  const cli = getThreadCommandDisplay({
    command: "wb message wait --thread first --name Lumi --thread second",
    commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT,
  });
  const mcp = getWorkbenchMcpCommandDisplay({
    argumentsValue: { names: ["Lumi"], threadIds: ["first", "second"] },
    server: "wb", tool: "message_wait",
  });
  assert.ok(mcp);
  assert.equal(cli.claimedBy, mcp.claimedBy);
  assert.deepEqual(cli.summaryParts, mcp.summaryParts);
  assert.deepEqual(cli.ongoingSummaryParts, mcp.ongoingSummaryParts);
  // Thread ids link to their threads; names are already readable.
  assert.deepEqual(mcp.summaryParts.flatMap(part => part.type === "thread" ? [part.threadId] : []), ["first", "second"]);
  assert.match(mcp.summaryText, /Lumi/u);
});

test("everyday read and list spellings count as reads and listings in their own shell", () => {
  const display = (command: string, shell: "bash" | "pwsh") => getThreadCommandDisplay({
    command, commandActions: [], cwd: `${PROJECT_ROOT}/src`, projectRootPath: PROJECT_ROOT, shell,
  });
  for (const command of ["cat a.ts", "type a.ts"]) {
    assert.equal(display(command, "pwsh").summaryStats.readFiles, 1, command);
  }
  const listed = display("ls -la lib", "bash");
  assert.equal(listed.summaryStats.listedFiles, 1);
  assert.deepEqual(pathOperands(listed.summaryParts), ["src/lib"]);
  const recursive = display("ls -R", "bash");
  assert.equal(recursive.summaryStats.listedFiles, 1);
  assert.match(recursive.summaryText, /under/u);
});

test("wb shell MCP evidence derives ordinary command execution presentation", () => {
  const running = getWorkbenchMcpShellCommandItem(shellMcpItem(), PROJECT_ROOT);
  assert.ok(running);
  assert.equal(running.type, "commandExecution");
  assert.equal(running.command, "Get-ChildItem src");
  assert.equal(running.cwd, PROJECT_ROOT);
  assert.equal(running.shell, "pwsh");
  assert.equal(running.status, "inProgress");
  assert.equal(running.exitCode, null);
  const runningDisplay = getThreadCommandDisplay({
    command: running.command,
    commandActions: running.commandActions,
    cwd: running.cwd,
    projectRootPath: PROJECT_ROOT,
    shell: running.shell,
  });
  assert.equal(runningDisplay.claimedBy, "powershell.list-files");
  assert.equal(runningDisplay.summaryStats.listedFiles, 1);
  assert.deepEqual(pathOperands(runningDisplay.summaryParts), ["src"]);
  assert.ok(getWorkbenchMcpShellCommandItem(shellMcpItem({ server: "wbex" }), PROJECT_ROOT));
  assert.equal(getWorkbenchMcpShellCommandItem(shellMcpItem({ server: "other" }), PROJECT_ROOT), null);

  const completed = getWorkbenchMcpShellCommandItem(shellMcpItem({
    durationMs: 42,
    result: {
      _meta: null,
      content: [{ type: "text", text: "Exit code: 5" }],
      structuredContent: {
        cwd: "C:/git/web/workbench/child",
        exitCode: 5,
        shell: "pwsh",
        stderr: "denied\n",
        stdout: "partial\n",
      },
    },
    status: "completed",
  }), PROJECT_ROOT);
  assert.ok(completed);
  assert.equal(completed.cwd, "C:/git/web/workbench/child");
  assert.equal(completed.exitCode, 5);
  assert.equal(completed.shell, "pwsh");
  assert.equal(completed.aggregatedOutput, "partial\ndenied\n");
  assert.equal(completed.durationMs, 42);

  const failed = getWorkbenchMcpShellCommandItem(shellMcpItem({
    error: { message: "Sandbox launcher failed." },
    status: "failed",
  }), PROJECT_ROOT);
  assert.ok(failed);
  assert.equal(failed.status, "failed");
  assert.equal(failed.aggregatedOutput, "Sandbox launcher failed.");

  // A call the user stopped fails with its reason as plain result text and no error.
  const stopped = getWorkbenchMcpShellCommandItem(shellMcpItem({
    error: null,
    result: { _meta: null, content: [{ type: "text", text: "The user stopped this command after 54s." }], structuredContent: null },
    status: "failed",
  }), PROJECT_ROOT);
  assert.ok(stopped);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.aggregatedOutput, "The user stopped this command after 54s.");

  assert.equal(getWorkbenchMcpShellCommandItem(shellMcpItem({
    result: {
      _meta: null,
      content: [{ type: "text", text: "malformed" }],
      structuredContent: { exitCode: 0 },
    },
    status: "completed",
  }), PROJECT_ROOT), null);
});

test("an expired wb shell still reads as its command, and a wait still collects it", () => {
  const expiredShell = shellMcpItem({ durationMs: 9_000, resultExpiredAt: 1_000, status: "completed" });
  const shell = getWorkbenchMcpShellCommandItem(expiredShell, PROJECT_ROOT);
  assert.ok(shell);
  assert.equal(shell.command, "Get-ChildItem src");
  assert.equal(shell.resultExpiredAt, 1_000);
  assert.equal(getThreadCommandExecutionOutcome(shell.status, shell.exitCode), "completed");

  const wait = shellMcpItem({
    arguments: { shellId: "shell-one" }, id: "wait-one", resultExpiredAt: 2_000, status: "completed", tool: "shell_wait",
  });
  const target = readWorkbenchShellWaitTarget(wait, { fallbackCwd: PROJECT_ROOT, liveCommand: null, shellRow: expiredShell });
  assert.ok(target);
  const collected = getWorkbenchMcpShellWaitCommandItem(wait, target);
  assert.equal(collected.command, "Get-ChildItem src");
  assert.equal(collected.resultExpiredAt, 2_000);
  assert.equal(getWorkbenchShellWaitSummaryDisplay(collected.shellWait), null);

  // Out of view with nothing naming its command, the wait still draws as a wait, naming the shell it collected.
  const unnamedTarget = readWorkbenchShellWaitTarget(wait, { fallbackCwd: PROJECT_ROOT, liveCommand: null, shellRow: undefined });
  assert.ok(unnamedTarget);
  assert.equal(unnamedTarget.command, null);
  const unnamed = getWorkbenchMcpShellWaitCommandItem(wait, unnamedTarget);
  assert.equal(unnamed.resultExpiredAt, 2_000);
  const summary = getWorkbenchShellWaitSummaryDisplay(unnamed.shellWait);
  assert.ok(summary);
  assert.equal(summary.summaryText, "Waited for yielded call shell-one");
  assert.equal(summary.ongoingSummaryText, "Waiting for yielded call shell-one");
});

test("a wait on a yielded call that is no shell reads as that call, never as a shell command", () => {
  const wait = shellMcpItem({
    arguments: { shellId: "call-one" }, id: "wait-one", status: "completed", tool: "shell_wait",
    result: { _meta: null, content: [{ type: "text", text: "navigated" }], structuredContent: { call: "browser/navigate" } },
  });
  assert.equal(readWorkbenchShellWaitTarget(wait, { fallbackCwd: PROJECT_ROOT, liveCommand: null, shellRow: undefined }), null);
  const summary = getWorkbenchMcpCommandDisplay({ argumentsValue: wait.arguments, item: wait, server: wait.server, tool: wait.tool });
  assert.equal(summary?.summaryText, "Waited for browser/navigate");
});

test("wb shell evidence keeps the expensive mark and the queue time its result recorded", () => {
  assert.equal(getWorkbenchMcpShellCommandItem(shellMcpItem(), PROJECT_ROOT)?.expensive, undefined);
  const queued = getWorkbenchMcpShellCommandItem(shellMcpItem({ arguments: { command: "cargo build", expensive: true } }), PROJECT_ROOT);
  assert.equal(queued?.expensive, true);
  assert.equal(queued?.queuedMs, undefined);
  const finished = getWorkbenchMcpShellCommandItem(shellMcpItem({
    arguments: { command: "cargo build", expensive: true },
    durationMs: 90_000,
    result: {
      _meta: null,
      content: [{ type: "text", text: "Exit code: 0" }],
      structuredContent: { cwd: PROJECT_ROOT, exitCode: 0, queuedMs: 30_000, shell: "pwsh", stderr: "", stdout: "" },
    },
    status: "completed",
  }), PROJECT_ROOT);
  assert.equal(finished?.expensive, true);
  assert.equal(finished?.queuedMs, 30_000);
});

test("explicit shell launchers override command display hints", () => {
  const display = getThreadCommandDisplay({
    command: "bash -lc 'find src -type f'",
    commandActions: [],
    cwd: PROJECT_ROOT,
    shell: "pwsh",
  });

  assert.equal(display.shell, "bash");
});

test("failed Recall MCP calls use the generic error renderer", () => {
  const recallRoute = getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "wb", tool: "thread_recall" });
  const gitRoute = getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "wb", tool: "git_arc_compare" });
  const waitRoute = getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "wbex", tool: "git_arc_wait" });
  const proposalWaitRoute = getWorkbenchMcpCommandRoute({
    argumentsValue: { proposalId: "proposal-one" }, server: "wbex", tool: "git_arc_wait",
  });

  assert.equal(shouldUseWorkbenchMcpSpecializedRenderer(recallRoute, false), true);
  assert.equal(shouldUseWorkbenchMcpSpecializedRenderer(recallRoute, true), false);
  assert.equal(shouldUseWorkbenchMcpSpecializedRenderer(gitRoute, true), true);
  assert.equal(shouldUseWorkbenchMcpSpecializedRenderer(waitRoute, true), true);
  assert.equal(shouldUseWorkbenchMcpSpecializedRenderer(proposalWaitRoute, true), false);
  const statusRoute = getWorkbenchMcpCommandRoute({ argumentsValue: { status: "blocked" }, server: "wbex", tool: "thread_state" });
  assert.equal(shouldUseWorkbenchMcpSpecializedRenderer(statusRoute, true), true);
});

test("Thread Recall CLI and MCP routes preserve the same useful intent", () => {
  const command = 'wb thread recall search --thread thread-one --query "cache invalidation" --kind commentary --before opaque-ref';
  const cliIntent = parseWorkbenchThreadRecallCommand(command);
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: {
      before: "opaque-ref",
      kinds: ["commentary"],
      query: "cache invalidation",
      threadId: "thread-one",
    },
    server: "wb",
    tool: "thread_recall_search",
  });

  assert.deepEqual(cliIntent, { action: "search", query: "cache invalidation" });
  assert.equal(route?.kind, "specialized");
  if (route?.kind !== "specialized" || route.operation.kind !== "threadRecall") {
    assert.fail("Expected a specialised Thread Recall route.");
  }
  assert.deepEqual(route.operation.operation, cliIntent);

  const display = getThreadCommandDisplay({
    command,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.deepEqual(codeOperands(display.summaryParts), ["cache invalidation"]);
  assert.doesNotMatch(display.summaryText, /opaque-ref|thread-one/u);
});

test("Thread Recall record reads do not expose refs or cursors in summaries", () => {
  const display = getThreadCommandDisplay({
    command: "wb thread recall expand --ref record-ref --cursor opaque-cursor",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.deepEqual(parseWorkbenchThreadRecallCommand(display.unwrappedCommand), {
    action: "expand",
    query: null,
  });
  assert.doesNotMatch(display.summaryText, /record-ref|opaque-cursor/u);
});

test("Thread Recall result summaries expose useful captured-result statistics", () => {
  const display = getWorkbenchThreadRecallSummaryDisplay(
    { action: "search", query: "cache invalidation" },
    {
      recordCount: 5,
      recordCounts: { agent: 3, plan: 0, proof: 0, questionnaire: 0, user: 2 },
      searchMatches: { shown: 5, total: 20 },
    },
  );

  assert.deepEqual(codeOperands(display.summaryParts), ["cache invalidation"]);
  assert.match(display.summaryText, /\b20\b/u);
  assert.match(display.summaryText, /\b5\b/u);
  assert.notEqual(
    display.summaryText,
    getWorkbenchThreadRecallSummaryDisplay(
      { action: "search", query: "cache invalidation" },
      {
        recordCount: 0,
        recordCounts: { agent: 0, plan: 0, proof: 0, questionnaire: 0, user: 0 },
        searchMatches: { shown: 0, total: 0 },
      },
    ).summaryText,
  );
});

test("PowerShell ripgrep summaries do not treat an uppercase context value as the query", () => {
  const display = getThreadCommandDisplay({
    command: String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command 'rg -n -C 8 "rotate|selectedHarness|onHarness|HarnessIcon|harness" app/client/components/workbench.tsx | Select-Object -First 180'`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(display.claimedBy, "powershell.search-rg,powershell.select-object-limit");
  assert.deepEqual(codeOperands(display.summaryParts), ["rotate|selectedHarness|onHarness|HarnessIcon|harness"]);
  assert.deepEqual(pathOperands(display.summaryParts), ["app/client/components/workbench.tsx"]);
  assert.equal(display.summaryStats.searchedFiles, 1);
});

test("PowerShell ripgrep summaries preserve lowercase count flags as non-consuming", () => {
  const display = getThreadCommandDisplay({
    command: "pwsh -Command 'rg -n -c needle app/client/components/workbench.tsx'",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(display.claimedBy, "powershell.search-rg");
  assert.deepEqual(codeOperands(display.summaryParts), ["needle"]);
  assert.deepEqual(pathOperands(display.summaryParts), ["app/client/components/workbench.tsx"]);
});

test("PowerShell launcher switches before -Command do not change the unwrapped command", () => {
  const display = (command: string) => getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
  const plain = display("pwsh -Command 'rg -n -c needle app/client/components/workbench.tsx'");
  const switched = display("pwsh -NoProfile -NonInteractive -Command 'rg -n -c needle app/client/components/workbench.tsx'");
  assert.equal(switched.unwrappedCommand, plain.unwrappedCommand);
  assert.equal(switched.shell, "pwsh");
  assert.equal(switched.claimedBy, plain.claimedBy);
});

test("typed ripgrep summaries exactly match the shell ripgrep presentation", () => {
  const cases = [
    {
      args: ["-n", "-C", "3", "needle|thread", "app/client/components/workbench.tsx"],
      command: String.raw`pwsh -Command 'rg -n -C 3 "needle|thread" app/client/components/workbench.tsx'`,
    },
    {
      args: ["-n", "-e", String.raw`needle\(thread`, "webapp/daemon"],
      command: String.raw`pwsh -Command 'rg -n -e "needle\(thread" webapp/daemon'`,
    },
    {
      args: ["-n", "-g", "*.ts", "needle", "app/workbench"],
      command: String.raw`pwsh -Command 'rg -n -g "*.ts" needle app/workbench'`,
    },
    {
      args: ["needle"],
      command: String.raw`pwsh -Command 'rg needle'`,
    },
    {
      args: ["-F", "needle|thread", "webapp"],
      command: String.raw`pwsh -Command 'rg -F "needle|thread" webapp'`,
    },
  ];

  for (const { args, command } of cases) {
    const shell = getThreadCommandDisplay({
      command,
      commandActions: [],
      cwd: PROJECT_ROOT,
      projectRootPath: PROJECT_ROOT,
    });
    const mcp = getWorkbenchMcpCommandDisplay({
      argumentsValue: { args },
      context: { cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT },
      server: "wb",
      tool: "rg",
    });
    assert.ok(mcp, command);
    assert.deepEqual(mcp.summaryParts, shell.summaryParts, command);
    assert.deepEqual(mcp.ongoingSummaryParts, shell.ongoingSummaryParts, command);
    assert.deepEqual(mcp.summaryStats, shell.summaryStats, command);
  }
});

test("typed ripgrep summaries never mistake supported flag values for search operands", () => {
  const cases = [
    { args: ["--max-results", "100", "needle", "src"], pattern: "needle", path: "src" },
    { args: ["-nd", "3", "needle", "docs"], pattern: "needle", path: "docs" },
    { args: ["--color", "always", "needle", "shared"], pattern: "needle", path: "shared" },
  ];

  for (const { args, pattern, path } of cases) {
    const display = getWorkbenchMcpCommandDisplay({
      argumentsValue: { args },
      context: { cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT },
      server: "wb",
      tool: "rg",
    });
    assert.ok(display);
    assert.deepEqual(display.summaryParts.filter(part => part.type === "pattern").map(part => part.pattern), [pattern]);
    assert.deepEqual(pathOperands(display.summaryParts), [path]);
  }
});

test("typed ripgrep file summaries never mistake supported flag values for paths", () => {
  const display = getWorkbenchMcpCommandDisplay({
    argumentsValue: { args: ["--files", "--max-results", "100", "src"] },
    context: { cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT },
    server: "wb",
    tool: "rg",
  });

  assert.ok(display);
  assert.deepEqual(pathOperands(display.summaryParts), ["src"]);
  assert.equal(display.summaryParts.some(part => part.type === "pattern"), false);
});

test("typed ripgrep file listings expose their precise target path", () => {
  const target = "C:/git/web/workbench/.workbench/worktrees/convex-lab/webapp/convex";
  const display = getWorkbenchMcpCommandDisplay({
    argumentsValue: { args: ["--files", target, ""] },
    context: { cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT },
    server: "wb",
    tool: "rg",
  });

  assert.ok(display);
  assert.deepEqual(displayPartKinds(display.summaryParts), ["plain", "plain", "path"]);
  assert.deepEqual(displayPartKinds(display.ongoingSummaryParts), ["plain", "plain", "path"]);
  assert.deepEqual(pathOperands(display.summaryParts), [".workbench/worktrees/convex-lab/webapp/convex"]);
  assert.deepEqual(codeOperands(display.summaryParts), []);
  assert.equal(display.summaryStats.searchedFiles, 1);
});

test("Workbench message and subagent commands use distinct semantic parsers", () => {
  assert.deepEqual(parseWorkbenchSubagentCommand("wb subagent wait --id child-thread"), {
    action: "wait",
    message: null,
    name: null,
    profileId: null,
    targets: [{ kind: "id", value: "child-thread" }],
    title: null,
  });
  assert.deepEqual(parseWorkbenchSubagentCommand("wb subagent stop --id='child-thread'"), {
    action: "stop",
    message: null,
    name: null,
    profileId: null,
    targets: [{ kind: "id", value: "child-thread" }],
    title: null,
  });
  assert.deepEqual(parseWorkbenchSubagentCommand("wb subagent wait --id child-thread; Write-Output done"), {
    action: "wait",
    message: null,
    name: null,
    profileId: null,
    targets: [{ kind: "id", value: "child-thread" }],
    title: null,
  });
  assert.deepEqual(parseWorkbenchSubagentCommand("wb subagent profiles"), {
    action: "profiles",
    message: null,
    name: null,
    profileId: null,
    targets: [],
    title: null,
  });
  assert.deepEqual(parseWorkbenchMessageCommand('wb message --thread "review target" --message "Progress note"'), {
    message: "Progress note",
    target: { kind: "thread", value: "review target" },
  });
  assert.equal(parseWorkbenchSubagentCommand("wb thread recall --thread child-thread"), null);

  const display = getThreadCommandDisplay({
    command: "wb subagent wait --id child-thread",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(display.claimedBy, "workbench-cli.subagent");

  const multiplexedDisplay = getThreadCommandDisplay({
    command: "wb subagent wait --id child-thread --id other-child",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(multiplexedDisplay.claimedBy, "workbench-cli.subagent");

});

test("Workbench subagent parser preserves ordered name and id targets", () => {
  assert.deepEqual(
    parseWorkbenchSubagentCommand("wb subagent wait --name Hikari --id child-thread --name Momo"),
    {
      action: "wait",
      message: null,
      name: null,
      profileId: null,
      targets: [
        { kind: "name", value: "Hikari" },
        { kind: "id", value: "child-thread" },
        { kind: "name", value: "Momo" },
      ],
      title: null,
    },
  );
  assert.deepEqual(parseWorkbenchSubagentCommand("wb subagent settle --name Hikari --id child-thread"), {
    action: "settle",
    message: null,
    name: null,
    profileId: null,
    targets: [
      { kind: "name", value: "Hikari" },
      { kind: "id", value: "child-thread" },
    ],
    title: null,
  });

});

test("Workbench subagent parser preserves valid PowerShell here-string messages", () => {
  const message = "First line\n\n- Preserve **Markdown**\n- Keep `C:\\stories\\book.md` linked";
  for (const [opener, closer] of [["@'", "'@"], ['@"', '"@']] as const) {
    const command = `wb subagent create --profile safety-profile --name Hikari --title "Audit instructions" --message ${opener}\n${message}\n${closer}`;
    assert.deepEqual(parseWorkbenchSubagentCommand(command), {
      action: "create",
      message,
      name: "Hikari",
      profileId: "safety-profile",
      targets: [],
      title: "Audit instructions",
    });
  }
});

test("Workbench task title commands distinguish standalone sets from grouped reads", () => {
  assert.deepEqual(parseWorkbenchTaskTitleCommand('wb task set --title "Trace cache invalidation"'), {
    action: "set",
    title: "Trace cache invalidation",
  });
  assert.deepEqual(parseWorkbenchTaskTitleCommand("wb task get"), { action: "get" });
  assert.equal(parseWorkbenchTaskTitleCommand("wb thread title get"), null);
  assert.equal(parseWorkbenchTaskTitleCommand("wb task get unexpected"), null);

  const titleSet = getThreadCommandDisplay({
    command: 'wb task set --title "Trace cache invalidation"',
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(titleSet.claimedBy, "workbench-cli.task-title-set");
  assert.equal(titleSet.omitFromDisplay, true);
  assert.deepEqual(titleSet.summaryParts, []);

  const titleGet = getThreadCommandDisplay({
    command: "wb task get",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(titleGet.claimedBy, "workbench-cli.task-title-get");
});

test("Workbench task completion commands match across command shapes", () => {
  const completed = getThreadCommandDisplay({
    command: "wb task completed",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(completed.claimedBy, "workbench-cli.task-status");

  const wrapped = getThreadCommandDisplay({
    command: String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command 'wb task blocked'`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(wrapped.claimedBy, "workbench-cli.task-status");

  assert.deepEqual(parseWorkbenchTaskStatusCommand("escaped wrapper", [
    { type: "unknown", command: "wb task completed" },
  ]), { status: "completed" });
  assert.equal(parseWorkbenchTaskStatusCommand("wb thread status --status completed"), null);
  assert.equal(parseWorkbenchTaskStatusCommand("wb task completed unexpected"), null);
});

test("Workbench subagent create commands expose metadata through PowerShell wrappers", () => {
  const createCommand = 'wb subagent create --profile "safety-profile" --name Maribel --title "Review bridge reloads" --message "Check cancellation and pending waiters" --user-visible-simple-version "Asked Maribel to review bridge reloads."';
  assert.deepEqual(parseWorkbenchSubagentCommand(createCommand), {
    action: "create",
    message: "Check cancellation and pending waiters",
    name: "Maribel",
    profileId: "safety-profile",
    targets: [],
    title: "Review bridge reloads",
    userVisibleSimpleVersion: "Asked Maribel to review bridge reloads.",
  });
  const wrappedCreateDisplay = getThreadCommandDisplay({
    command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '${createCommand}'`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(wrappedCreateDisplay.claimedBy, "workbench-cli.subagent");

  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: {
      message: "Check cancellation and pending waiters",
      name: "Maribel",
      profileId: "safety-profile",
      title: "Review bridge reloads",
      userVisibleSimpleVersion: "Asked Maribel to review bridge reloads.",
    },
    server: "wbex",
    tool: "subagent_create",
  });
  assert.equal(route?.kind, "specialized");
  if (route?.kind === "specialized" && route.operation.kind === "subagent") {
    assert.equal(route.operation.operation.userVisibleSimpleVersion, "Asked Maribel to review bridge reloads.");
  }
});

test("Workbench subagent commands prefer clean semantic actions over escaped PowerShell wrappers", () => {
  const semanticCommand = 'wb subagent create --profile 48444e25-57b2-474b-80de-f842bb511762 --name Nell --title "Book 1 chapters 60 through 84 note pass" --message "# Read the notes\n\n- Preserve **Markdown**\n- Keep `C:\\stories\\book.md` linked"';
  const wrappedCommand = String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command "wb subagent create --profile 48444e25-57b2-474b-80de-f842bb511762 --name Nell --title \"Book 1 chapters 60 through 84 note pass\" --message \"# Read the notes...\""`;

  assert.deepEqual(parseWorkbenchSubagentCommand(wrappedCommand, [
    { type: "unknown", command: "Get-Location" },
    { type: "unknown", command: semanticCommand },
  ]), {
    action: "create",
    message: "# Read the notes\n\n- Preserve **Markdown**\n- Keep `C:\\stories\\book.md` linked",
    name: "Nell",
    profileId: "48444e25-57b2-474b-80de-f842bb511762",
    targets: [],
    title: "Book 1 chapters 60 through 84 note pass",
  });
});

test("Workbench subagent list gets dedicated metadata labels", () => {
  assert.deepEqual(parseWorkbenchSubagentCommand("wb subagent list --limit 20"), {
    action: "list",
    message: null,
    name: null,
    profileId: null,
    targets: [],
    title: null,
  });
  const listDisplay = getThreadCommandDisplay({
    command: "wb subagent list",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(listDisplay.claimedBy, "workbench-cli.subagent");
});

test("command execution outcomes preserve lifecycle semantics", () => {
  assert.equal(getThreadCommandExecutionOutcome("inProgress", null), "inProgress");
  assert.equal(getThreadCommandExecutionOutcome("failed", 124), "timedOut");
  assert.equal(getThreadCommandExecutionOutcome("completed", 124), "timedOut");
  assert.equal(getThreadCommandExecutionOutcome("failed", 1), "failed");
  assert.equal(getThreadCommandExecutionOutcome("declined", null), "declined");
  assert.equal(getThreadCommandExecutionOutcome("completed", 0), "completed");
});

test("raw commands preserve the command operand across lifecycle displays", () => {
  const display = getThreadCommandDisplay({
    command: "mystery-command --flag",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(display.claimedBy, null);
  assert.equal(display.summaryKind, "raw");
  assert.deepEqual(displayPartKinds(display.summaryParts), ["code"]);
  // Running and failed rows say so by shimmer and red, so the raw command stays its own text.
  assert.deepEqual(display.ongoingSummaryParts, display.summaryParts);
  assert.deepEqual(getThreadCommandOutcomeDisplay(display, "failed").summaryParts, display.summaryParts);
  assert.deepEqual(codeOperands(display.summaryParts), ["mystery-command --flag"]);
  assert.deepEqual(codeOperands(getThreadCommandOutcomeDisplay(display, "timedOut").summaryParts), ["mystery-command --flag"]);
});

test("Workbench Git commands route to bounded selection, commit, plan, and arc owners", () => {
  const selection = getThreadCommandDisplay({
    command: "wb git add --worktree C:/workspace/.worktrees/lab -- src/file.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(selection.claimedBy, "workbench-git.selection");

  const commit = getThreadCommandDisplay({
    command: 'wb git commit --worktree C:/workspace/.worktrees/lab --title "A bounded commit"',
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(commit.claimedBy, "workbench-git.commit");

  const diff = getThreadCommandDisplay({
    command: "wb git arc diff -- src/file.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(diff, "git-arc.diff");

  const plan = getThreadCommandDisplay({
    command: "wb git plan claims -m Update -- src/file.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(plan, "git-arc.plan");

  const legacyCheckpoint = getThreadCommandDisplay({
    command: "wb git checkpoint plan",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.doesNotMatch(String(legacyCheckpoint.claimedBy), /git-(?:checkpoint|arc|plan)/u);

  const addition = getThreadCommandDisplay({
    command: "wb git arc claims --inherit -- src/new.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(addition, "git-arc.claims");

  const adoption = getThreadCommandDisplay({
    command: "wb git arc claims --inherit -- '*src/dirty.ts'",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(adoption, "git-arc.claims");

  for (const step of ["start --operations-json ops.json", "view --diff src/a.ts:3", "apply", "revert", "end"]) {
    const edit = getThreadCommandDisplay({ command: `wb git arc edit ${step}`, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
    assertRouteOnlyDisplay(edit, "git-arc.edit");
  }
  assert.equal(parseGitArcCommand("wb git arc edit apply")?.editStep, "apply");
  assert.equal(parseGitArcCommand("wb git arc edit unknown"), null);

  const removal = getThreadCommandDisplay({
    command: "wb git arc claims --inherit -- -src/old.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(removal, "git-arc.claims");

  const release = getThreadCommandDisplay({
    command: "wb git arc release --disown",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(release, "git-arc.release");
  assert.deepEqual(parseGitArcCommand("wb git arc release --disown"), {
    action: "release",
    disown: true,
    intentName: null,
    paths: [],
    ref: null,
  });
  assert.deepEqual(parseGitArcCommand("wb git arc stash"), {
    action: "stash",
    intentName: null,
    paths: [],
    ref: null,
  });
  assert.deepEqual(parseGitArcCommand("wb git arc unstash"), {
    action: "unstash",
    intentName: null,
    paths: [],
    ref: null,
  });
  assert.equal(parseGitArcCommand("wb git arc stash -- src/file.ts"), null);
  assert.deepEqual(parseGitArcCommand("wb git stash arc"), parseGitArcCommand("wb git arc stash"));
  assert.deepEqual(parseGitArcCommand("wb git stash dirt --name perf-a -- src/a.ts"), {
    action: "stashDirt", dirtStash: "perf-a", intentName: null, paths: ["src/a.ts"], ref: null,
  });
  assert.deepEqual(parseGitArcCommand("wb git unstash dirt --name perf-a --discard"), {
    action: "unstashDirt", dirtStash: "perf-a", discard: true, intentName: null, paths: [], ref: null,
  });
  assert.equal(parseGitArcCommand("wb git stash dirt --name perf-a"), null, "a dirt stash names its files");
  assert.equal(parseGitArcCommand("wb git unstash dirt -- src/a.ts"), null);

  const start = getThreadCommandDisplay({
    command: "wb git arc start --ref abc",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(start, "git-arc.start");

  const compare = getThreadCommandDisplay({
    command: "wb git arc compare -- src/file.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(compare, "git-arc.compare");

  const proposal = getThreadCommandDisplay({
    command: "wb git arc propose --title Title -- src/file.ts",
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assertRouteOnlyDisplay(proposal, "git-arc.propose");

  assert.deepEqual(parseGitCheckpointCompareOutput([
    "Workbench arc comparison",
    "M\t+4\t-2\tsrc/file.ts",
  ].join("\n")), [{ additions: 4, deletions: 2, path: "src/file.ts", status: "M" }]);
  assert.equal(parseGitCheckpointProposalId("Workbench arc proposal: proposal-one\n"), "proposal-one");
  assert.deepEqual(parseGitCheckpointCommitCommand(
    'wb git arc propose --title "Polish checkpoint cards" --description "Keep quoted context useful." -- src/one.ts "src/two words.ts"',
  ), {
    description: "Keep quoted context useful.",
    mode: "commit",
    paths: ["src/one.ts", "src/two words.ts"],
    title: "Polish checkpoint cards",
  });
  assert.deepEqual(parseGitCheckpointCommitCommand(
    "wb git arc propose --root web --title Title -- src/client.ts",
  ), {
    description: "",
    mode: "commit",
    paths: ["src/client.ts"],
    rootId: "web",
    title: "Title",
  });
  assert.deepEqual(parseGitCheckpointCommitCommand(
    'wb git arc propose --amend --title "Amend title" --description "Amend description" --fresh-title "Fresh title" --fresh-description "Fresh description" -- src/client.ts',
  ), {
    description: "Amend description",
    freshDescription: "Fresh description",
    freshTitle: "Fresh title",
    mode: "amend",
    paths: ["src/client.ts"],
    title: "Amend title",
  });
  assert.deepEqual(parseGitCheckpointCommitCommand(
    'wb git arc propose --amend proposal-one --title "Legacy amend title"',
  ), {
    description: "",
    mode: null,
    paths: [],
    title: "Legacy amend title",
  });
  assert.deepEqual(parseGitCheckpointCommitCommand("wb git arc propose --amend proposal-one"), {
    description: "",
    mode: null,
    paths: [],
    title: "",
  });
  assert.equal(parseGitCheckpointCommitCommand("wb git arc propose -- src/one.ts"), null);
  assert.equal(parseGitCheckpointCommitCommand("wb git checkpoint commit --sha abc --m Title -- src/one.ts"), null);
});

test("Git arc diff parsing excludes the human inspection trailer", () => {
  const changes = parseGitCheckpointDiffOutput([
    "diff --git a/src/file.ts b/src/file.ts",
    "--- a/src/file.ts",
    "+++ b/src/file.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "Workbench arc diff notes:",
    "Unclaimed workspace dirt modified since this thread was created:",
    "- src/unclaimed.ts",
    "More diff files remain. Repeat this command with `--page 2`.",
  ].join("\n"));

  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.path, "src/file.ts");
  assert.doesNotMatch(changes[0]?.diff ?? "", /Unclaimed workspace dirt|--page 2/u);
});

test("current-plan and proposal-lifecycle commands expose route-only matcher claims", () => {
  const cases = [
    ["wb git plan claims --inherit -- src/a.ts", "git-arc.plan"],
    ["wb git plan claims --inherit -- -src/a.ts", "git-arc.plan"],
    ["wb git plan claims --inherit -- '*src/dirty.ts'", "git-arc.plan"],
    ["wb git plan start -m Continue -- src/a.ts", "git-arc.plan-start"],
    ["wb git arc rescind --proposal proposal-one", "git-arc.rescind"],
  ] as const;
  for (const [command, claimedBy] of cases) {
    const display = getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
    assertRouteOnlyDisplay(display, claimedBy);
  }

  assert.deepEqual(parseGitArcCommand("wb git plan claims --inherit -- src/a.ts -src/old.ts '*src/dirty.ts'"), {
    action: "plan", intentName: null, paths: ["src/a.ts"], removePaths: ["src/old.ts"], adoptPaths: ["src/dirty.ts"], ref: null,
  });
  assert.deepEqual(parseGitArcCommand("wb git plan start --inherit"), {
    action: "planStart", intentName: null, paths: [], removePaths: [], adoptPaths: [], ref: null,
  });
  assert.deepEqual(parseGitArcCommand("wb git arc rescind --proposal proposal-one"), {
    action: "rescind", intentName: null, paths: [], proposalId: "proposal-one", ref: null,
  });
  assert.equal(getGitArcMatcherAction("powershell,git-arc.plan"), "plan");

  const wrappedPlanRemove = getThreadCommandDisplay({
    command: String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command 'wb git plan claims --inherit -- -src/a.ts'`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });
  assert.equal(wrappedPlanRemove.claimedBy, "git-arc.plan");
  assert.equal(getGitArcMatcherAction(wrappedPlanRemove.claimedBy), "plan");
});

test("unrecognised Git arc requests retain a bounded presentation without invented intent", () => {
  for (const [command, tool] of [
    ["wb git arc unrecognised -- src/a.ts", "git_arc_unrecognised"],
    ["wb git plan unrecognised -- src/a.ts", "git_plan_unrecognised"],
  ]) {
    const display = getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
    assert.equal(getGitArcMatcherAction(display.claimedBy), "unknown");
    const route = getWorkbenchMcpCommandRoute({ argumentsValue: { paths: ["src/a.ts"] }, server: "wb", tool });
    assert.equal(route?.kind, "specialized");
    if (route?.kind !== "specialized" || route.operation.kind !== "gitArc") throw new Error("Expected Git arc presentation.");
    assert.equal(route.operation.operation.action, "unknown");
    assert.deepEqual(route.operation.operation.paths, []);
  }
  assert.equal(getWorkbenchMcpCommandRoute({ argumentsValue: {}, server: "other", tool: "git_arc_unrecognised" }), null);
});

test("wb help requests read as help for the command they ask about, before any command's own matcher", () => {
  for (const [command, subject] of [
    ["wb git arc edit --help", "wb git arc edit"],
    ["wb todo --help", "wb todo"],
    ["wb.cmd rm --help", "wb.cmd rm"],
    ["wb --help", "wb"],
  ]) {
    const display = getThreadCommandDisplay({ command, commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
    assert.equal(display.claimedBy, "workbench-cli.help", command);
    assert.equal(display.summaryText, `Read help for ${subject}`, command);
    assert.equal(display.summaryStats.readFiles, 1, command);
  }
  // A literal `--help` after the separator is an argument, not a help request.
  const todo = getThreadCommandDisplay({ command: "wb todo -- explain --help flags", commandActions: [], cwd: PROJECT_ROOT, projectRootPath: PROJECT_ROOT });
  assert.notEqual(todo.claimedBy, "workbench-cli.help");
});

test("PowerShell-wrapped arc proposals preserve escaped titles, descriptions, and apostrophes", () => {
  const display = getThreadCommandDisplay({
    command: String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command "wb git arc propose --title \"Group thread context menu controls\" --description \"Add grouped controls and preserve Chiri's lifecycle status.\""`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(display.claimedBy, "git-arc.propose");
  assert.deepEqual(parseGitCheckpointCommitCommand(display.unwrappedCommand), {
    description: "Add grouped controls and preserve Chiri's lifecycle status.",
    mode: "commit",
    paths: [],
    title: "Group thread context menu controls",
  });
});

test("PowerShell literal here-string proposal setup renders and preserves Markdown intent", () => {
  const description = [
    "- move thread Git out of Next and serialize worktree mutations",
    "- preserve proposals, claims, and selected index state until publication succeeds",
  ].join("\n");
  const display = getThreadCommandDisplay({
    command: String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command "$description = @'
${description}
'@
wb git arc propose --replace proposal-one --title \"make arc Git transactions consistent\" --description $description"`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(
    display.claimedBy,
    "powershell.hide-literal-here-string-assignment,git-arc.propose",
  );
  assert.equal(display.omitFromDisplay, true);
  assert.deepEqual(display.summaryParts, []);
  assert.match(display.ongoingSummaryText, /^Proposing\b/u);
  assert.deepEqual(parseGitCheckpointCommitCommand(display.unwrappedCommand), {
    description,
    mode: null,
    paths: [],
    title: "make arc Git transactions consistent",
  });
});

test("PowerShell interpolated here-string proposal setup remains raw", () => {
  const display = getThreadCommandDisplay({
    command: String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command "$description = @\"
- include $dynamicValue
\"@
wb git arc propose --title \"dynamic proposal\" --description $description"`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(display.claimedBy, null);
  assert.equal(display.summaryKind, "raw");
});

test("PowerShell numbered reads resolve a preceding literal path assignment", () => {
  const display = getThreadCommandDisplay({
    command: String.raw`"c:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '$p='"'"'app\\client\\workbench\\thread\\command-matchers\\workbench-cli.ts'"'"'; $c=Get-Content $p; $c[80..116]'`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(display.claimedBy, "powershell.hide-trivial-assignment,powershell.read-numbered-lines");
  assert.deepEqual(pathOperands(display.summaryParts), [
    "app/client/workbench/thread/command-matchers/workbench-cli.ts",
  ]);
  assert.deepEqual(pathOperands(display.ongoingSummaryParts), [
    "app/client/workbench/thread/command-matchers/workbench-cli.ts",
  ]);
});

test("PowerShell numbered reads invalidate a literal path after dynamic reassignment", () => {
  const display = getThreadCommandDisplay({
    command: String.raw`"c:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '$p='"'"'safe.ts'"'"'; $p="$other"; $c=Get-Content $p; $c[0..1]'`,
    commandActions: [],
    cwd: PROJECT_ROOT,
    projectRootPath: PROJECT_ROOT,
  });

  assert.equal(
    display.claimedBy,
    "powershell.hide-trivial-assignment,powershell.hide-trivial-assignment,powershell.read-numbered-lines",
  );
  assert.deepEqual(pathOperands(display.summaryParts), ["$p"]);
  assert.deepEqual(pathOperands(display.ongoingSummaryParts), ["$p"]);
});
