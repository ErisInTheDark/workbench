/* No production exports. Protect required, replay-stable subagent wait yield windows on CLI and MCP. */
import assert from "node:assert/strict";
import test from "node:test";
import { WORKBENCH_SUBAGENT_COMMANDS } from "./subagent-command-definitions";

const wait = WORKBENCH_SUBAGENT_COMMANDS.find(command => command.words.join(" ") === "subagent wait")!;
const create = WORKBENCH_SUBAGENT_COMMANDS.find(command => command.words.join(" ") === "subagent create")!;
const caller = {
  callerHarness: "codex", callerThreadId: "parent", cwd: process.cwd(),
  knownToolIds: new Set<string>(), workbenchRoot: false, workbenchOrigin: null,
};

test("subagent wait requires a usable yield window on both ingresses", async () => {
  await assert.rejects(wait.buildRequestFromJson({ names: ["mira"] }, caller));
  await assert.rejects(wait.buildRequestFromCli(["--name", "mira"], caller));
  for (const yield_ms of [0, -1, 1.5]) {
    await assert.rejects(wait.buildRequestFromJson({ names: ["mira"], yield_ms }, caller));
  }
});

test("subagent wait builds one deadline that replay can retain", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const request of [
    await wait.buildRequestFromJson({ names: ["mira"], yield_ms: 5000 }, caller),
    await wait.buildRequestFromCli(["--name", "mira", "--yield-ms", "5000"], caller),
  ]) {
    assert.equal(request.body?.yieldUntil, 6000);
    context.mock.timers.tick(1000);
    assert.equal(request.body?.yieldUntil, 6000);
  }
});

test("subagent create names use letters only on both ingresses", async () => {
  for (const name of ["sparkle-scout", "Lily INFINITE", "O'Brien", "Agent1", "Mira!"]) {
    const fields = { profileId: "p", name, title: "t", message: "go", userVisibleSimpleVersion: "go" };
    await assert.rejects(create.buildRequestFromJson(fields, caller));
    await assert.rejects(create.buildRequestFromCli([
      "--profile", "p", "--name", name, "--title", "t", "--message", "go", "--user-visible-simple-version", "go",
    ], caller));
  }
  for (const name of ["Léna", "हीरा"]) {
    const request = await create.buildRequestFromJson({ profileId: "p", name, title: "t", message: "go", userVisibleSimpleVersion: "go" }, caller);
    assert.equal(request.body?.name, name);
  }
});
