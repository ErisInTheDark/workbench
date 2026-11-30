/* No production exports. Tests protect tool guards: matching guards run on the resolved input, and any failure refuses the call. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ThreadToolGuard } from "workbench-shared/workbench/thread/workflow-modes";
import type { ThreadJsonScriptRunner } from "../exec/thread-json-script";
import WorkbenchToolGuards, { WORKBENCH_GUARD_FILE_VARIABLE } from "./WorkbenchToolGuards";

function guards(registered: readonly ThreadToolGuard[], outcome: (command: string) => Awaited<ReturnType<ThreadJsonScriptRunner>> | Error) {
  const runs: Array<{ command: string; variable: string; payload: unknown }> = [];
  const run: ThreadJsonScriptRunner = async (_threadId, command, { variable, json }) => {
    runs.push({ command, variable, payload: JSON.parse(json) });
    const result = outcome(command);
    if (result instanceof Error) throw result;
    return result;
  };
  const owner = new WorkbenchToolGuards({
    readGuards: async (_threadId, toolName) => registered.filter(guard => guard.tools.includes(toolName)),
    run,
  });
  return { owner, runs };
}

test("a passing guard lets the call through after reading the resolved input", async () => {
  const { owner, runs } = guards([{ tools: ["subagent_create"], command: "check-brief" }], () => ({ exitCode: 0, output: "brief ok" }));

  assert.equal(await owner.check("thread-1", "subagent_create", { message: "rendered brief" }), null);
  assert.deepEqual(runs, [{
    command: "check-brief",
    variable: WORKBENCH_GUARD_FILE_VARIABLE,
    payload: { tool: "subagent_create", input: { message: "rendered brief" }, threadId: "thread-1" },
  }]);
});

test("the first failing guard refuses with its output and later guards never run", async () => {
  const { owner, runs } = guards([
    { tools: ["subagent_create"], command: "check-brief" },
    { tools: ["subagent_create"], command: "never" },
  ], () => ({ exitCode: 1, output: "self-correcting wording" }));

  const refusal = await owner.check("thread-1", "subagent_create", { message: "NO: instead" });

  assert.match(refusal ?? "", /check-brief[\s\S]*refused subagent_create[\s\S]*self-correcting wording/u);
  assert.deepEqual(runs.map(run => run.command), ["check-brief"]);
});

test("a guard that cannot run refuses instead of passing", async () => {
  const { owner } = guards([{ tools: ["git_arc_propose"], command: "gate" }], () => new Error("sandbox unavailable"));

  assert.match(await owner.check("thread-1", "git_arc_propose", {}) ?? "", /could not run[\s\S]*sandbox unavailable/u);
});

test("tools no guard names run nothing", async () => {
  const { owner, runs } = guards([{ tools: ["subagent_create"], command: "check-brief" }], () => ({ exitCode: 1, output: "" }));

  assert.equal(await owner.check("thread-1", "message_agent", { message: "hi" }), null);
  assert.equal(runs.length, 0);
});
