/* Exports: none. Tests cover wb parsing, questionnaire JSON, paged arc output, launcher transport and response text. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import WorkbenchAgentCommandLogger from "../../../agent/WorkbenchAgentCommandLogger";
import WorkbenchBootstrapCommand from "../../../../../package/WorkbenchBootstrapCommand.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import WorkbenchAgentCommandController from "../../../agent/WorkbenchAgentCommandController.ts";
import CodexToolsController from "../../../providers/codex/CodexToolsController";
import { NativeThreadIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchAgentCliEnvironment from "../../../agent/WorkbenchAgentCliEnvironment.ts";
import { LAUNCHER_SIDECAR_ARTIFACT } from "workbench-shared/native/native-sidecar-artifacts";
import { verifyNativeSidecarArtifact } from "workbench-shared/native/native-sidecar-artifact";
import NativeArtifactStage from "workbench-shared/process/NativeArtifactStage";
import {
  listWorkbenchAgentCliCommandDescriptors,
  parseWorkbenchAgentCliCommand,
  type WorkbenchAgentCliRequest,
} from "./workbench-agent-cli-commands.ts";
import { adaptWorkbenchAgentCliResponse } from "./workbench-agent-cli-responses.ts";
import { parseGitArcFailureReceipt } from "workbench-shared/workbench/git/git-arc-failures";
import { parseGitArcEditText } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { parseGitArcReceipt } from "workbench-shared/workbench/git/git-arc-receipts";
import { parseGitArcStatus } from "workbench-shared/workbench/git/git-arc-status";
import { renderGitArcResponse } from "./git-arc-output.ts";
import { listWorkbenchAgentCommands } from "../commands/workbench-agent-command-registry.ts";
import { publishDaemonEndpoint } from "workbench-shared/process/workbench-daemon-endpoint";
import type { WorkbenchDaemonEndpoint } from "workbench-shared/http/workbench-daemon-endpoint";
import { WORKBENCH_PARENT_ONLY_TOOLS } from "workbench-shared/workbench/commands/workbench-tool-audience";
import { issueWorkbenchRunToken, WORKBENCH_RUN_TOKEN_ENV } from "../../../exec/workbench-run-tokens";

const execFileAsync = promisify(execFile);
const hookWorkbenchThreadId = "00000000-0000-4000-8000-000000000101";
const hookNativeThreadId = "00000000-0000-4000-8000-000000000102";
const recalledThreadId = "00000000-0000-4000-8000-000000000103";
const gatedThreadId = "00000000-0000-4000-8000-000000000104";

function execFileWithInput(command: string, args: string[], input: string, options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ exitCode: number; stderr: string; stdout: string }>((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let stdout = "";
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode: exitCode ?? -1, stderr, stdout }));
    child.stdin.end(input);
  });
}
const gitArcOptions = { callerThreadId: "thread-1", cwd: "C:/workspace" };

test("message wait admits mixed sender targets through CLI and MCP with a stable invocation identity", async () => {
  const context = { callerHarness: "codex", callerThreadId: "caller", cwd: "C:/workspace", knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false };
  const parsed = await parseWorkbenchAgentCliCommand([
    "message", "wait", "--thread", "first", "--name", "luna", "--thread", "second",
  ], context);
  assert.equal(parsed.kind, "request");
  assert.equal(parsed.request.path, "/api/message/wait");
  assert.deepEqual(parsed.request.body?.threadIds, ["first", "second"]);
  assert.deepEqual(parsed.request.body?.names, ["luna"]);
  assert.equal(parsed.request.body?.callerThreadId, "caller");
  assert.equal(typeof parsed.request.body?.waitId, "string");
  const definition = listWorkbenchAgentCommands().find(command => command.words.join(" ") === "message wait");
  assert.ok(definition);
  const mcp = await definition.buildRequestFromJson({ threadIds: ["first", "second"], names: ["luna"] }, context);
  assert.equal(mcp.path, parsed.request.path);
  assert.deepEqual(mcp.body?.threadIds, parsed.request.body?.threadIds);
  assert.deepEqual(mcp.body?.names, parsed.request.body?.names);
  assert.notEqual(mcp.body?.waitId, parsed.request.body?.waitId);
  assert.equal((await parseWorkbenchAgentCliCommand(["message", "wait"], context)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["message", "wait", "--thread", "first"], {
    ...context, callerThreadId: null,
  })).kind, "error");
});

test("wb git repo splits refs only inside the repository path", async () => {
  const cases: Array<[string[], Record<string, string>]> = [
    [["https://github.com/team/project.git"], { url: "https://github.com/team/project.git" }],
    [["https://github.com/team/project.git@feature/x"], { url: "https://github.com/team/project.git", ref: "feature/x" }],
    [["git@github.com:team/project.git"], { url: "git@github.com:team/project.git" }],
    [["git@github.com:team/project.git@v1.2", "--kind", "tag"], { url: "git@github.com:team/project.git", ref: "v1.2", kind: "tag" }],
    [["ssh://git@host.example:2222/a/b@main"], { url: "ssh://git@host.example:2222/a/b", ref: "main" }],
  ];
  for (const [args, body] of cases) {
    const parsed = await parseWorkbenchAgentCliCommand(["git", "repo", ...args], { cwd: "C:/workspace" });
    assert.equal(parsed.kind, "request", args.join(" "));
    assert.deepEqual(parsed.kind === "request" ? parsed.request.body : null, body);
  }
  for (const args of [
    [], ["https://github.com/team/project.git@"], ["https://user:token@github.com/team/project.git"],
    ["https://github.com/team/project.git", "--kind", "commit"],
  ]) {
    const parsed = await parseWorkbenchAgentCliCommand(["git", "repo", ...args], { cwd: "C:/workspace" });
    assert.equal(parsed.kind, "error", args.join(" "));
  }
});

test("status selectors preserve equivalent CLI and MCP inputs", async () => {
  const definition = listWorkbenchAgentCommands().find(({ words }) => words.join(" ") === "git arc status");
  assert.ok(definition, "status must be registered for CLI and MCP");
  const mcp = await definition.buildRequestFromJson({ full: ["dirty", "unclaimed-dirt"], threadId: "target-thread" }, {
    ...gitArcOptions, callerHarness: "codex", knownToolIds: new Set(), workbenchOrigin: null, workbenchRoot: false,
  });
  for (const flags of [["--full=dirty,unclaimed-dirt"], ["--full", "dirty,unclaimed-dirt"]]) {
    const parsed = await parseWorkbenchAgentCliCommand(["git", "arc", "status", "--thread", "target-thread", ...flags], gitArcOptions);
    assert.equal(parsed.kind, "request");
    if (parsed.kind !== "request") assert.fail("Expected status request.");
    assert.deepEqual(parsed.request.body?.full, ["dirty", "unclaimed-dirt"]);
    assert.deepEqual(parsed.request.body, mcp.body);
    const status = { pending: [], accepted: [], dirtyClaims: ["a", "b", "c", "d", "e", "f"], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [] };
    const output = adaptWorkbenchAgentCliResponse({ httpOk: true, request: parsed.request, text: JSON.stringify(status) });
    assert.deepEqual(parseGitArcStatus(output.stdout).data, status);
    assert.equal(output.structuredContent?.kind, "success");
    assert.deepEqual(output.structuredContent?.kind === "success" ? output.structuredContent.status.dirtyClaims : null, status.dirtyClaims);
    const empty = adaptWorkbenchAgentCliResponse({ httpOk: true, request: parsed.request, text: JSON.stringify({ ...status, dirtyClaims: [] }) });
    assert.notEqual(empty.stdout.trim(), "");
    assert.deepEqual(parseGitArcStatus(empty.stdout).data, { ...status, dirtyClaims: [] });
  }
  const invalid = await parseWorkbenchAgentCliCommand(["git", "arc", "status", "--full=everything"], gitArcOptions);
  assert.equal(invalid.kind, "error");
});

test("claim updates return only net changes while retaining counts and recovery facts", async () => {
  for (const kind of ["plan", "arc"]) {
    for (const changed of [false, true]) {
      const parsed = await parseWorkbenchAgentCliCommand(["git", kind, "claims", "--inherit"], gitArcOptions);
      assert.equal(parsed.kind, "request");
      const acceptedProposals = [{ proposalId: "accepted", commitSha: "b".repeat(40) }];
      const planningDrift = { previousRef: "c".repeat(40), paths: ["drift.ts"] };
      const output = adaptWorkbenchAgentCliResponse({
        httpOk: true, request: parsed.request,
        text: JSON.stringify({
          checkpointCommit: "a".repeat(40), phase: kind === "plan" ? "plan" : "active",
          scopePaths: ["unchanged.ts", "new.ts"], claimedPaths: ["unchanged.ts"],
          plannedPaths: ["unchanged.ts", "new.ts"], adoptedPaths: ["unchanged.ts"],
          addedClaims: changed ? ["new.ts"] : [], removedClaims: changed ? ["old.ts"] : [],
          acceptedProposals, planningDrift, unchanged: !changed,
        }),
      });
      const receipt = parseGitArcReceipt(output.stdout);
      assert.ok(receipt);
      assert.deepEqual(output.structuredContent?.kind === "success" ? output.structuredContent.receipt : null, receipt);
      assert.equal(receipt.fullScope, false);
      assert.equal(receipt.claimedPathCount, kind === "plan" ? 1 : 2);
      assert.equal(receipt.plannedPathCount, kind === "plan" ? 2 : undefined);
      assert.equal(receipt.adoptedPathCount, 1);
      assert.deepEqual(receipt.additionalClaims ?? [], changed ? ["new.ts"] : []);
      assert.deepEqual(receipt.removedClaims ?? [], changed ? ["old.ts"] : []);
      assert.equal(receipt.acceptedProposals, undefined);
      assert.deepEqual(receipt.planningDrift, [planningDrift]);
      assert.doesNotMatch(output.stdout, /unchanged\.ts/u);
    }
  }
});

test("Git argument refusals retain semantic facts before a request exists", async () => {
  for (const [args, reason] of [
    [["git", "plan", "claims"], "missingPlanName"],
    [["git", "arc", "unrecognised"], "unsupportedCommand"],
    [["git", "arc", "claims"], "inheritanceRequired"],
  ] as const) {
    const result = await parseWorkbenchAgentCliCommand([...args], gitArcOptions);
    assert.equal(result.kind, "error");
    if (result.kind !== "error") assert.fail("Expected argument refusal.");
    const failure = parseGitArcFailureReceipt(result.error);
    assert.ok(failure && "rejection" in failure);
    assert.deepEqual(failure.rejection, { reason });
  }
});

test("start receipts describe net scope changes rather than reacquired claims", async () => {
  const parsed = await parseWorkbenchAgentCliCommand(["git", "arc", "start"], gitArcOptions);
  assert.equal(parsed.kind, "request");
  const output = adaptWorkbenchAgentCliResponse({
    httpOk: true, request: parsed.request,
    text: JSON.stringify({
      checkpointCommit: "a".repeat(40), scopePaths: ["kept.ts", "new.ts"],
      acquiredClaims: ["kept.ts", "new.ts"], releasedClaims: ["kept.ts", "old.ts"],
      addedClaims: [], removedClaims: [],
    }),
  });
  const receipt = parseGitArcReceipt(output.stdout);
  assert.deepEqual(receipt?.additionalClaims, ["new.ts"]);
  assert.deepEqual(receipt?.removedClaims, ["old.ts"]);
  assert.equal(receipt?.claimedPathCount, 2);
});

test("combined claim CLI preserves addition, removal and adoption as separate arrays", async () => {
  const parsed = await parseWorkbenchAgentCliCommand([
    "git", "arc", "claims", "--inherit", "--", "new.ts", "-old.ts", "*dirty.ts", "./-literal.ts",
  ], gitArcOptions);
  assert.equal(parsed.kind, "request");
  assert.deepEqual(parsed.request.body?.addPaths, ["new.ts", "./-literal.ts"]);
  assert.deepEqual(parsed.request.body?.removePaths, ["old.ts"]);
  assert.deepEqual(parsed.request.body?.adoptPaths, ["dirty.ts"]);
  assert.equal(parsed.request.body?.inherit, true);
  const missing = await parseWorkbenchAgentCliCommand(["git", "arc", "claims", "--", "new.ts"], gitArcOptions);
  assert.equal(missing.kind, "error");
});

test("bulk claim files and explicit stash choices preserve typed request semantics", async () => {
  const claimsPath = "claims.json";
  const context = {
    ...gitArcOptions, callerHarness: "codex" as const, cwd: temporaryDirectoryPath, knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false,
  };
  await writeFile(path.join(temporaryDirectoryPath, claimsPath), JSON.stringify({
    addPaths: ["new.ts"], adoptPaths: ["dirty.ts"], removePaths: ["old.ts"], roots: [],
  }));
  const definition = listWorkbenchAgentCommands().find(({ words }) => words.join(" ") === "git arc claims");
  assert.ok(definition);
  const request = await definition.buildRequestFromJson({
    inherit: true, pathsFile: claimsPath,
  }, context);
  assert.deepEqual(request.body, {
    action: "arcClaims", addPaths: ["new.ts"], adoptPaths: ["dirty.ts"], cwd: temporaryDirectoryPath,
    inherit: true, removePaths: ["old.ts"], roots: [], threadId: gitArcOptions.callerThreadId,
  });
  await assert.rejects(definition.buildRequestFromJson({
    addPaths: ["inline.ts"], inherit: true, pathsFile: claimsPath,
  }, context));

  const released = await parseWorkbenchAgentCliCommand([
    "git", "arc", "release", "--to-subagent", "mira", "--transfer-stash",
  ], gitArcOptions);
  assert.equal(released.kind, "request");
  assert.deepEqual(released.kind === "request" ? {
    paths: released.request.body?.paths,
    transferStash: released.request.body?.transferStash,
  } : null, { paths: [], transferStash: true });
});

test("a restack edits file sends the same edits as inline arrays, keeping its flags", async () => {
  const context = {
    ...gitArcOptions, callerHarness: "codex" as const, cwd: temporaryDirectoryPath, knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false,
  };
  const edits = { drop: ["gone"], fold: [{ into: "target", proposalId: "source" }], strip: [{ paths: ["a.ts"], proposalId: "kept" }] };
  await writeFile(path.join(temporaryDirectoryPath, "restack.json"), JSON.stringify(edits));
  const definition = listWorkbenchAgentCommands().find(({ words }) => words.join(" ") === "git arc restack");
  assert.ok(definition);
  const fromFile = await definition.buildRequestFromJson({ dryRun: true, editsFile: "restack.json", partial: true }, context);
  const inline = await definition.buildRequestFromJson({ ...edits, dryRun: true, partial: true }, context);
  assert.deepEqual(fromFile.body, inline.body);
  await assert.rejects(definition.buildRequestFromJson({ drop: ["other"], editsFile: "restack.json" }, context));
});

test("adoption requires exactly one source and preserves explicit stash choices", async () => {
  for (const [flag, source, stashFlag, transferStash] of [
    ["--thread", { kind: "thread", threadId: "source" }, "--leave-stash", false],
    ["--name", { kind: "subagent", name: "source" }, "--transfer-stash", true],
  ] as const) {
    const parsed = await parseWorkbenchAgentCliCommand(["git", "arc", "adopt", flag, "source", stashFlag], gitArcOptions);
    assert.equal(parsed.kind, "request");
    assert.deepEqual(parsed.request.body?.source, source);
    assert.equal(parsed.request.body?.threadId, gitArcOptions.callerThreadId);
    assert.equal(parsed.request.body?.transferStash, transferStash);
  }
  const moved = await parseWorkbenchAgentCliCommand(["git", "arc", "adopt", "--name", "source", "--release-to-subagent", "fern", "--", "one.ts"], gitArcOptions);
  assert.equal(moved.kind, "request");
  assert.deepEqual([moved.request.body?.paths, moved.request.body?.releaseToSubagent], [["one.ts"], { kind: "subagent", name: "fern" }]);
  const discarded = await parseWorkbenchAgentCliCommand(["git", "arc", "adopt", "--name", "source", "--discard-stash"], gitArcOptions);
  assert.equal(discarded.kind, "request");
  assert.deepEqual([discarded.request.body?.discardStash, discarded.request.body?.transferStash], [true, undefined]);
  for (const args of [[], ["--thread", "source", "--name", "mira"], ["--name", "source", "--release-to-subagent", "fern"], ["--name", "fern", "--release-to-subagent", "fern", "--", "one.ts"],
    ["--name", "source", "--discard-stash", "--leave-stash"], ["--name", "source", "--discard-stash", "--transfer-stash"]]) {
    assert.equal((await parseWorkbenchAgentCliCommand(["git", "arc", "adopt", ...args], gitArcOptions)).kind, "error");
  }
});

test("plan claim revisions recover removal-only operands when PowerShell consumes the separator", async () => {
  const parsed = await parseWorkbenchAgentCliCommand(["git", "plan", "claims", "--inherit", "-old.ts"], gitArcOptions);
  assert.equal(parsed.kind, "request");
  assert.deepEqual(parsed.request.body?.removePaths, ["old.ts"]);
});

test("proposal targeting uses amend for pending or committed content and reword for messages", async () => {
  const propose = listWorkbenchAgentCommands().find(({ words }) => words.join("_") === "git_arc_propose")!;
  const context = { cwd: "C:/workspace", callerThreadId: "thread-1", callerHarness: "codex" as const, knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false };
  const pending = await propose.buildRequestFromJson({
    amend: "pending-id", paths: ["one.ts"],
  }, context);
  assert.equal(pending.body?.amend, true);
  assert.equal(pending.body?.amendProposalId, "pending-id");
  assert.equal(pending.body?.freshTitle, undefined);
  const content = await propose.buildRequestFromJson({
    amend: "accepted-id", paths: ["one.ts"], freshTitle: "new commit",
  }, context);
  assert.equal(content.body?.amend, true);
  assert.equal(content.body?.amendProposalId, "accepted-id");
  assert.equal(content.body?.title, "");
  await assert.rejects(propose.buildRequestFromJson({ replace: "pending-id" }, context));
  await assert.rejects(propose.buildRequestFromJson({ amend: true, freshTitle: "head amend" }, context));
  await assert.rejects(propose.buildRequestFromJson({ amendProposalId: "accepted-id", title: "twin" }, context));
  const reword = await parseWorkbenchAgentCliCommand(["git", "arc", "reword", "--proposal", "accepted-id", "--title", "message only"], gitArcOptions);
  assert.equal(reword.kind, "request");
  assert.equal(reword.request.body?.amend, false);
  assert.equal(reword.request.body?.paths, undefined);
});
test("proposal path files resolve array or { paths } files like inline paths", async () => {
  const context = { cwd: temporaryDirectoryPath, callerThreadId: "thread-1", callerHarness: "codex" as const, knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false };
  const paths = ["one.ts", "two.ts"];
  await writeFile(path.join(temporaryDirectoryPath, "array-paths.json"), JSON.stringify(paths));
  await writeFile(path.join(temporaryDirectoryPath, "object-paths.json"), JSON.stringify({ paths }));
  await writeFile(path.join(temporaryDirectoryPath, "extra-paths.json"), JSON.stringify({ paths, surprise: true }));
  const propose = listWorkbenchAgentCommands().find(({ words }) => words.join("_") === "git_arc_propose")!;
  const inline = await propose.buildRequestFromJson({ paths, title: "sweep" }, context);
  for (const pathsFile of ["array-paths.json", "object-paths.json"]) {
    const fromFile = await propose.buildRequestFromJson({ pathsFile, title: "sweep" }, context);
    assert.deepEqual(fromFile.body, inline.body);
    const fromCli = await parseWorkbenchAgentCliCommand(["git", "arc", "propose", "--title", "sweep", "--paths-file", pathsFile], context);
    assert.equal(fromCli.kind, "request");
    assert.deepEqual(fromCli.kind === "request" ? fromCli.request.body : null, inline.body);
  }
  await assert.rejects(propose.buildRequestFromJson({ paths: ["inline.ts"], pathsFile: "array-paths.json", title: "sweep" }, context));
  await assert.rejects(propose.buildRequestFromJson({ pathsFile: "extra-paths.json", title: "sweep" }, context));
});
const reloadCatalog = [
  { access: "agent" as const, description: "Core", safeAll: true, scope: "server:core" },
  { access: "agent" as const, description: "Browse", safeAll: true, scope: "server:browse" },
  { access: "agent" as const, description: "Codex bridge", safeAll: true, scope: "server:codex" },
  { access: "agent" as const, description: "Commands", safeAll: true, scope: "server:commands" },
  { access: "agent" as const, description: "MCP", safeAll: true, scope: "server:mcp" },
  { access: "agent" as const, description: "OpenCode bridge", safeAll: true, scope: "server:opencode" },
  { access: "agent" as const, description: "Topology", safeAll: false, scope: "server:topology" },
  { access: "cli" as const, description: "Codex app-server", safeAll: false, scope: "harness:codex" },
  { access: "cli" as const, description: "OpenCode app-server", safeAll: false, scope: "harness:opencode" },
  { access: "operator" as const, description: "Process", safeAll: false, scope: "server:process" },
];
const repositoryRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const rootLauncherPath = path.join(repositoryRoot, "wb");
let launcherPath = "";
const requests: Array<{ body: string; method: string; url: string }> = [];
let agentCommandController: WorkbenchAgentCommandController;
let origin = "";
let server: http.Server;
let temporaryDirectoryPath = "";
let temporaryDirectoryOwner: WorkbenchTemporaryDirectory | null = null;
let temporaryDataRootPath = "";
let publishedEndpoint: WorkbenchDaemonEndpoint;
let reloadStatusReadCount = 0;

test("canonical command descriptors are immutable and unique", () => {
  const descriptors = listWorkbenchAgentCliCommandDescriptors();
  const definitions = listWorkbenchAgentCommands();
  assert.ok(descriptors.length > 0);
  assert.equal(descriptors.length, definitions.filter(({ hideFromRootHelp }) => !hideFromRootHelp).length);
  assert.equal(new Set(descriptors.map(({ words }) => words.join(" "))).size, descriptors.length);
  assert.ok(descriptors.every(({ description, usage, words }) => description && usage.startsWith("wb ") && words.length > 0));
  assert.equal(Object.isFrozen(descriptors), true);
  assert.equal(Object.isFrozen(descriptors[0]), true);
  assert.equal(Object.isFrozen(descriptors[0]?.words), true);
  assert.equal(definitions.find(({ words }) => words.join(" ") === "browse raw")?.mcpDeferred, true);
});

test("CLI help and dispatch enforce every command audience", async () => {
  const commands = new Map(listWorkbenchAgentCommands().map(definition => [definition.words.join("_"), definition]));
  const childContext = { callerHarness: "codex", callerThreadId: "child", cwd: "C:/workspace", subagent: true };
  const argumentsByTool = new Map<string, string[]>([
    ["git_arc_propose", ["--title", "change files"]],
    ["subagent_create", [
      "--profile", "profile", "--name", "mira", "--title", "inspect", "--message", "inspect",
      "--user-visible-simple-version", "Inspect the requested area.",
    ]],
    ["subagent_list", []],
    ["subagent_profiles", []],
    ["subagent_settle", ["--id", "child"]],
    ["subagent_stop", ["--id", "child"]],
    ["subagent_wait", ["--id", "child", "--yield-ms", "60000"]],
    ["subagent_forward", ["--id", "child", "--on"]],
    ["subagent_approval", ["--id", "child", "--deny"]],
    ["subagent_shell_policy", []],
    ["task_slice", ["--title", "match", "--brief", "Add match."]],
    ["request_user_input_wait", ["--id", "1"]],
    ["request_user_input_cancel", ["--", "1"]],
  ]);
  assert.deepEqual([...WORKBENCH_PARENT_ONLY_TOOLS].sort(), [...argumentsByTool.keys()].sort());
  for (const tool of WORKBENCH_PARENT_ONLY_TOOLS) {
    const definition = commands.get(tool)!;
    const direct = await parseWorkbenchAgentCliCommand([...definition.words, ...argumentsByTool.get(tool)!], childContext);
    assert.equal(direct.kind, "error", `${tool} should reject direct child invocation`);
    if (direct.kind === "error") assert.match(direct.error, /parent thread/u);
    const help = await parseWorkbenchAgentCliCommand([...definition.words, "--help"], childContext);
    assert.equal(help.kind, "help");
    if (help.kind === "help") assert.doesNotMatch(help.help, new RegExp(definition.usage.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  }
  const allowedChildCommands = new Map<string, string[]>([
    ["message_agent", ["--parent", "--message", "progress", "--user-visible-simple-version", "Shared progress."]],
    ["message_wait", ["--thread", "parent"]],
    ["subagent_dequeue", ["builds"]],
    ["subagent_queue", ["builds", "--description", "run tests"]],
  ]);
  for (const [tool, args] of allowedChildCommands) {
    const definition = commands.get(tool)!;
    const direct = await parseWorkbenchAgentCliCommand([...definition.words, ...args], childContext);
    assert.equal(direct.kind, "request", `${tool} should remain directly available to children`);
  }

  const wrongProvider = await parseWorkbenchAgentCliCommand(["rm", "claimed.txt"], { callerHarness: "codex", callerThreadId: "thread", cwd: "C:/workspace" });
  assert.equal(wrongProvider.kind, "error");
  if (wrongProvider.kind === "error") assert.match(wrongProvider.error, /is not available to codex agents/u);
  const offRoot = await parseWorkbenchAgentCliCommand(["tokens", "instructions"], {
    callerThreadId: "thread", cwd: "C:/other", projectRoot: "C:/workbench",
  });
  assert.match(offRoot.kind === "error" ? offRoot.error : "", /Workbench repository root/u);
});

test("capability-gated commands are hidden and refused with a settings hint until enabled", async () => {
  const context = (enabled: boolean) => ({
    callerThreadId: "thread", cwd: "C:/workspace",
    readCapabilities: async () => ({ browseRawCommandsEnabled: enabled }),
  });
  const raw = ["browse", "raw", "--thread", "thread", "--", "doctor"];
  for (const argv of [["--help"], ["browse", "--help"]]) {
    const hidden = await parseWorkbenchAgentCliCommand(argv, context(false));
    assert.doesNotMatch(hidden.kind === "help" ? hidden.help : "", /wb browse raw/u);
    const shown = await parseWorkbenchAgentCliCommand(argv, context(true));
    assert.match(shown.kind === "help" ? shown.help : "", /wb browse raw/u);
  }
  const refused = await parseWorkbenchAgentCliCommand(raw, context(false));
  assert.match(refused.kind === "error" ? refused.error : "", /turned off in Workbench Settings/u);
  assert.equal((await parseWorkbenchAgentCliCommand(raw, context(true))).kind, "request");
  const defaults = await parseWorkbenchAgentCliCommand(raw, { callerThreadId: "thread", cwd: "C:/workspace" });
  assert.equal(defaults.kind, "error", "capabilities default to off");
});

test("managed Claude agents are sent to the wb MCP server for every command it offers", async () => {
  const claude = { callerHarness: "claude", callerThreadId: "thread", cwd: "C:/workspace" };
  const direct = await parseWorkbenchAgentCliCommand(["git", "arc", "status"], claude);
  assert.equal(direct.kind, "error");
  if (direct.kind === "error") assert.match(direct.error, /wb MCP server, not the wb CLI: call the git_arc_status tool/u);
  const deferred = await parseWorkbenchAgentCliCommand(["git", "arc", "edit", "view"], claude);
  assert.equal(deferred.kind, "error");
  if (deferred.kind === "error") assert.match(deferred.error, /call mcp_call with server wb and tool git_arc_edit_view/u);
  const userCli = await parseWorkbenchAgentCliCommand(["git", "arc", "status"], { ...claude, callerThreadId: null });
  assert.doesNotMatch(userCli.kind === "error" ? userCli.error : "", /wb MCP server/u, "the user's own CLI is not an agent");
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "arc", "status"], { ...claude, callerHarness: "codex" })).kind, "request");
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "arc", "status"], { ...claude, managedScript: true })).kind, "request",
    "project scripts cannot call MCP, so they declare themselves");
  assert.equal((await parseWorkbenchAgentCliCommand(["debug", "socket"], {
    ...claude, cwd: "C:/workbench", projectRoot: "C:/workbench",
  })).kind, "request", "CLI-only commands stay on the CLI");
  assert.equal((await parseWorkbenchAgentCliCommand(["html", "outline", "page.html"], claude)).kind, "request",
    "read-only idempotent commands are CLI-open: skipping MCP batch ordering cannot change their result");
  const fetch = await parseWorkbenchAgentCliCommand(["web", "fetch", "https://example.test"], claude);
  assert.match(fetch.kind === "error" ? fetch.error : "", /call mcp_call with server wb and tool web_fetch/u);
});

test("help shows managed agents each command's MCP route after its CLI usage", async () => {
  const help = async (argv: string[], context: Parameters<typeof parseWorkbenchAgentCliCommand>[1]) => {
    const parsed = await parseWorkbenchAgentCliCommand(argv, context);
    assert.equal(parsed.kind, "help");
    return parsed.kind === "help" ? parsed.help : "";
  };
  const claude = { callerHarness: "claude", callerThreadId: "thread", cwd: "C:/workspace" };
  const notice = /Managed claude agents use the wb MCP server, not the wb CLI/u;

  const transcript = await help(["transcript", "--help"], claude);
  assert.match(transcript, notice);
  assert.match(transcript, /transcript_search: mcp_call with server wb and tool transcript_search\nInput: \{/u);
  assert.ok(transcript.indexOf("wb transcript search") < transcript.indexOf("transcript_search:"), "MCP help follows CLI help");

  const html = await help(["html", "--help"], claude);
  assert.match(html, /html_outline: .*, or the wb CLI above/u, "CLI-open commands still work through the CLI");

  const codex = await help(["git", "arc", "--help"], { ...claude, callerHarness: "codex" });
  assert.match(codex, /git_arc_status: the git_arc_status tool/u);
  assert.doesNotMatch(codex, notice, "only MCP-only harnesses are told the CLI is closed");

  const root = await help(["--help"], claude);
  assert.match(root, notice);
  assert.match(root, /git_arc_status/u);

  const debug = await help(["debug", "--help"], { ...claude, cwd: "C:/workbench", projectRoot: "C:/workbench" });
  assert.match(debug, /wb debug socket/u);
  assert.doesNotMatch(debug, /debug_socket/u, "CLI-only commands have no MCP route");

  for (const context of [{ ...claude, callerThreadId: null }, { ...claude, managedScript: true }]) {
    assert.doesNotMatch(await help(["transcript", "--help"], context), /transcript_search/u, "callers that cannot call MCP get CLI help only");
  }
});

test("cross-project feedback reads need the wb channel and a Workbench-root thread or a direct user", async () => {
  const outside = { callerThreadId: "thread", cwd: "C:/other", projectRoot: "C:/workbench" };
  const inside = { callerThreadId: "thread", cwd: "C:/workbench", projectRoot: "C:/workbench" };
  const userOutside = { callerThreadId: null, cwd: "C:/other", projectRoot: "C:/workbench" };
  const help = async (context: typeof outside) => {
    const parsed = await parseWorkbenchAgentCliCommand(["stats", "--help"], context);
    return parsed.kind === "help" ? parsed.help : "";
  };
  assert.equal((await help(outside)).includes("--all-projects"), false);
  assert.equal((await help(inside)).includes("--all-projects"), true);
  assert.equal((await parseWorkbenchAgentCliCommand(["stats", "feedback", "--all-projects", "--channel", "project"], inside)).kind, "error");
  const crossProject = ["stats", "feedback", "--all-projects", "--channel", "wb"];
  assert.equal((await parseWorkbenchAgentCliCommand(crossProject, outside)).kind, "error");
  for (const allowed of [inside, userOutside]) {
    const parsed = await parseWorkbenchAgentCliCommand(crossProject, allowed);
    assert.equal(parsed.kind === "request" && parsed.request.body?.allProjects, true);
  }
  const ownProject = await parseWorkbenchAgentCliCommand(["stats", "feedback"], outside);
  assert.equal(ownProject.kind === "request" && ownProject.request.body?.allProjects, false);
});

/** The built request alone; the call it records for the transcript is covered by the controller. */
async function parseRequest(...args: Parameters<typeof parseWorkbenchAgentCliCommand>) {
  const parsed = await parseWorkbenchAgentCliCommand(...args);
  return parsed.kind === "request" ? { kind: parsed.kind, request: parsed.request } : parsed;
}

