/*
 * No production exports. Tests protect that `wb dirt` routes each mode to its query, resolving paths against the caller's
 * cwd and naming the caller for claims, and refuses mixed modes.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { createWorkbenchReloadCommands } from "./reload-command-definitions";
import type { WorkbenchAgentCommandContext } from "./workbench-agent-command-definition";

const [, dirt] = createWorkbenchReloadCommands([], "operator");
const cwd = path.resolve("/repo/daemon");
const context: WorkbenchAgentCommandContext = {
  callerHarness: "claude", callerThreadId: "caller", cwd, knownToolIds: new Set(), workbenchRoot: true, workbenchOrigin: null,
};

test("plain dirt still reads the workspace snapshot", async () => {
  const request = await dirt.buildRequestFromCli([], context);
  assert.deepEqual([request.method, request.path], ["GET", "/api/daemon/dirt"]);
});

test("paths resolve against the caller's cwd, and after -- even flag-like names are paths", async () => {
  const request = await dirt.buildRequestFromCli(["server/a.ts", "--", "--odd.ts"], context);
  assert.deepEqual(request.body, { action: "paths", paths: [path.resolve(cwd, "server/a.ts"), path.resolve(cwd, "--odd.ts")] });
});

test("claims query names the calling thread and scopes query names the scope", async () => {
  assert.deepEqual((await dirt.buildRequestFromCli(["--claimed"], context)).body, { action: "claimed", cwd, threadId: "caller" });
  assert.deepEqual((await dirt.buildRequestFromCli(["--owns", "harness:claude"], context)).body, { action: "owns", scope: "harness:claude" });
});

test("modes cannot mix and --owns needs a scope", async () => {
  await assert.rejects(dirt.buildRequestFromCli(["--claimed", "a.ts"], context), /only one/u);
  await assert.rejects(dirt.buildRequestFromCli(["--owns"], context), /needs a scope/u);
});
