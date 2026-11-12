/* No production exports. Protect required, replay-stable subagent wait yield windows on CLI and MCP. */
import assert from "node:assert/strict";
import test from "node:test";
import { WORKBENCH_SUBAGENT_COMMANDS } from "./subagent-command-definitions";

const wait = WORKBENCH_SUBAGENT_COMMANDS.find(command => command.words.join(" ") === "subagent wait")!;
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