test("token commands restrict managed threads without restricting direct users", async () => {
  const userOutside = { callerThreadId: null, cwd: "C:/other", projectRoot: "C:/workbench" };
  const threadOutside = { callerThreadId: "thread", cwd: "C:/other", projectRoot: "C:/workbench" };
  const threadInside = { callerThreadId: "thread", cwd: "C:/workbench", projectRoot: "C:/workbench" };
  assert.deepEqual(await parseRequest(["tokens", "skill", "spark", "--model", "gpt-5-test"], threadOutside), {
    kind: "request",
    request: {
      body: { cwd: "C:/other", kind: "skill", model: "gpt-5-test", name: "spark", threadId: "thread" },
      method: "POST", path: "/internal/tokens", responseKind: "native",
    },
  });
  assert.equal((await parseWorkbenchAgentCliCommand(["tokens", "skill", "../spark"], threadOutside)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["tokens", "skill", "spark"], userOutside)).kind, "error");
  assert.deepEqual(await parseRequest(["tokens", "--model", "gpt-5-test", "--", "exact  text"], userOutside), {
    kind: "request",
    request: {
      body: { cwd: "C:/other", kind: "text", model: "gpt-5-test", text: "exact  text" },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  assert.deepEqual(await parseRequest(["tokens", "instructions"], userOutside), {
    kind: "request",
    request: {
      body: { callerThreadId: null, cwd: "C:/other", kind: "instructions", model: "gpt-5.6" },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  assert.deepEqual(await parseRequest(["tokens", "project"], threadOutside), {
    kind: "request",
    request: {
      body: { cwd: "C:/other", kind: "projectInstructions", model: "gpt-5.6" },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  assert.deepEqual(await parseRequest(["tokens", "project", "--model", "gpt-5-test"], userOutside), {
    kind: "request",
    request: {
      body: { cwd: "C:/other", kind: "projectInstructions", model: "gpt-5-test" },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  assert.equal((await parseWorkbenchAgentCliCommand(["tokens", "instructions"], threadOutside)).kind, "error");
  assert.deepEqual(await parseRequest(["tokens", "instructions"], threadInside), {
    kind: "request",
    request: {
      body: { callerThreadId: "thread", cwd: "C:/workbench", kind: "instructions", model: "gpt-5.6" },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  assert.deepEqual(await parseRequest(["tokens", "instructions", "--toc"], threadInside), {
    kind: "request",
    request: {
      body: { callerThreadId: "thread", cwd: "C:/workbench", kind: "instructions", model: "gpt-5.6", toc: true },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  assert.deepEqual(await parseRequest(["tokens", "project", "--toc"], threadInside), {
    kind: "request",
    request: {
      body: { cwd: "C:/workbench", kind: "projectInstructions", model: "gpt-5.6", toc: true },
      method: "POST",
      path: "/internal/tokens",
      responseKind: "native",
    },
  });
  const userHelp = await parseWorkbenchAgentCliCommand(["--help"], userOutside);
  const outsideThreadHelp = await parseWorkbenchAgentCliCommand(["--help"], threadOutside);
  const insideThreadHelp = await parseWorkbenchAgentCliCommand(["--help"], threadInside);
  assert.equal(userHelp.kind, "help");
  assert.equal(outsideThreadHelp.kind, "help");
  assert.equal(insideThreadHelp.kind, "help");
  assert.match(userHelp.help, /wb tokens instructions/u);
  assert.match(userHelp.help, /wb tokens project/u);
  assert.doesNotMatch(outsideThreadHelp.help, /wb tokens instructions/u);
  assert.match(outsideThreadHelp.help, /wb tokens project/u);
  assert.match(insideThreadHelp.help, /wb tokens instructions/u);
  assert.match(insideThreadHelp.help, /wb tokens project/u);
});

test("transcript CLI accepts Workbench ids directly and restricts managed callers", async () => {
  const context = { cwd: "C:/workbench", projectRoot: "C:/workbench", callerThreadId: "caller" };
  const parsed = await parseWorkbenchAgentCliCommand([
    "transcript", "search", "--thread", "wb-thread", "--query", "100%_literal", "--json",
  ], context);
  assert.equal(parsed.kind, "request");
  if (parsed.kind !== "request") return;
  assert.deepEqual(parsed.request.body?.threads, ["wb-thread"]);
  assert.equal(parsed.request.body?.query, "100%_literal");
  assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "read", "--thread", "wb-thread"], context)).kind, "request");
  const providerRead = await parseWorkbenchAgentCliCommand([
    "transcript", "read", "--thread", "wb-thread", "--turn", "turn-id", "--provider",
  ], context);
  assert.equal(providerRead.kind, "request");
  if (providerRead.kind === "request") assert.equal(providerRead.request.body?.provider, true);
  assert.equal((await parseWorkbenchAgentCliCommand([
    "transcript", "show", "--thread", "wb-thread", "--turn", "turn-id", "--item", "item-id", "--provider",
  ], context)).kind, "request");
  assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "read", "--thread", "wb-thread", "--provider"], context)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "transcript", "search", "--thread", "wb-thread", "--query", "x", "--provider",
  ], context)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "read"], context)).kind, "request", "reads default to the caller's own thread");
  assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "read", "--thread", "a", "--thread", "b"], context)).kind, "error");
  const elsewhere = { ...context, cwd: "C:/elsewhere" };
  assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "search", "--query", "x"], elsewhere)).kind, "request");
  for (const wider of [["--all-projects"], ["--project", "other"]]) {
    assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "search", "--query", "x", ...wider], elsewhere)).kind, "error");
    assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "search", "--query", "x", ...wider], context)).kind, "request");
  }
  assert.equal((await parseWorkbenchAgentCliCommand(["transcript", "projects"], { ...elsewhere, callerThreadId: null })).kind, "request");
});

test("thread recall carries a named turn to the request", async () => {
  const parsed = await parseWorkbenchAgentCliCommand(["thread", "recall", "--thread", "wb-thread", "--turn", "turn-id"],
    { cwd: "C:/workspace", projectRoot: "C:/workbench", callerThreadId: "caller" });
  assert.equal(parsed.kind, "request");
  if (parsed.kind === "request") assert.match(parsed.request.path, /[?&]turn=turn-id(?:&|$)/u);
});

test("parses Markdown toc requests and exposes focused help", async () => {
  assert.deepEqual(await parseRequest(["toc", "AGENTS.md"], { cwd: "C:/workspace" }), {
    kind: "request",
    request: {
      body: { cwd: "C:/workspace", file: "AGENTS.md" },
      method: "POST",
      path: "/api/toc",
      responseKind: "native",
    },
  });
  assert.equal((await parseWorkbenchAgentCliCommand(["toc", "notes.txt"], { cwd: "C:/workspace" })).kind, "error");

  const rootHelp = await parseWorkbenchAgentCliCommand(["--help"]);
  const tocHelp = await parseWorkbenchAgentCliCommand(["toc", "--help"]);
  assert.equal(rootHelp.kind, "help");
  assert.equal(tocHelp.kind, "help");
  assert.match(rootHelp.help, /wb toc <file>/u);
  assert.match(tocHelp.help, /wb toc <file>/u);
});

before(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(publishedEndpoint));
      return;
    }
    if (request.url === "/daemon/agent-command") {
      void agentCommandController.handleHttpRequest(request, response);
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ body, method: request.method ?? "", url: request.url ?? "" });
      if (request.url === "/daemon/reload") {
        if (request.method === "GET") {
          reloadStatusReadCount += 1;
          if (reloadStatusReadCount === 1) {
            request.socket.destroy();
            return;
          }
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ appliedScopes: ["server:codex"], completedAt: Date.now(), error: null, ok: true, queuedScopes: [], requestedScopes: ["server:codex"], startedAt: 1, state: "succeeded" }));
          return;
        }
        response.writeHead(202, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ appliedScopes: [], completedAt: null, error: null, ok: true, queuedScopes: [], requestedScopes: [], startedAt: 1, state: "running" }));
        return;
      }
      response.writeHead(request.url?.includes("failure") ? 400 : 200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ method: request.method, ok: true, url: request.url }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  origin = `http://127.0.0.1:${address.port}`;
  agentCommandController = new WorkbenchAgentCommandController(origin, {
    resolveCaller: async (threadId, _cwd, harness) => ({
      threadId: WorkbenchThreadIdSchema.parse(threadId === hookNativeThreadId ? hookWorkbenchThreadId : threadId),
      nativeThreadId: NativeThreadIdSchema.parse(threadId),
      harness: WorkbenchHarnessSchema.parse(harness),
    }),
    patchClaims: async (_harness, input, signal) => new CodexToolsController({
      resolvePatchCaller: async threadId => ({
        threadId: WorkbenchThreadIdSchema.parse(threadId === hookNativeThreadId ? hookWorkbenchThreadId : threadId),
        nativeThreadId: NativeThreadIdSchema.parse(threadId),
      }),
      readCallerThread: async () => { throw new Error("Unexpected shell caller lookup"); },
      shell: {},
    }).patchClaims(input, async ({ paths }) => {
      if (paths.some((filePath) => filePath.endsWith("unavailable.ts"))) throw new Error("claim registry unavailable");
      const uncoveredPaths = paths.filter((filePath) => filePath.endsWith("unclaimed.ts"));
      return { allowed: uncoveredPaths.length === 0, pendingProposals: [], uncoveredPaths };
    }, signal),
    executeBrowseRequest: async () => { throw new Error("unexpected direct Browse dispatch"); },
    executeSessionRequest: async () => { throw new Error("unexpected direct Browse session dispatch"); },
    executeThreadRecallRequest: async (request) => {
      const body = JSON.stringify(request.body ?? {});
      requests.push({ body, method: request.method, url: request.path });
      return Response.json({ text: `recall page via ${request.method}`, rowFacts: { recordKinds: [], matches: null } });
    },
    getReloadScopeCatalog: () => reloadCatalog,
    readModeToolDenial: async threadId => threadId === gatedThreadId ? "gated thread denies every tool" : null,
  }, undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }));
  temporaryDirectoryOwner = await WorkbenchTemporaryDirectory.create("workbench-agent-cli-test-");
  temporaryDirectoryPath = temporaryDirectoryOwner.path;
  temporaryDataRootPath = path.join(temporaryDirectoryPath, "data");
  publishedEndpoint = {
    version: 1,
    instanceId: randomUUID(),
    pid: process.pid,
    origin,
  };
  await publishDaemonEndpoint(path.join(temporaryDataRootPath, "daemon", "runtime.json"), publishedEndpoint);
  // Stage where the root `wb` script looks, as the daemon does.
  launcherPath = await verifyNativeSidecarArtifact(
    repositoryRoot, LAUNCHER_SIDECAR_ARTIFACT, new NativeArtifactStage({ runtimeRoot: temporaryDataRootPath }),
  );
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await temporaryDirectoryOwner?.dispose();
});

test("questionnaire CLI accepts descriptive headers without a fixed character cap", async () => {
  const question = {
    header: "implementation approval",
    id: "approval",
    options: "text",
    question: "Should the approved implementation proceed?",
  };
  const accepted = await parseWorkbenchAgentCliCommand([
    "request", "user", "input", "--questions-json", JSON.stringify([question]),
  ], { callerThreadId: "thread/1", cwd: "C:/workspace" });
  assert.equal(accepted.kind, "request");
  assert.deepEqual(accepted.request.body?.questions, [{ ...question, options: [] }]);
});

test("questionnaire CLI reports field validation separately from malformed JSON", async () => {
  const parse = (source: string) => parseWorkbenchAgentCliCommand([
    "request", "user", "input", "--questions-json", source,
  ], { callerThreadId: "thread/1", cwd: "C:/workspace" });
  const blankQuestion = await parse(JSON.stringify([{
    header: "details",
    id: "details",
    options: "text",
    question: "  ",
  }]));
  assert.equal(blankQuestion.kind, "error");
  assert.match(blankQuestion.error, /question/u);
  assert.doesNotMatch(blankQuestion.error, /requires --questions-json to contain/u);

  const malformed = await parse("[");
  assert.equal(malformed.kind, "error");
  assert.match(malformed.error, /JSON/u);
});

test("claim analysis parses as a read-only cli command without MCP exposure", async () => {
  const result = await parseWorkbenchAgentCliCommand([
    "stats", "claims", "--file", "workbench:src/view.ts", "--range", "90d", "--page", "2",
  ], { cwd: "C:/workspace", callerThreadId: "thread/1" });
  assert.equal(result.kind, "request");
  assert.deepEqual(result.request.body, {
    cwd: "C:/workspace", file: "workbench:src/view.ts", range: "90d", page: 2,
  });
  const command = listWorkbenchAgentCommands().find(({ words }) => words.join(" ") === "stats claims");
  assert.equal(command?.mcpDeferred, true);
  assert.equal(command?.effects.readOnly, true);
});

test("commit thread lookup is a read-only cli command without MCP exposure", async () => {
  const result = await parseWorkbenchAgentCliCommand([
    "git", "thread", "abcdef1",
  ], { cwd: "C:/workspace" });
  assert.equal(result.kind, "request");
  assert.deepEqual(result.kind === "request" ? result.request : null, {
    body: { action: "thread", commit: "abcdef1", cwd: "C:/workspace" },
    method: "POST",
    path: "/api/git",
    responseKind: "native",
  });
  const command = listWorkbenchAgentCommands().find(({ words }) => words.join(" ") === "git thread");
  assert.equal(command?.mcpDeferred, true);
  assert.equal(command?.effects.readOnly, true);
  const help = await parseWorkbenchAgentCliCommand(["git", "--help"], { cwd: "C:/workspace" });
  assert.match(help.kind === "help" ? help.help : "", /wb git thread <commit>/u);
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "thread"], { cwd: "C:/workspace" })).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "thread", "one", "two"], { cwd: "C:/workspace" })).kind, "error");
});

test("parses fixed thread, checkpoint, and Browse requests with cwd ownership", async () => {
  const questions = [{
    header: "details",
    id: "details",
    options: [],
    question: "What should change?",
  }];
  const questionnaire = await parseWorkbenchAgentCliCommand([
    "request", "user", "input", "--questions-json", JSON.stringify(questions.map(question => ({ ...question, options: "text" }))),
  ], { callerThreadId: "thread/1", cwd: "C:/workspace" });
  assert.equal(questionnaire.kind, "request");
  const questionnaireRequestKey = questionnaire.request.body?.requestKey;
  assert.match(String(questionnaireRequestKey), /^workbench-mcp:/u);
  assert.deepEqual(questionnaire.request, {
    body: {
      action: "ask",
      callerThreadId: "thread/1",
      cwd: "C:/workspace",
      questions,
      requestKey: questionnaireRequestKey,
    },
    method: "POST",
    path: "/api/request-user-input",
    responseKind: "json",
  });

  const state = await parseWorkbenchAgentCliCommand([
    "thread", "state", "--title", "A title", "--current-title", "Current title", "--status", "blocked",
  ], { callerThreadId: "thread/1", cwd: "C:/workspace" });
  assert.equal(state.kind, "request");
  assert.equal(state.request.path, "/internal/thread-state");
  assert.deepEqual((state.request.body as { state?: unknown }).state, { title: "A title", currentTitle: "Current title", status: "blocked" });

  const refresh = await parseWorkbenchAgentCliCommand(["thread", "refresh"], { callerThreadId: "thread/1", cwd: "C:/workspace" });
  assert.equal(refresh.kind, "request");
  assert.deepEqual(refresh.request, {
    body: { callerThreadId: "thread/1", cwd: "C:/workspace" },
    method: "POST",
    path: "/api/thread-resume",
    responseKind: "thread-refresh",
  });

  const recall = await parseWorkbenchAgentCliCommand([
    "thread", "recall", "--thread", "thread/1", "--kind", "user-message", "--kind", "commentary", "--before", "user:item-1",
  ], { callerThreadId: "ambient/thread", cwd: "C:/workspace" });
  const context = await parseWorkbenchAgentCliCommand([
    "thread", "context", "--thread", "thread/1", "--kind", "user-message", "--kind", "commentary", "--before", "user:item-1",
  ], { callerThreadId: "ambient/thread", cwd: "C:/workspace" });
  assert.equal(recall.kind, "request");
  assert.equal(context.kind, "request");
  assert.deepEqual(context.request, recall.request);
  assert.equal(recall.request.path,
    "/api/thread-context/thread%2F1?before=user%3Aitem-1&kind=user-message&kind=commentary&caller=ambient%2Fthread&cwd=C%3A%2Fworkspace");

  const search = await parseWorkbenchAgentCliCommand([
    "thread", "recall", "search", "--thread", "thread/1", "--query", "normal commentary",
    "--kind", "user-message", "--kind", "commentary", "--limit", "12", "--cursor", "next-page",
  ], { callerThreadId: "ambient/thread", cwd: "C:/workspace" });
  const contextSearch = await parseWorkbenchAgentCliCommand([
    "thread", "context", "search", "--thread", "thread/1", "--query", "normal", "--query", "commentary",
    "--kind", "user-message", "--kind", "commentary", "--limit", "12", "--cursor", "next-page",
  ], { callerThreadId: "ambient/thread", cwd: "C:/workspace" });
  assert.equal(search.kind, "request");
  assert.equal(contextSearch.kind, "request");
  assert.deepEqual(contextSearch.request, search.request);
  assert.deepEqual(search.request, {
    body: { action: "search", cursor: "next-page", kinds: ["user-message", "commentary"], limit: 12, query: "normal commentary" },
    method: "POST",
    path: "/api/thread-context/thread%2F1?caller=ambient%2Fthread&cwd=C%3A%2Fworkspace",
    responseKind: "tool-result",
  });
  assert.equal((await parseWorkbenchAgentCliCommand([
    "thread", "recall", "search", "--thread", "thread/1", "--query", "needle", "--limit", "0",
  ])).kind, "error");

  const around = await parseWorkbenchAgentCliCommand([
    "thread", "recall", "--thread", "thread/1", "--around", "item-2",
  ], { callerThreadId: "ambient/thread", cwd: "C:/workspace" });
  assert.equal(around.kind, "request");
  assert.equal(around.request.path, "/api/thread-context/thread%2F1?around=item-2&caller=ambient%2Fthread&cwd=C%3A%2Fworkspace");
  assert.equal((await parseWorkbenchAgentCliCommand(["thread", "recall", "expand", "--ref", "item-2"], { callerThreadId: "ambient/thread" })).kind, "error");

  const currentThreadOptions = { callerThreadId: "current/thread", cwd: "C:/workspace" };
  const currentRecall = await parseWorkbenchAgentCliCommand(["thread", "recall", "--kind", "user-message"], currentThreadOptions);
  const currentSearch = await parseWorkbenchAgentCliCommand(["thread", "recall", "search", "--query", "needle"], currentThreadOptions);
  assert.equal(currentRecall.kind, "request");
  assert.equal(currentSearch.kind, "request");
  const callerQuery = "caller=current%2Fthread&cwd=C%3A%2Fworkspace";
  assert.equal(currentRecall.request.path, `/api/thread-context/current%2Fthread?kind=user-message&${callerQuery}`);
  assert.equal(currentSearch.request.path, `/api/thread-context/current%2Fthread?${callerQuery}`);
  for (const command of [
    ["thread", "recall"],
    ["thread", "recall", "search", "--query", "needle"],
  ]) {
    assert.equal((await parseWorkbenchAgentCliCommand(command, { callerThreadId: null })).kind, "error");
  }

  const gitOptions = { callerThreadId: "thread-1", cwd: "C:/workspace" };
  const gitAdd = await parseWorkbenchAgentCliCommand([
    "git", "add", "--", "src/file.ts", "src/nested",
  ], gitOptions);
  assert.equal(gitAdd.kind, "request");
  assert.deepEqual(gitAdd.request, {
    body: {
      action: "add",
      cwd: "C:/workspace",
      paths: ["src/file.ts", "src/nested"],
      threadId: "thread-1",
    },
    method: "POST",
    path: "/api/git",
    responseKind: "native",
  });
  const explicitWorktree = await parseWorkbenchAgentCliCommand([
    "git", "add", "--worktree", "C:/workspace/.worktrees/lab", "--", "src/file.ts",
  ], gitOptions);
  assert.equal(explicitWorktree.kind, "request");
  assert.deepEqual(explicitWorktree.request.body, {
    action: "add",
    cwd: "C:/workspace",
    paths: ["src/file.ts"],
    targetWorktree: "C:/workspace/.worktrees/lab",
    threadId: "thread-1",
  });
  const powerShellGitAdd = await parseWorkbenchAgentCliCommand([
    "git", "add", "src/file.ts", "src/nested",
  ], gitOptions);
  assert.equal(powerShellGitAdd.kind, "request");
  assert.deepEqual(powerShellGitAdd.request, gitAdd.request);
  const gitUnstage = await parseWorkbenchAgentCliCommand([
    "git", "unstage", "--", ".",
  ], gitOptions);
  assert.equal(gitUnstage.kind, "request");
  assert.deepEqual(gitUnstage.request.body, {
    action: "unstage",
    cwd: "C:/workspace",
    paths: ["."],
    threadId: "thread-1",
  });
  const gitCommit = await parseWorkbenchAgentCliCommand([
    "git", "commit", "--title", "A bounded commit", "--description", "Explain the bounded work.",
  ], gitOptions);
  assert.equal(gitCommit.kind, "request");
  assert.deepEqual(gitCommit.request.body, {
    action: "commit",
    cwd: "C:/workspace",
    message: "A bounded commit\n\nExplain the bounded work.",
    threadId: "thread-1",
  });
  const explicitWorktreeCommit = await parseWorkbenchAgentCliCommand([
    "git", "commit", "--worktree", "C:/workspace/.worktrees/lab", "--title", "A bounded commit",
  ], gitOptions);
  assert.equal(explicitWorktreeCommit.kind, "request");
  assert.equal(explicitWorktreeCommit.request.body?.targetWorktree, "C:/workspace/.worktrees/lab");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "git", "commit", "--thread", "thread-1", "--title", "Nope",
  ], gitOptions)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "git", "commit", "--message", "Legacy flag",
  ], gitOptions)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "add", "--", "src/file.ts"], { callerThreadId: null, cwd: "C:/workspace" })).kind, "error");

  const plan = await parseWorkbenchAgentCliCommand([
    "git", "plan", "claims", "-m", "Update files", "-m", "Coordinate the shared boundary.", "--", "src/file.ts",
  ], gitOptions);
  assert.equal(plan.kind, "request");
  assert.deepEqual(plan.request.body, {
    action: "planClaims",
    inherit: false,
    start: false,
    roots: [],
    removePaths: [],
    adoptPaths: [],
    cwd: "C:/workspace",
    intentDescription: "Coordinate the shared boundary.",
    intentName: "Update files",
    addPaths: ["src/file.ts"],
    threadId: "thread-1",
  });
  const amendCommit = await parseWorkbenchAgentCliCommand([
    "git", "commit", "--amend", "a".repeat(40), "--title", "Rewrite history",
  ], gitOptions);
  assert.equal(amendCommit.kind, "request");
  assert.deepEqual(amendCommit.request.body, {
    action: "commit",
    amendTarget: "a".repeat(40),
    cwd: "C:/workspace",
    message: "Rewrite history",
    threadId: "thread-1",
  });

  const start = await parseWorkbenchAgentCliCommand([
    "git", "arc", "start", "--ref", "abc",
  ], gitOptions);
  assert.equal(start.kind, "request");
  assert.deepEqual(start.request.body, {
    action: "arcStart",
    checkpointCommit: "abc",
    cwd: "C:/workspace",
    threadId: "thread-1",
  });
  assert.equal(start.request.responseKind, "git-arc-start");

  const wait = await parseWorkbenchAgentCliCommand([
    "git", "arc", "wait", "--ref", "abc",
  ], gitOptions);
  assert.equal(wait.kind, "request");
  assert.deepEqual(wait.request.body, {
    action: "arcWait",
    checkpointCommit: "abc",
    cwd: "C:/workspace",
    threadId: "thread-1",
  });
  assert.equal(wait.request.responseKind, "git-arc-wait");

  const proposalWait = await parseWorkbenchAgentCliCommand([
    "git", "arc", "wait", "--proposal", "*",
  ], gitOptions);
  assert.equal(proposalWait.kind, "request");
  assert.deepEqual(proposalWait.request.body, {
    action: "arcWait",
    cwd: "C:/workspace",
    proposalId: "*",
    threadId: "thread-1",
  });
  assert.equal(proposalWait.request.responseKind, "git-arc-wait");

  const conflictingWait = await parseWorkbenchAgentCliCommand([
    "git", "arc", "wait", "--proposal", "proposal-one", "--ref", "abc",
  ], gitOptions);
  assert.equal(conflictingWait.kind, "error");
  assert.match(conflictingWait.error, /proposalId cannot be combined with plan refs/u);

  const continuedArc = await parseWorkbenchAgentCliCommand([
    "git", "arc", "continue", "--ref", "abc",
  ], gitOptions);
  assert.equal(continuedArc.kind, "request");
  assert.deepEqual(continuedArc.request.body, {
    action: "arcContinue",
    checkpointCommit: "abc",
    cwd: "C:/workspace",
    threadId: "thread-1",
  });
  assert.equal(continuedArc.request.responseKind, "git-arc-continue");

  const compare = await parseWorkbenchAgentCliCommand([
    "git", "arc", "compare", "--ref", "proposal-one", "--", "src/file.ts",
  ], gitOptions);
  assert.equal(compare.kind, "request");
  assert.deepEqual(compare.request.body, {
    action: "compare",
    cwd: "C:/workspace",
    paths: ["src/file.ts"],
    ref: "proposal-one",
    threadId: "thread-1",
  });
  assert.equal(compare.request.responseKind, "git-arc-compare");

  const checkpointDiff = await parseWorkbenchAgentCliCommand([
    "git", "arc", "diff", "--thread", "target-thread", "--ref", "proposal-one",
  ], gitOptions);
  assert.equal(checkpointDiff.kind, "request");
  if (checkpointDiff.kind !== "request") assert.fail("Expected targeted diff request.");
  assert.deepEqual(checkpointDiff.request.body, {
    action: "diff",
    cwd: "C:/workspace",
    ref: "proposal-one",
    targetThreadId: "target-thread",
    threadId: "thread-1",
  });
  assert.equal(checkpointDiff.request.responseKind, "git-arc-diff");
  const pagedDiff = await parseWorkbenchAgentCliCommand([
    "git", "arc", "diff", "--page", "2",
  ], gitOptions);
  assert.equal(pagedDiff.kind, "request");
  assert.deepEqual(pagedDiff.request.body, {
    action: "diff",
    cwd: "C:/workspace",
    page: 2,
    threadId: "thread-1",
  });
  assert.equal((await parseWorkbenchAgentCliCommand([
    "git", "arc", "diff", "--page", "2", "--", "src/file.ts",
  ], gitOptions)).kind, "error");

  const editStart = await parseWorkbenchAgentCliCommand([
    "git", "arc", "edit", "start", "--operations", JSON.stringify([{ kind: "replace", pattern: "\\bOld\\b", replacement: "New" }]),
  ], gitOptions);
  assert.equal(editStart.kind, "request");
  assert.equal(editStart.request.responseKind, "git-arc-edit");
  assert.deepEqual(editStart.request.body, {
    action: "arcEditStart",
    cwd: "C:/workspace",
    operations: [{ flags: "", globs: [], includeIgnored: false, kind: "replace", pattern: "\\bOld\\b", replacement: "New", roots: ["."] }],
    threadId: "thread-1",
  });
  const editView = await parseWorkbenchAgentCliCommand([
    "git", "arc", "edit", "view", "--page", "2", "--diff", "src/a.ts:4", "--diff", "src/b.ts",
  ], gitOptions);
  assert.equal(editView.kind, "request");
  assert.deepEqual(editView.request.body, {
    action: "arcEditView", cwd: "C:/workspace", diffs: ["src/a.ts:4", "src/b.ts"], page: 2, threadId: "thread-1",
  });
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "arc", "edit", "start", "--operations", "not json"], gitOptions)).kind, "error");

  const release = await parseWorkbenchAgentCliCommand(["git", "arc", "release"], gitOptions);
  assert.equal(release.kind, "request");
  assert.deepEqual(release.request.body, {
    action: "arcRelease",
    cwd: "C:/workspace",
    disown: false,
    threadId: "thread-1",
  });
  assert.equal(release.request.responseKind, "git-arc-release");
  const disown = await parseWorkbenchAgentCliCommand(["git", "arc", "release", "--disown"], gitOptions);
  assert.equal(disown.kind, "request");
  assert.deepEqual(disown.request.body, { ...release.request.body, disown: true });
  const selectedDisown = await parseWorkbenchAgentCliCommand(["git", "arc", "release", "--disown", "--", "api:src/one.ts"], gitOptions);
  assert.equal(selectedDisown.kind, "request");
  assert.deepEqual(selectedDisown.request.body, { ...release.request.body, disown: true, paths: ["api:src/one.ts"] });
  const transfer = await parseWorkbenchAgentCliCommand([
    "git", "arc", "release", "--to-subagent", "mira", "--", "api:src/one.ts",
  ], gitOptions);
  assert.equal(transfer.kind, "request");
  assert.deepEqual(transfer.request.body, {
    action: "arcTransferClaims", cwd: "C:/workspace", threadId: "thread-1",
    destination: { kind: "subagent", name: "mira" }, paths: ["api:src/one.ts"],
  });
  const planTransfer = await parseWorkbenchAgentCliCommand([
    "git", "arc", "release", "--to-subagent", "mira", "--from-plan", "--leave-stash", "--", "src/extra.ts", "-src/keep.ts",
  ], gitOptions);
  assert.equal(planTransfer.kind, "request");
  assert.deepEqual(planTransfer.request.body, {
    action: "arcTransferClaims", cwd: "C:/workspace", threadId: "thread-1",
    destination: { kind: "subagent", name: "mira" }, paths: [], transferStash: false,
    fromPlan: { addPaths: ["src/extra.ts"], removePaths: ["src/keep.ts"] },
  });
  for (const invalid of [
    ["--to-subagent", "mira"],
    ["--to-subagent", "mira", "--disown", "--", "src/one.ts"],
    ["--", "src/one.ts"],
    ["--from-plan"],
    ["--to-subagent", "mira", "--from-plan", "--disown"],
    ["--to-subagent", "mira", "--from-plan", "--", "*dirty.ts"],
  ]) {
    assert.equal((await parseWorkbenchAgentCliCommand(["git", "arc", "release", ...invalid], gitOptions)).kind, "error");
  }

  const proposal = await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--title", "Title", "--description", "Description",
  ], gitOptions);
  assert.equal(proposal.kind, "request");
  assert.deepEqual(proposal.request.body, {
    action: "proposalCreate",
    amend: false,
    cwd: "C:/workspace",
    description: "Description",
    threadId: "thread-1",
    title: "Title",
  });
  assert.equal(proposal.request.responseKind, "git-arc-propose");

  const titleDescriptionAmendment = await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--amend", "proposal-one",
    "--title", "Replacement title", "--description", "Replacement description",
    "--fresh-title", "Fresh title", "--fresh-description", "Fresh description",
  ], gitOptions);
  assert.equal(titleDescriptionAmendment.kind, "request");
  assert.deepEqual(titleDescriptionAmendment.request.body, {
    action: "proposalCreate",
    amend: true,
    amendProposalId: "proposal-one",
    cwd: "C:/workspace",
    description: "Replacement description",
    freshDescription: "Fresh description",
    freshTitle: "Fresh title",
    threadId: "thread-1",
    title: "Replacement title",
  });
  const messageOnlyAmendment = await parseWorkbenchAgentCliCommand([
    "git", "arc", "reword", "--proposal", "proposal-one",
    "--title", "Message-only title", "--description", "Message-only description",
  ], gitOptions);
  assert.equal(messageOnlyAmendment.kind, "request");
  assert.deepEqual(messageOnlyAmendment.request.body, {
    action: "proposalCreate",
    amend: false,
    amendProposalId: "proposal-one",
    cwd: "C:/workspace",
    description: "Message-only description",
    threadId: "thread-1",
    title: "Message-only title",
  });
  assert.equal((await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--amend", "--title", "Amend only",
  ], gitOptions)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--amend", "proposal-one", "--title", "Targeted content amend", "--", "src/file.ts",
  ], gitOptions)).kind, "request");

  const bulletDescription = "- move thread Git out of Next\n- keep claims until index normalization succeeds\n- prevent optional explorer index writes";
  const bulletProposal = await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--title", "Two-state Git acceptance", "--description", bulletDescription,
  ], gitOptions);
  assert.equal(bulletProposal.kind, "request");
  assert.equal(bulletProposal.request.body?.description, bulletDescription);

  const missingProposalTitle = await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--title", "--description", "Description",
  ], gitOptions);
  assert.equal(missingProposalTitle.kind, "error");
  assert.match(missingProposalTitle.error, /--title requires a value/u);

  assert.equal((await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "-m", "Legacy title",
  ], gitOptions)).kind, "error");

  const replacementProposal = await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--replace", "proposal-one", "--title", "Replacement",
  ], gitOptions);
  assert.equal(replacementProposal.kind, "error");

  const rescindProposal = await parseWorkbenchAgentCliCommand([
    "git", "arc", "rescind", "--proposal", "proposal-one",
  ], gitOptions);
  assert.equal(rescindProposal.kind, "request");
  assert.deepEqual(rescindProposal.request.body, {
    action: "proposalRescind",
    cwd: "C:/workspace",
    proposalId: "proposal-one",
    threadId: "thread-1",
  });

  const checkpointRestore = await parseWorkbenchAgentCliCommand([
    "git", "arc", "restore", "--ref", "abc", "--confirm",
  ], gitOptions);
  assert.equal(checkpointRestore.kind, "request");
  assert.deepEqual(checkpointRestore.request.body, {
    action: "restore",
    checkpointCommit: "abc",
    confirmRestore: true,
    cwd: "C:/workspace",
    threadId: "thread-1",
  });
  assert.equal(checkpointRestore.request.responseKind, "git-arc-restore");

  const checkpointPathRestore = await parseWorkbenchAgentCliCommand([
    "git", "arc", "restore", "--ref", "abc", "--", "src/one.ts", "src/two.ts",
  ], gitOptions);
  assert.equal(checkpointPathRestore.kind, "request");
  assert.deepEqual(checkpointPathRestore.request.body, {
    action: "restore",
    checkpointCommit: "abc",
    cwd: "C:/workspace",
    paths: ["src/one.ts", "src/two.ts"],
    threadId: "thread-1",
  });

  const powerShellCheckpointPathRestore = await parseWorkbenchAgentCliCommand([
    "git", "arc", "restore", "--ref", "abc", "src/one.ts", "src/two.ts",
  ], gitOptions);
  assert.equal(powerShellCheckpointPathRestore.kind, "request");
  assert.deepEqual(powerShellCheckpointPathRestore.request, checkpointPathRestore.request);

  const baselinePathRestore = await parseWorkbenchAgentCliCommand([
    "git", "arc", "restore", "--", "src/one.ts",
  ], gitOptions);
  assert.equal(baselinePathRestore.kind, "request");
  assert.deepEqual(baselinePathRestore.request.body, {
    action: "restore",
    cwd: "C:/workspace",
    paths: ["src/one.ts"],
    threadId: "thread-1",
  });

  assert.equal((await parseWorkbenchAgentCliCommand(["git", "arc", "restore", "--confirm"], gitOptions)).kind, "error");

  const ripgrep = await parseWorkbenchAgentCliCommand([
    "rg", "--", "-n", "a pattern with 'quotes'", "webapp",
  ], { cwd: "C:/workspace" });
  assert.equal(ripgrep.kind, "request");
  assert.deepEqual(ripgrep.request, {
    body: { args: ["-n", "a pattern with 'quotes'", "webapp"], cwd: "C:/workspace" },
    method: "POST",
    path: "/api/rg",
    responseKind: "native",
  });

  const ripgrepHelp = await parseWorkbenchAgentCliCommand(["rg", "--", "--help"], { cwd: "C:/workspace" });
  assert.equal(ripgrepHelp.kind, "request");
  assert.deepEqual(ripgrepHelp.request.body, { args: ["--help"], cwd: "C:/workspace" });

  const browse = await parseWorkbenchAgentCliCommand([
    "browse", "run", "--thread", "thread-1", "--session", "research",
    "--command", "open http://localhost:3000 --headless",
    "--command", "snapshot --compact", "--var", "url=http://localhost:3000",
  ], { cwd: "C:/workspace" });
  assert.equal(browse.kind, "request");
  assert.deepEqual(browse.request.body, {
    commands: ["open http://localhost:3000 --headless", "snapshot --compact"],
    cwd: "C:/workspace",
    session: "research",
    threadId: "thread-1",
    vars: { url: "http://localhost:3000" },
  });
});

test("parses the cwd-owned subagent suite and requires managed thread identity", async () => {
  const options = {
    callerThreadId: "parent-thread",
    cwd: "C:/workspace",
    workbenchOrigin: "http://localhost:3000",
  };
  const list = await parseWorkbenchAgentCliCommand(["subagent", "list", "--settled", "--limit", "20", "--cursor", "next-page"], options);
  assert.equal(list.kind, "request");
  assert.deepEqual(list.request, {
    body: {
      action: "list",
      callerThreadId: "parent-thread",
      cursor: "next-page",
      cwd: "C:/workspace",
      limit: 20,
      settled: true,
    },
      method: "POST",
      path: "/api/subagents",
      responseKind: "subagent-list",
    });
  const profiles = await parseWorkbenchAgentCliCommand(["subagent", "profiles"], options);
  assert.equal(profiles.kind, "request");
  assert.deepEqual(profiles.request, {
    body: {
      action: "profiles",
      callerThreadId: "parent-thread",
      cwd: "C:/workspace",
      workbenchOrigin: "http://localhost:3000",
    },
    method: "POST",
    path: "/api/subagents",
    responseKind: "tool-result",
  });

  const create = await parseWorkbenchAgentCliCommand([
    "subagent", "create", "--profile", "profile-1", "--name", "SparkleScout",
    "--title", "Inspect code", "--message", "Find the bug.",
    "--user-visible-simple-version", "Asked SparkleScout to find the bug.",
  ], options);
  assert.equal(create.kind, "request");
  assert.deepEqual(create.request.body, {
    action: "create",
    callerThreadId: "parent-thread",
    cwd: "C:/workspace",
    message: "Find the bug.",
    name: "SparkleScout",
    profileId: "profile-1",
    title: "Inspect code",
    userVisibleSimpleVersion: "Asked SparkleScout to find the bug.",
    workbenchOrigin: "http://localhost:3000",
  });
  assert.equal(create.request.responseKind, "subagent-create");

  const missingCreateSummary = await parseWorkbenchAgentCliCommand([
    "subagent", "create", "--profile", "profile-1", "--name", "SparkleScout",
    "--title", "Inspect code", "--message", "Find the bug.",
  ], options);
  assert.equal(missingCreateSummary.kind, "error");

  const globalMessage = await parseWorkbenchAgentCliCommand([
    "message", "agent", "--thread", "review-target", "--message", "Please fix the cancellation race.",
    "--user-visible-simple-version", "Asked for the race fix.",
  ], options);
  assert.equal(globalMessage.kind, "request");
  assert.deepEqual(globalMessage.request, {
    body: {
      callerThreadId: "parent-thread",
      cwd: "C:/workspace",
      message: "Please fix the cancellation race.",
      threadId: "review-target",
      userVisibleSimpleVersion: "Asked for the race fix.",
      workbenchOrigin: "http://localhost:3000",
    },
    method: "POST",
    path: "/api/message",
    responseKind: "native",
  });

  assert.equal((await parseWorkbenchAgentCliCommand([
    "message", "agent", "--thread", "target", "--parent", "--message", "Ambiguous.", "--user-visible-simple-version", "Ambiguous.",
  ], options)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "message", "agent", "--thread", "target", "--message", "Missing simple version.",
  ], options)).kind, "error");

  const wait = await parseWorkbenchAgentCliCommand([
    "subagent", "wait", "--id", "child-thread", "--id", "other-child", "--yield-ms", "60000",
  ], options);
  assert.equal(wait.kind, "request");
  if (wait.kind === "request") {
    const { yieldUntil: _deadline, ...body } = wait.request.body!;
    assert.deepEqual(body, {
      action: "wait",
      callerThreadId: "parent-thread",
      cwd: "C:/workspace",
      threadIds: ["child-thread", "other-child"],
      workbenchOrigin: "http://localhost:3000",
    });
  }
  assert.equal((await parseWorkbenchAgentCliCommand([
    "subagent", "wait", "--id", "child-thread", "--id", "child-thread", "--yield-ms", "60000",
  ], options)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["subagent", "stop", "--id", "child-thread"], options)).kind, "request");
  assert.equal((await parseWorkbenchAgentCliCommand(["subagent", "profiles"], { ...options, callerThreadId: null })).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["subagent", "list"], { ...options, callerThreadId: null })).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["subagent", "list", "--limit", "21"], options)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "subagent", "create", "--profile", "profile-1", "--name", "missingfields",
  ], options)).kind, "error");
});

test("rejects arbitrary request capabilities and unsafe restore", async () => {
  for (const args of [
    ["request", "--url", "http://localhost:43210/api/file"],
    ["git", "arc", "compare", "--thread", "thread-1", "--ref", "abc", "--", "src/file.ts"],
    ["git", "arc", "restore", "--thread", "thread-1", "--ref", "abc"],
    ["git", "arc", "restore", "--ref", "abc"],
    ["thread", "recall", "search", "--thread", "thread-1", "--query", "text", "--limit", "many"],
    ["thread", "recall", "expand", "--thread", "thread-1", "--ref", "agent:item", "--before", "-1"],
  ]) {
    const parsed = await parseWorkbenchAgentCliCommand(args);
    assert.equal(parsed.kind, "error");
  }
});

test("every deprecated checkpoint command returns the current plan and arc migration guide", async () => {
  let guide: string | null = null;
  for (const command of ["baseline", "plan", "implement", "compare", "diff", "commit", "restore"]) {
    const canonical = await parseWorkbenchAgentCliCommand(["git", "checkpoint", command]);
    const alias = await parseWorkbenchAgentCliCommand(["checkpoint", command]);
    assert.deepEqual(alias, canonical);
    assert.equal(canonical.kind, "help");
    guide ??= canonical.help;
    assert.equal(canonical.help, guide);
  }
});

test("routes canonical, compatibility, and leaf help to the nearest owning group", async () => {
  const canonicalRecall = await parseWorkbenchAgentCliCommand(["thread", "recall", "--help"]);
  const contextRecall = await parseWorkbenchAgentCliCommand(["thread", "context", "search", "--help"]);
  assert.deepEqual(contextRecall, canonicalRecall);

  const canonicalArc = await parseWorkbenchAgentCliCommand(["git", "arc", "--help"]);
  const arcLeaf = await parseWorkbenchAgentCliCommand(["git", "arc", "claims", "--help"]);
  assert.deepEqual(arcLeaf, canonicalArc);

  const browse = await parseWorkbenchAgentCliCommand(["browse", "--help"]);
  const browseLeaf = await parseWorkbenchAgentCliCommand(["browse", "run", "--help"]);
  assert.deepEqual(browseLeaf, browse);
});

test("maps composable reload switches to one deduplicated fixed request", async () => {
  const unmanaged = { callerThreadId: null, reloadCatalog };
  const parsed = await parseWorkbenchAgentCliCommand([
    "reload", "--server:codex", "--harness:opencode", "--server:codex",
    "--server:core+browse", "--server:opencode",
  ], unmanaged);
  if (parsed.kind === "error") throw new Error(parsed.error);
  assert.equal(parsed.kind, "request");
  if (parsed.kind !== "request") return;
  assert.deepEqual(parsed.request, {
    body: { scopes: ["server:codex", "harness:opencode", "server:core", "server:browse", "server:opencode"] },
    method: "POST",
    path: "/api/daemon/reload",
    responseKind: "daemon-reload",
    waitForReload: true,
  });
  assert.equal((await parseWorkbenchAgentCliCommand(["reload"], unmanaged)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["daemon", "reload", "--daemon-logic"], unmanaged)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand([
    "browse", "run", "--thread", "thread-1", "--command", "doctor", "--stream-progress",
  ])).kind, "error");
  const callerLaunched = await parseWorkbenchAgentCliCommand([
    "reload", "--server:topology", "--server:mcp",
  ], { callerHarness: "codex", callerThreadId: "thread-one", cwd: "C:/workspace", reloadCatalog });
  assert.equal(callerLaunched.kind, "request");
  if (callerLaunched.kind === "request") assert.deepEqual(callerLaunched.request.body, {
    scopes: ["server:topology", "server:mcp"],
  });
});

test("keeps reload hidden while direct reload help explains user ownership", async () => {
  const unmanaged = { callerThreadId: null, reloadCatalog };
  const parsed = await parseWorkbenchAgentCliCommand(["reload", "--all"], unmanaged);
  assert.equal(parsed.kind, "request", parsed.kind === "error" ? parsed.error : undefined);
  assert.deepEqual(parsed.request.body, { all: true });
  const unsafeAll = await parseWorkbenchAgentCliCommand(["reload", "--all", "--unsafe"], unmanaged);
  assert.equal(unsafeAll.kind, "request");
  if (unsafeAll.kind === "request") assert.deepEqual(unsafeAll.request.body, { all: true, unsafe: true });
  const explicitServer = await parseWorkbenchAgentCliCommand(["reload", "--harness:opencode"], unmanaged);
  assert.equal(explicitServer.kind, "request");
  if (explicitServer.kind === "request") {
    assert.deepEqual(explicitServer.request.body, {
      scopes: ["harness:opencode"],
    });
  }
  const hard = await parseWorkbenchAgentCliCommand(["reload", "--hard"], unmanaged);
  assert.equal(hard.kind, "request");
  if (hard.kind === "request") assert.deepEqual(hard.request.body, { scopes: ["server:process"] });
  assert.equal((await parseWorkbenchAgentCliCommand(["reload", "--hard", "--all"], unmanaged)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["reload", "--server:process"], unmanaged)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["reload", "--unsafe"], unmanaged)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["daemon", "reload", "--server:core"], unmanaged)).kind, "error");
  const reloadDefinition = listWorkbenchAgentCommands(reloadCatalog, "cli").find(({ words }) => words.join(" ") === "reload");
  assert.ok(reloadDefinition);
  assert.equal(reloadDefinition.mcpDeferred, true);
  assert.equal(reloadDefinition.hideFromRootHelp, true);
  assert.equal(reloadDefinition.inputSchema.safeParse({ scopes: ["server:mcp"] }).success, true);
  assert.equal(reloadDefinition.inputSchema.safeParse({ scopes: ["harness:codex"] }).success, true);
  const help = await parseWorkbenchAgentCliCommand(["--help"], unmanaged);
  assert.equal(help.kind, "help");
  if (help.kind === "help") {
    assert.doesNotMatch(help.help, /wb reload|--hard|--unsafe|server:process|harness:(?:codex|opencode)/u);
  }
  const reloadHelp = await parseWorkbenchAgentCliCommand(["reload", "--help"], unmanaged);
  assert.equal(reloadHelp.kind, "help");
  if (reloadHelp.kind === "help") {
    assert.match(reloadHelp.help, /--all/u);
    assert.match(reloadHelp.help, /wb reload \[--all \[--unsafe\] \| --<scope> \.\.\. \| --hard\]/u);
    assert.match(reloadHelp.help, /--server:core\+browse\+mcp/u);
    assert.match(reloadHelp.help, /--hard/u);
    assert.match(reloadHelp.help, /--unsafe/u);
    assert.match(reloadHelp.help, /--harness:codex/u);
    assert.match(reloadHelp.help, /--harness:opencode/u);
    assert.match(reloadHelp.help, /reloading is the responsibility of the user\. if you intend to do a reload, you should be operating with the user's permission\./u);
  }
});

test("runs the launcher transport and preserves the server response", async () => {
  const unusableTempPath = path.join(temporaryDirectoryPath, "not-a-directory");
  await writeFile(unusableTempPath, "The launcher transport must not use this as a temp directory.", "utf8");
  const env = {
    ...process.env,
    TEMP: unusableTempPath,
    TMP: unusableTempPath,
    TMPDIR: unusableTempPath,
    WORKBENCH_DATA_ROOT: temporaryDataRootPath,
  };
  const result = await execFileAsync(launcherPath, [
    "thread", "recall", "search", "--thread", recalledThreadId, "--query", "needle", "--kind", "commentary",
  ], {
    cwd: temporaryDirectoryPath,
    env,
  });
  assert.equal(result.stdout, "recall page via POST\n");
  assert.equal(result.stderr, "");
  assert.equal(requests.at(-1)?.url, `/api/thread-context/${recalledThreadId}`);
  assert.deepEqual(JSON.parse(requests.at(-1)?.body ?? "{}"), {
    action: "search",
    kinds: ["commentary"],
    query: "needle",
  });

  await assert.rejects(
    execFileAsync(launcherPath, ["unsupported-command"], {
      cwd: temporaryDirectoryPath,
      env,
    }),
    (error: NodeJS.ErrnoException & { stderr?: string; stdout?: string }) => {
      assert.equal(error.stdout, "");
      assert.match(error.stderr ?? "", /Unsupported wb command: unsupported-command/u);
      assert.doesNotMatch(error.stderr ?? "", /mktemp|workbench-agent-response/u);
      return true;
    },
  );
});

test("streams hook stdin, preserves claim decisions, and allows transport failures", async () => {
  const env = {
    ...process.env,
    CODEX_THREAD_ID: "",
    WORKBENCH_DATA_ROOT: temporaryDataRootPath,
    WORKBENCH_HARNESS: "codex",
    WORKBENCH_ORIGIN: origin,
    WORKBENCH_THREAD_ID: "",
  };
  const hookArgs = ["__hook", "apply-patch-claim"];
  const hookInput = (filePath: string) => JSON.stringify({
    cwd: temporaryDirectoryPath,
    session_id: hookNativeThreadId,
    tool_use_id: "patch-one",
    tool_input: { command: `*** Begin Patch\n*** Update File: ${filePath}\n@@\n-old\n+new\n*** End Patch` },
    tool_name: "apply_patch",
    turn_id: "turn-one",
  });
  for (const [command, args] of [
    [launcherPath, hookArgs],
    [process.execPath, [path.join(repositoryRoot, "cli/dispatch.mjs"), ...hookArgs]],
    [process.execPath, [path.join(repositoryRoot, "package/wb"), ...hookArgs]],
  ] satisfies [string, string[]][]) {
    const allowed = await execFileWithInput(command, args, hookInput("claimed.ts"), {
      cwd: temporaryDirectoryPath,
      env,
    });
    assert.equal(allowed.exitCode, 0, allowed.stderr);
    assert.equal(allowed.stderr, "");
    assert.deepEqual(JSON.parse(allowed.stdout), {}, `${command} ${args[0]}`);

    const denied = await execFileWithInput(command, args, hookInput("unclaimed.ts"), {
      cwd: temporaryDirectoryPath,
      env,
    });
    assert.equal(denied.exitCode, 0, denied.stderr);
    assert.equal(denied.stderr, "");
    const deniedDecision = JSON.parse(denied.stdout) as { additionalContext?: string; hookSpecificOutput: { permissionDecision: string }; systemMessage?: string };
    assert.equal(deniedDecision.hookSpecificOutput.permissionDecision, "deny");
    assert.match(deniedDecision.systemMessage ?? "", /^workbench:file-change-failure:v1:/u);
    assert.equal(deniedDecision.additionalContext, undefined);
  }

  const unavailable = await execFileWithInput(launcherPath, hookArgs, hookInput("unavailable.ts"), {
    cwd: temporaryDirectoryPath,
    env,
  });
  assert.equal(unavailable.exitCode, 0);
  assert.equal(unavailable.stderr, "");
  assert.equal(JSON.parse(unavailable.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.match(JSON.parse(unavailable.stdout).hookSpecificOutput.permissionDecisionReason, /claim registry unavailable/u);

  const disconnectedDataRoot = path.join(temporaryDirectoryPath, "disconnected-data");
  await publishDaemonEndpoint(path.join(disconnectedDataRoot, "daemon", "runtime.json"), {
    version: 1,
    instanceId: randomUUID(),
    pid: process.pid,
    origin: "http://127.0.0.1:1",
  });
  const disconnected = await execFileWithInput(launcherPath, hookArgs, hookInput("claimed.ts"), {
    cwd: temporaryDirectoryPath,
    env: { ...env, WORKBENCH_DATA_ROOT: disconnectedDataRoot },
  });
  assert.equal(disconnected.exitCode, 0);
  assert.deepEqual(JSON.parse(disconnected.stdout), {});

  // Providers run the hook through their own shell; the installed launcher must answer from PATH there too.
  const shellEnv: NodeJS.ProcessEnv = { ...env, WORKBENCH_DATA_ROOT: temporaryDataRootPath };
  await new WorkbenchAgentCliEnvironment({
    checkoutRoot: repositoryRoot,
    legacyShimDirectoryPath: path.join(temporaryDirectoryPath, "hook-legacy"),
    stage: new NativeArtifactStage({ runtimeRoot: path.join(temporaryDirectoryPath, "hook-runtime") }),
  }).install(shellEnv);
  const nested = process.platform === "win32"
    ? await execFileWithInput("pwsh", ["-NoProfile", "-Command", "wb __hook apply-patch-claim"], hookInput("unclaimed.ts"), {
      cwd: temporaryDirectoryPath, env: shellEnv,
    })
    : await execFileWithInput("bash", ["-c", "wb __hook apply-patch-claim"], hookInput("unclaimed.ts"), {
      cwd: temporaryDirectoryPath, env: shellEnv,
    });
  assert.equal(nested.exitCode, 0, nested.stderr);
  assert.equal(nested.stderr, "");
  assert.equal(JSON.parse(nested.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("Workbench's own runs as a thread skip its agent's workflow gates; the thread's agent and other threads' runs do not", async () => {
  const args = ["thread", "recall", "search", "--thread", recalledThreadId, "--query", "needle"];
  const run = (env: Record<string, string>) => execFileAsync(launcherPath, args, {
    cwd: temporaryDirectoryPath,
    env: { ...process.env, WORKBENCH_DATA_ROOT: temporaryDataRootPath, WORKBENCH_THREAD_ID: gatedThreadId, WORKBENCH_HARNESS: "claude", ...env },
  });
  const refused = (pattern: RegExp) => (error: NodeJS.ErrnoException & { stderr?: string }) => {
    assert.match(error.stderr ?? "", pattern);
    return true;
  };
  await assert.rejects(run({ [WORKBENCH_RUN_TOKEN_ENV]: "" }), refused(/gated thread denies every tool/u));
  const otherRun = issueWorkbenchRunToken(recalledThreadId);
  const gatedRun = issueWorkbenchRunToken(gatedThreadId);
  try {
    await assert.rejects(run({ [WORKBENCH_RUN_TOKEN_ENV]: otherRun.token }), refused(/gated thread denies every tool/u));
    const result = await run({ [WORKBENCH_RUN_TOKEN_ENV]: gatedRun.token });
    assert.equal(result.stdout, "recall page via POST\n", "neither the mode gate nor the MCP-only redirect applies");
  } finally {
    otherRun.release();
    gatedRun.release();
  }
  await assert.rejects(run({ [WORKBENCH_RUN_TOKEN_ENV]: gatedRun.token }), refused(/gated thread denies every tool/u));
});

test("the launcher completes reload requests that outlive their first status read", async () => {
  reloadStatusReadCount = 0;
  const result = await execFileAsync(launcherPath, ["reload", "--server:codex"], {
    cwd: temporaryDirectoryPath,
    env: { ...process.env, CODEX_THREAD_ID: "", WORKBENCH_DATA_ROOT: temporaryDataRootPath, WORKBENCH_THREAD_ID: "" },
  });
  assert.equal(result.stdout, "Reload succeeded.\nApplied: server:codex\nQueued: none\n");
  const reloadPost = [...requests].reverse().find((request) => request.url === "/daemon/reload" && request.method === "POST");
  assert.deepEqual(JSON.parse(reloadPost?.body ?? "{}"), { scopes: ["server:codex"] });
});

test("skill CLI requires a managed caller and routes its name without output adornments", async () => {
  const context = {
    callerHarness: "codex",
    callerThreadId: "thread-one",
    cwd: "C:/workspace",
  };
  const parsed = await parseWorkbenchAgentCliCommand(["skill", "react"], context);
  assert.equal(parsed.kind, "request");
  if (parsed.kind !== "request") return;
  assert.deepEqual(parsed.request.body, {
    cwd: "C:/workspace", name: "react", threadId: "thread-one",
  });
  assert.equal(parsed.request.path, "/api/skill");
  assert.equal(parsed.request.responseKind, "native");
  for (const args of [["skill", "--locate", "react"], ["skill", "react", "--locate"]]) {
    const located = await parseWorkbenchAgentCliCommand(args, context);
    assert.equal(located.kind, "request");
    if (located.kind !== "request") return;
    assert.deepEqual(located.request.body, {
      cwd: "C:/workspace", locate: true, name: "react", threadId: "thread-one",
    });
  }
  assert.equal((await parseWorkbenchAgentCliCommand(["skill", "--locate"], context)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(
    ["skill", "react"], { ...context, callerThreadId: null },
  )).kind, "error");
  const help = await parseWorkbenchAgentCliCommand(["skill", "--help"]);
  assert.equal(help.kind, "help");
  assert.match(help.help, /wb skill \[--locate\] <name>/u);
});

test("compare keeps CLI text and MCP file facts from the same response", () => {
  const change = { additions: 1, deletions: 0, diff: "diff --git a/a.ts b/a.ts", kind: { type: "add" }, path: "a.ts" };
  const request: WorkbenchAgentCliRequest = {
    body: { action: "compare" },
    method: "POST",
    path: "/daemon/git-arc",
    responseKind: "git-arc-compare",
  };
  const output = adaptWorkbenchAgentCliResponse({
    httpOk: true,
    request,
    text: JSON.stringify({ checkpointCommit: "a".repeat(40), scopePaths: ["a.ts"], changes: [change] }),
  });
  assert.match(output.stdout, /A\t\+1\t-0\ta\.ts/u);
  assert.deepEqual(output.structuredContent?.kind === "success" ? output.structuredContent.changes : null, [{ ...change, diff: "" }]);
});

test("arc stash commands are argument-free whole-arc operations with conflict guidance", async () => {
  for (const [word, action] of [["stash", "arcStash"], ["unstash", "arcUnstash"]] as const) {
    const definition = listWorkbenchAgentCommands().find(({ words }) => words.join(" ") === `git ${word} arc`);
    assert.ok(definition);
    const parsed = await parseWorkbenchAgentCliCommand(["git", word, "arc"], gitArcOptions);
    assert.equal(parsed.kind, "request");
    if (parsed.kind !== "request") assert.fail("Expected stash request.");
    assert.equal(parsed.request.body?.action, action);
    assert.equal((await parseWorkbenchAgentCliCommand(["git", word, "arc", "one.ts"], gitArcOptions)).kind, "error");
    await assert.rejects(definition.buildRequestFromJson({ paths: ["one.ts"] }, {
      ...gitArcOptions, callerHarness: "codex", knownToolIds: new Set(), workbenchOrigin: null, workbenchRoot: false,
    }));
  }
  const parsed = await parseWorkbenchAgentCliCommand(["git", "unstash", "arc"], gitArcOptions);
  assert.equal(parsed.kind, "request");
  if (parsed.kind !== "request") assert.fail("Expected unstash request.");
  const output = adaptWorkbenchAgentCliResponse({
    httpOk: true,
    request: parsed.request,
    text: JSON.stringify({
      checkpointCommit: "a".repeat(40),
      conflictedPaths: ["src/a.ts"],
      intentName: "resume work",
      phase: "active",
      scopePaths: ["src/a.ts"],
      stashedPaths: [],
    }),
  });
  assert.match(output.stdout, /Resolve the conflict markers directly/u);
  assert.deepEqual(parseGitArcReceipt(output.stdout)?.conflictedPaths, ["src/a.ts"]);
});

test("dirt stash commands name their stash and receipt what they saved, restored or dropped", async () => {
  const stash = await parseWorkbenchAgentCliCommand(["git", "stash", "dirt", "--name", "perf-a", "--", "src/a.ts"], gitArcOptions);
  if (stash.kind !== "request") assert.fail("Expected dirt stash request.");
  assert.deepEqual(stash.request.body && { action: stash.request.body.action, name: stash.request.body.name, paths: stash.request.body.paths },
    { action: "arcStashDirt", name: "perf-a", paths: ["src/a.ts"] });
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "stash", "dirt", "--", "src/a.ts"], gitArcOptions)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "stash", "dirt", "--name", "perf-a"], gitArcOptions)).kind, "error");
  assert.equal((await parseWorkbenchAgentCliCommand(["git", "stash", "dirt", "--name", "bad name", "--", "a.ts"], gitArcOptions)).kind, "error");
  const discard = await parseWorkbenchAgentCliCommand(["git", "unstash", "dirt", "--name", "perf-a", "--discard"], gitArcOptions);
  if (discard.kind !== "request") assert.fail("Expected dirt unstash request.");
  assert.equal(discard.request.body?.action, "arcUnstashDirt");
  assert.equal(discard.request.body?.discard, true);

  const result = (request: typeof stash.request, operation: string, conflictedPaths: string[] = []) => adaptWorkbenchAgentCliResponse({
    httpOk: true, request,
    text: JSON.stringify({
      checkpointCommit: "a".repeat(40), conflictedPaths, intentName: "perf", name: "perf-a", operation,
      paths: ["src/a.ts"], scopePaths: ["src/a.ts", "src/b.ts"],
    }),
  });
  const saved = parseGitArcReceipt(result(stash.request, "stash").stdout);
  assert.equal(saved?.action, "stash-dirt");
  assert.equal(saved?.dirtStash, "perf-a");
  assert.deepEqual(saved?.stashedPaths, ["src/a.ts"]);
  assert.equal(saved?.claimedPathCount, 2);
  const unstash = await parseWorkbenchAgentCliCommand(["git", "unstash", "dirt", "--name", "perf-a"], gitArcOptions);
  if (unstash.kind !== "request") assert.fail("Expected dirt unstash request.");
  const restoredOutput = result(unstash.request, "unstash", ["src/a.ts"]).stdout;
  const restored = parseGitArcReceipt(restoredOutput);
  assert.equal(restored?.action, "unstash-dirt");
  assert.deepEqual(restored?.restoredPaths, ["src/a.ts"]);
  assert.deepEqual(restored?.conflictedPaths, ["src/a.ts"]);
  assert.match(restoredOutput, /Resolve the conflict markers directly/u);
  const dropped = parseGitArcReceipt(result(discard.request, "discard").stdout);
  assert.equal(dropped?.action, "discard-dirt");
  assert.deepEqual(dropped?.stashedPaths, ["src/a.ts"]);
});

test("agent and root launchers follow endpoint publication instead of inherited origin", async () => {
  const rotatedRequests: string[] = [];
  let rotatedEndpoint!: WorkbenchDaemonEndpoint;
  const rotatedServer = http.createServer((request, response) => {
    if (request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(rotatedEndpoint));
      return;
    }
    rotatedRequests.push(request.url ?? "");
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end("rotated\n");
  });
  await new Promise<void>((resolve) => rotatedServer.listen(0, "127.0.0.1", resolve));
  try {
    const rotatedAddress = rotatedServer.address();
    assert(rotatedAddress && typeof rotatedAddress === "object");
    rotatedEndpoint = {
      version: 1,
      instanceId: randomUUID(),
      pid: process.pid,
      origin: `http://127.0.0.1:${rotatedAddress.port}`,
    };
    await publishDaemonEndpoint(path.join(temporaryDataRootPath, "daemon", "runtime.json"), rotatedEndpoint);
    const env = {
      ...process.env,
      WORKBENCH_DATA_ROOT: temporaryDataRootPath,
      WORKBENCH_ORIGIN: origin,
    };
    const [bash] = await new WorkbenchBootstrapCommand().resolve("bash");
    for (const [command, args] of [[launcherPath, []], [bash, [rootLauncherPath]]] as const) {
      const result = await execFileAsync(command, [...args, "subagent", "list"], {
        cwd: temporaryDirectoryPath,
        env,
      });
      assert.equal(result.stdout, "rotated\n");
    }
    assert.deepEqual(rotatedRequests, ["/daemon/agent-command", "/daemon/agent-command"]);
  } finally {
    await new Promise<void>((resolve, reject) => rotatedServer.close((error) => error ? reject(error) : resolve()));
    await publishDaemonEndpoint(path.join(temporaryDataRootPath, "daemon", "runtime.json"), publishedEndpoint);
  }
});

test("the launcher rejects a stale daemon publication before dispatch", async () => {
  const staleDataRoot = path.join(temporaryDirectoryPath, "stale-daemon-data");
  await publishDaemonEndpoint(path.join(staleDataRoot, "daemon", "runtime.json"), {
    version: 1,
    instanceId: randomUUID(),
    pid: process.pid,
    origin: "http://127.0.0.1:1",
  });
  await assert.rejects(
    execFileAsync(launcherPath, ["subagent", "list"], {
      cwd: temporaryDirectoryPath,
      env: {
        ...process.env,
        WORKBENCH_DATA_ROOT: staleDataRoot,
        WORKBENCH_ORIGIN: origin,
      },
    }),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.match(error.stderr ?? "", /published daemon endpoint is stale or unreachable/u);
      assert.match(error.stderr ?? "", /wb ports/u);
      return true;
    },
  );
});

test("adapts semantic text, useful JSON, native documents, and plain errors", () => {
  const request = (
    responseKind: WorkbenchAgentCliRequest["responseKind"],
    body: WorkbenchAgentCliRequest["body"] = {},
  ): WorkbenchAgentCliRequest => ({ body, method: "POST", path: "/fixed", responseKind });
  const adapt = (responseKind: WorkbenchAgentCliRequest["responseKind"], payload: object | string, body?: WorkbenchAgentCliRequest["body"], httpOk = true) => (
    adaptWorkbenchAgentCliResponse({
      httpOk,
      request: request(responseKind, body),
      text: typeof payload === "string" ? payload : JSON.stringify(payload),
    })
  );

  assert.deepEqual(adapt("thread-title", { changed: true, title: "Clean output" }), {
    exitCode: 0,
    stderr: "",
    stdout: "Task title set: Clean output\n",
  });
  assert.deepEqual(adapt("thread-title", { changed: false, title: "Clean output" }), {
    exitCode: 0,
    stderr: "",
    stdout: "Task title already matches\n",
  });
  assert.deepEqual(adapt("thread-title-get", { title: "Current task" }), {
    exitCode: 0,
    stderr: "",
    stdout: "Task title: Current task\n",
  });
  assert.deepEqual(adapt("thread-title-get", { title: "" }), {
    exitCode: 0,
    stderr: "",
    stdout: "No task title is set.\n",
  });
  assert.equal(adapt("thread-refresh", { accepted: true }).stdout, "Thread refresh scheduled.\n");
  const planRef = "a".repeat(40);
  const successorRef = "b".repeat(40);
  const planResponse = adapt("git-arc-plan", {
    checkpointCommit: planRef,
    intentName: "Polish arc UI",
    scopePaths: ["src/one.ts"],
    addedClaims: ["src/one.ts"],
  }, { action: "plan", paths: ["src/one.ts"] });
  assert.equal(parseGitArcReceipt(planResponse.stdout)?.plannedPathCount, 1);
  assert.deepEqual(parseGitArcReceipt(planResponse.stdout)?.additionalClaims, ["src/one.ts"]);
  assert.deepEqual(parseGitArcReceipt(planResponse.stdout)?.claimedPaths, []);
  const skippedPlanResponse = adapt("git-arc-plan", {
    checkpointCommit: planRef,
    intentName: "Skip generated output",
    scopePaths: ["src/one.ts"],
    skippedIgnoredPaths: ["tmp/a.ts", "tmp/b.ts", "tmp/c.ts"],
  }, { action: "plan", paths: ["src/one.ts", "tmp/a.ts", "tmp/b.ts", "tmp/c.ts"] });
  assert.match(
    skippedPlanResponse.stdout,
    /skipped gitignored 3\ntmp\/a\.ts\ntmp\/b\.ts\ntmp\/c\.ts/u,
  );
  assert.equal(adapt("git-arc-add", {
    kind: "noop",
    noOp: true,
    scopePaths: [],
    skippedIgnoredPaths: ["tmp/one.ts"],
  }, { action: "arcAdd", paths: ["tmp/one.ts"] }).stdout, (
    "skipped gitignored 1\ntmp/one.ts\n"
  ));
  assert.equal(adapt("git-arc-adopt", {
    kind: "noop",
    noOp: true,
    scopePaths: [],
    skippedIgnoredPaths: ["tmp/one.ts", "tmp/two.ts"],
  }, { action: "arcAdopt", paths: ["tmp/one.ts", "tmp/two.ts"] }).stdout, (
    "skipped gitignored 2\ntmp/one.ts\ntmp/two.ts\n"
  ));
  const driftResponse = adapt("git-arc-plan", {
    checkpointCommit: successorRef,
    intentName: "Polish arc UI",
    planningDrift: { previousRef: planRef, paths: ["src/one.ts", "src/two.ts"] },
    scopePaths: ["src/one.ts", "src/two.ts"],
  }, { action: "planAdd", paths: ["src/three.ts"] });
  assert.deepEqual(parseGitArcReceipt(driftResponse.stdout)?.planningDrift, [{ previousRef: planRef, paths: ["src/one.ts", "src/two.ts"] }]);
  const recovery = driftResponse.stdout.split("\n").find((line) => line.startsWith("git_arc_diff "))!;
  assert.deepEqual(JSON.parse(recovery.slice("git_arc_diff ".length)), { ref: planRef, paths: ["src/one.ts", "src/two.ts"] });
  const compareResponse = adapt("git-arc-compare", {
    changes: [],
    checkpointCommit: planRef,
    intentName: "Inspect arc",
    scopePaths: ["src/one.ts"],
    unclaimedDirtPaths: ["src/unclaimed.ts"],
  }, { action: "compare" });
  assert.match(compareResponse.stdout, /unclaimed dirt 1\nsrc\/unclaimed\.ts/u);
  const workspaceDiff = adapt("git-arc-diff", {
    changes: [],
    checkpointCommit: planRef,
    diff: "diff --git a/src/one.ts b/src/one.ts\n",
    intentName: null,
    phase: "workspace",
    scopePaths: ["src/one.ts"],
    unclaimedDirtPaths: ["src/one.ts"],
  }, { action: "diff", paths: ["src/one.ts"] });
  assert.deepEqual(parseGitArcReceipt(workspaceDiff.stdout)?.claimedPaths, []);
  assert.equal(parseGitArcReceipt(workspaceDiff.stdout)?.phase, "workspace");
  const proposalCompareResponse = adapt("git-arc-compare", {
    changes: [],
    checkpointCommit: planRef,
    intentName: null,
    proposalId: "proposal-one",
    scopePaths: ["src/one.ts"],
    unclaimedDirtPaths: [],
  }, { action: "compare", ref: "proposal-one" });
  assert.equal(parseGitArcReceipt(proposalCompareResponse.stdout), null);
  const diffResponse = adapt("git-arc-diff", {
    checkpointCommit: planRef,
    diff: "diff --git a/src/one.ts b/src/one.ts\n",
    nextPage: 2,
    oversizedDiffPaths: ["src/giant.ts"],
    scopePaths: ["src/one.ts"],
    unclaimedDirtPaths: [],
  }, { action: "diff", targetThreadId: "target-thread" });
  assert.ok(diffResponse.stdout.includes('git_arc_diff {"threadId":"target-thread","paths":["src/giant.ts"]}'));
  assert.ok(diffResponse.stdout.includes('next git_arc_diff {"threadId":"target-thread","page":2}'));
  const terminalDiffResponse = adapt("git-arc-diff", {
    binaryDiffPaths: ["assets/image.png"],
    checkpointCommit: planRef,
    diff: "",
    nextPage: null,
    oversizedDiffPaths: [],
    scopePaths: ["src/final.ts"],
    unclaimedDirtPaths: [],
  }, { action: "diff" });
  assert.match(terminalDiffResponse.stdout, /No text differences from this baseline\./u);
  assert.match(terminalDiffResponse.stdout, /Binary diff omitted: assets\/image\.png/u);
  assert.doesNotMatch(terminalDiffResponse.stdout, /GIT binary patch/u);
  assert.match(terminalDiffResponse.stdout, /end diff/u);
  const releaseResponse = adapt("git-arc-release", {
    checkpointCommit: planRef,
    intentName: "Release owned work",
    releasedClaims: ["src/dirty.ts"],
    scopePaths: [],
  }, { action: "arcRelease", disown: true });
  assert.deepEqual(parseGitArcReceipt(releaseResponse.stdout)?.removedClaims, ["src/dirty.ts"]);
  assert.equal(parseGitArcReceipt(releaseResponse.stdout)?.claimedPathCount, 0);
  assert.doesNotMatch(releaseResponse.stdout, /remain claimed|Set disown/u);
  const cleanReleaseResponse = adapt("git-arc-release", {
    checkpointCommit: planRef,
    intentName: "Release clean work",
    phase: "resolved",
    releasedClaims: ["src/clean.ts"],
    scopePaths: [],
  }, { action: "arcRelease", disown: false });
  assert.doesNotMatch(cleanReleaseResponse.stdout, /claims remain|Set disown/u);
  const partialReleaseResponse = adapt("git-arc-release", {
    checkpointCommit: planRef,
    intentName: "Release clean work",
    phase: "plan",
    releasedClaims: ["src/clean.ts"],
    scopePaths: ["src/dirty.ts", "odd\nname.ts"],
  }, { action: "arcRelease", disown: false });
  assert.match(
    partialReleaseResponse.stdout,
    /claims remain[^\n]*:\nsrc\/dirty\.ts\n"odd\\nname\.ts"\nSet disown/u,
  );
  const crowded = adapt("git-arc-release", {
    checkpointCommit: planRef, intentName: "Release clean work", phase: "active", releasedClaims: ["src/clean.ts"],
    scopePaths: Array.from({ length: 25 }, (_, index) => `kept/${index}.ts`),
  }, { action: "arcRelease", disown: false });
  assert.ok(!crowded.stdout.includes("kept/24.ts"), "a big kept set is counted, never listed whole");
  assert.match(crowded.stdout, /\+15 more/u);
  assert.deepEqual(parseGitArcReceipt(partialReleaseResponse.stdout)?.removedClaims, ["src/clean.ts"]);
  assert.equal(parseGitArcReceipt(partialReleaseResponse.stdout)?.plannedPathCount, undefined);
  const transferred = adapt("git-arc-release", {
    checkpointCommit: planRef, intentName: "Parent work", phase: "active",
    releasedClaims: ["api:src/one.ts"], scopePaths: ["web:src/two.ts"],
  }, { action: "arcTransferClaims", destination: { kind: "subagent", name: "mira" }, paths: ["api:src/one.ts"] });
  assert.deepEqual(parseGitArcReceipt(transferred.stdout)?.removedClaims, ["api:src/one.ts"]);
  assert.equal(parseGitArcReceipt(transferred.stdout)?.claimedPathCount, 1);
  assert.doesNotMatch(transferred.stdout, /Set disown/u);
  const waitResponse = adapt("git-arc-wait", {
    acquiredClaims: ["api:src/api.ts", "web:src/web.ts"],
    changes: [],
    checkpointCommit: planRef,
    intentName: "Wait and start",
    members: [
      { checkpointCommit: planRef, rootId: "api" },
      { checkpointCommit: successorRef, rootId: "web" },
    ],
    releasedClaims: [],
    scopePaths: ["api:src/api.ts", "web:src/web.ts"],
  }, { action: "arcWait" });
  assert.deepEqual(parseGitArcReceipt(waitResponse.stdout)?.additionalClaims, ["api:src/api.ts", "web:src/web.ts"]);
  assert.deepEqual(parseGitArcReceipt(waitResponse.stdout)?.memberRefs, [
      { ref: planRef, rootId: "api" },
      { ref: successorRef, rootId: "web" },
  ]);
  const proposalWaitResponse = adapt("git-arc-wait", {
    accepted: [{ commitSha: "c".repeat(40), proposalId: "proposal-one", title: "Accept one" }],
  }, { action: "arcWait", proposalId: "proposal-one" });
  assert.match(proposalWaitResponse.stdout, /Proposal acceptance complete:\nproposal-one Accept one as c{40}/u);
  assert.deepEqual(renderGitArcResponse(request("git-arc-wait", {
    action: "arcWait", proposalId: "proposal-one",
  }), {
    accepted: [{ commitSha: "c".repeat(40), proposalId: "proposal-one", title: "Accept one" }],
  }).structuredContent.status.accepted, [{
    commitSha: "c".repeat(40), proposalId: "proposal-one", title: "Accept one",
  }]);
  const emptyProposalWaitResponse = adapt("git-arc-wait", {
    accepted: [],
  }, { action: "arcWait", proposalId: "*" });
  assert.equal(emptyProposalWaitResponse.stdout, "No proposals pending acceptance.\n");
  const editPreview = adapt("git-arc-edit", {
    additions: 1, collisions: [{ owner: "other work", paths: ["src/b.ts"], threadId: "sibling" }], deletions: 1,
    diffs: [{ path: "src/b.ts", patch: "@@ -1 +1 @@\n-old\n+new" }], fileCount: 1, ignoredFileCount: 0,
    files: [{ additions: 1, deletions: 1, lines: [1], movedFrom: "src/a.ts", path: "src/b.ts" }],
    page: 1, pageCount: 1, phase: "preview", session: "abc12345", skippedFileCount: 0,
  }, { action: "arcEditStart" });
  const parsedEdit = parseGitArcEditText(editPreview.stdout);
  assert.deepEqual(parsedEdit?.files.map(({ movedFrom, path }) => ({ movedFrom, path })), [{ movedFrom: "src/a.ts", path: "src/b.ts" }]);
  assert.deepEqual(parsedEdit?.collisions, [{ owner: "other work", paths: ["src/b.ts"], threadId: "sibling" }]);
  assert.match(editPreview.stdout, /^diff src\/b\.ts\n@@ -1 \+1 @@/mu);
  assert.match(editPreview.stdout, /Apply waits until the other threads release/u);
  const structuredEdit = editPreview.structuredContent?.kind === "success" ? editPreview.structuredContent.edit : null;
  assert.deepEqual(structuredEdit?.files.map(({ movedFrom, path }) => ({ movedFrom, path })), [{ movedFrom: "src/a.ts", path: "src/b.ts" }]);
  assert.deepEqual(structuredEdit?.collisions, [{ owner: "other work", paths: ["src/b.ts"], threadId: "sibling" }]);
  assert.deepEqual(structuredEdit?.diffs.map(({ path }) => path), ["src/b.ts"]);
  const largeStack = adapt("git-arc-stack", {
    checkpointCommit: successorRef,
    intentName: "Large fixture stack",
    layerProposals: [{
      changes: Array.from({ length: 1_300 }, (_, index) => ({
        additions: 1, deletions: 0, kind: "add", path: `fixtures/${index}.ts`,
      })),
      description: "",
      proposalId: "large-proposal",
      title: "large fixtures",
    }],
    layerTitle: "fixture migration",
    scopePaths: ["fixtures"],
  }, { action: "arcStack" });
  assert.equal(parseGitArcReceipt(largeStack.stdout)?.stackedProposals?.[0]?.changeCount, 1_300);
  assert.equal(parseGitArcReceipt(largeStack.stdout)?.stackedProposals?.[0]?.changes, null);
  assert.ok(largeStack.stdout.length < 4_000);
  assert.equal(parseGitArcReceipt(adapt("git-arc-propose", {
    proposalId: "proposal-one",
    sourceCheckpoint: successorRef,
  }).stdout)?.proposalId, "proposal-one");
  assert.match(adapt("git-arc-restore", {
    checkpointCommit: successorRef,
    restoredPaths: ["src/one.ts", "src/two.ts"],
  }, { paths: ["src/one.ts", "src/two.ts"] }).stdout, /restored 2\nsrc\/one.ts\nsrc\/two.ts/u);
  assert.match(adapt("git-arc-restore", {
    checkpointCommit: successorRef,
    restoredPaths: [],
  }, { paths: ["src/one.ts"] }).stdout, /restored 0/u);
  assert.deepEqual(adapt("subagent-create", { threadId: "child-thread" }), {
    exitCode: 0,
    stderr: "",
    stdout: "child-thread\n",
  });
  assert.equal(adapt("native", "## Context\n").stdout, "## Context\n");
  assert.equal(adapt("json", { sessions: [{ name: "research" }] }).stdout, '{\n  "sessions": [\n    {\n      "name": "research"\n    }\n  ]\n}\n');
  assert.deepEqual(adapt("native", { error: "Plain failure" }, {}, false), {
    exitCode: 1,
    stderr: "Plain failure\n",
    stdout: "",
  });
  const structuredFailure = adapt("git-arc-plan", {
    error: "Adoption overlaps ordinary plan scope.",
    gitArcFailure: {
      action: "plan",
      code: "adoptedPathOverlap",
      overlaps: [{ adoptedPath: "src/dirty.ts", ordinaryPath: "src/dirty.ts" }],
      version: 1,
    },
  }, { action: "plan", adoptPaths: ["src/dirty.ts"], paths: ["src/dirty.ts"] }, false);
  assert.deepEqual(parseGitArcFailureReceipt(structuredFailure.stderr), {
    action: "plan",
    code: "adoptedPathOverlap",
    overlaps: [{ adoptedPath: "src/dirty.ts", ordinaryPath: "src/dirty.ts" }],
    version: 1,
  });
});

test("unwraps Browse output and honors Browse failure status inside HTTP success", () => {
  const browseRequest: WorkbenchAgentCliRequest = {
    body: { script: "doctor" },
    method: "POST",
    path: "/api/browse",
    responseKind: "browse-command",
  };
  assert.deepEqual(adaptWorkbenchAgentCliResponse({
    httpOk: true,
    request: browseRequest,
    text: JSON.stringify({ exitCode: 0, ok: true, stderr: "warning\n", stdout: "doctor result\n" }),
  }), {
    exitCode: 0,
    stderr: "warning\n",
    stdout: "doctor result\n",
  });
  assert.deepEqual(adaptWorkbenchAgentCliResponse({
    httpOk: true,
    request: browseRequest,
    text: JSON.stringify({ error: "Browse exploded", exitCode: 7, ok: false, stderr: "details", stdout: "" }),
  }), {
    exitCode: 7,
    stderr: "Browse exploded\ndetails\n",
    stdout: "",
  });
});

test("parses current-plan creation and revision commands", async () => {
  const empty = await parseWorkbenchAgentCliCommand(["git", "plan", "claims", "-m", "Draft"], gitArcOptions);
  assert.equal(empty.kind, "request");
  const adopted = await parseWorkbenchAgentCliCommand([
    "git", "plan", "claims", "-m", "Adopt dirt", "--", "*src/dirty-a.ts", "*src/dirty-b.ts", "src/clean.ts",
  ], gitArcOptions);
  assert.equal(adopted.kind, "request");
  assert.deepEqual(adopted.request.body, {
    action: "planClaims",
    inherit: false,
    start: false,
    roots: [],
    removePaths: [],
    adoptPaths: ["src/dirty-a.ts", "src/dirty-b.ts"],
    cwd: "C:/workspace",
    intentName: "Adopt dirt",
    addPaths: ["src/clean.ts"],
    threadId: "thread-1",
  });
  const reloadPlan = await parseWorkbenchAgentCliCommand([
    "git", "plan", "claims", "-m", "Reload MCP", "--reload-scope", "server:mcp", "--", "src/clean.ts",
  ], gitArcOptions);
  assert.equal(reloadPlan.kind, "error");
  const add = await parseWorkbenchAgentCliCommand(["git", "plan", "claims", "--inherit", "--", "src/a.ts"], gitArcOptions);
  assert.equal(add.kind, "request");
  assert.deepEqual(add.request.body?.addPaths, ["src/a.ts"]);
  const remove = await parseWorkbenchAgentCliCommand(["git", "plan", "claims", "--inherit", "--", "-src/a.ts"], gitArcOptions);
  assert.equal(remove.kind, "request");
  assert.deepEqual(remove.request.body?.removePaths, ["src/a.ts"]);
  const adopt = await parseWorkbenchAgentCliCommand(["git", "plan", "claims", "--inherit", "--", "*src/a.ts"], gitArcOptions);
  assert.equal(adopt.kind, "request");
  assert.deepEqual(adopt.request.body?.adoptPaths, ["src/a.ts"]);
});

test("parses combined plan start and ref-free start", async () => {
  const combined = await parseWorkbenchAgentCliCommand([
    "git", "plan", "start", "-m", "Continue", "--", "*src/dirty.ts", "src/a.ts",
  ], gitArcOptions);
  assert.equal(combined.kind, "request");
  assert.equal(combined.request.body?.action, "planClaims");
  assert.equal(combined.request.body?.start, true);
  assert.deepEqual(combined.request.body?.adoptPaths, ["src/dirty.ts"]);
  const start = await parseWorkbenchAgentCliCommand(["git", "arc", "start"], gitArcOptions);
  assert.equal(start.kind, "request");
  assert.equal(start.request.body?.action, "arcStart");
});

test("parses explicit plan-ref diff and targeted amend", async () => {
  const diff = await parseWorkbenchAgentCliCommand(["git", "arc", "diff", "--ref", "abcdef1", "--", "src/a.ts"], gitArcOptions);
  assert.equal(diff.kind, "request");
  assert.equal(diff.request.body?.ref, "abcdef1");
  const amend = await parseWorkbenchAgentCliCommand([
    "git", "arc", "propose", "--amend", "proposal-one",
    "--title", "Replacement title", "--description", "Replacement description",
    "--fresh-title", "Fresh title", "--fresh-description", "Fresh description",
  ], gitArcOptions);
  assert.equal(amend.kind, "request");
  assert.equal(amend.request.body?.amendProposalId, "proposal-one");
  assert.equal(amend.request.body?.title, "Replacement title");
  assert.equal(amend.request.body?.description, "Replacement description");
  assert.equal(amend.request.body?.freshTitle, "Fresh title");
  assert.equal(amend.request.body?.freshDescription, "Fresh description");
});
