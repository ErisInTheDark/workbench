/* No production exports. Tests protect where a task slice's claims live, that its run stays sealed until the user resolves it, and when its waiting agent needs attention. */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ProjectIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { isChoosableAgentName } from "workbench-shared/workbench/thread/agent-name";
import type { WorkbenchTaskSlice } from "workbench-shared/workbench/thread/thread-task-slice";
import type { TaskSliceCommand } from "../database/task-slice/WorkbenchTaskSliceStore";
import WorkbenchTaskSliceController from "./WorkbenchTaskSliceController";

const parent = WorkbenchThreadIdSchema.parse("parent");
const projectId = ProjectIdSchema.parse("project");
const cwd = path.resolve("repo");
const turn = WorkbenchTurnIdSchema.parse("turn");
const claims = ["src/parser.ts", "src/transforms.ts"];

function harness({ claimed = claims }: { claimed?: readonly string[] } = {}) {
  let slices: WorkbenchTaskSlice[] = [];
  const events: string[] = [];
  const children = new Map<string, string>();
  const outcomes = new Map<string, "working" | "completed" | "stopped">();
  const store = async (command: TaskSliceCommand) => {
    if (command.kind === "create") slices = [...slices, { ...command.slice, state: "pending", runThreadId: null, completedByThreadId: null }];
    const thread = (value: string | null) => value === null ? null : WorkbenchThreadIdSchema.parse(value);
    if (command.kind === "setRun") slices = slices.map(slice => slice.id === command.sliceId ? { ...slice, runThreadId: thread(command.runThreadId) } : slice);
    if (command.kind === "resolve") slices = slices.map(slice => slice.id === command.sliceId ? {
      ...slice, state: command.state, runThreadId: null, completedByThreadId: thread(command.completedByThreadId),
    } : slice);
    return slices;
  };
  const controller = new WorkbenchTaskSliceController({
    store,
    owner: async threadId => threadId === parent ? { threadId: parent, projectId, cwd } : null,
    changed: () => {},
    latestStop: async () => ({ provider: "Claude", category: "cyber", explanation: null }),
    uncoveredClaims: async (_owner, absolute) => absolute.filter(candidate => !claimed.some(claim => path.resolve(cwd, claim) === candidate)),
    runs: {
      create: async ({ name }) => {
        const threadId = WorkbenchThreadIdSchema.parse(`run-${children.size + 1}`);
        children.set(threadId, name);
        outcomes.set(threadId, "working");
        events.push(`create ${name}`);
        return threadId;
      },
      unsettledNames: async () => new Set([...children.values()].map(name => name.toLocaleLowerCase())),
      name: async (_parent, _project, threadId) => children.get(threadId) ?? null,
      transferClaims: async ({ childName, paths }) => { events.push(`transfer ${childName} ${paths.join(",")}`); },
      forward: async (_project, threadId) => { events.push(`forward ${children.get(threadId)}`); },
      outcome: async (_project, threadId) => outcomes.get(threadId) ?? "working",
      settle: async ({ threadId }) => { events.push(`settle ${children.get(threadId)}`); },
      stop: async threadId => { events.push(`stop ${children.get(threadId)}`); outcomes.set(threadId, "stopped"); },
    },
    activeTurn: async () => turn,
    reportWait: async (_project, _thread, sliceId, turnId) => { events.push(turnId ? `attention ${sliceId === slices[0]?.id}` : "attention ended"); },
    now: () => 1,
  });
  return { controller, events, outcomes, slices: () => slices };
}

test("a slice refuses paths its agent does not hold, and paths another pending slice holds", async () => {
  const { controller } = harness({ claimed: ["src/parser.ts"] });
  await assert.rejects(controller.create(parent, { title: "Match", brief: "Goal", claims }), /Claim every path before slicing it: src\/transforms\.ts/);
  await controller.create(parent, { title: "Match", brief: "Goal", claims: ["src/parser.ts"] });
  await assert.rejects(controller.create(parent, { title: "Again", brief: "Goal", claims: ["src/parser.ts"] }), /Another pending task slice already holds/);
  await assert.rejects(controller.create("child", { title: "Match", brief: "Goal", claims: [] }), /Only top-level Workbench threads can slice tasks/);
});

test("the agent's own edits to held files are fenced until a run takes them, and the stop report is recorded", async () => {
  const { controller, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  assert.deepEqual(slices()[0]!.stop, { provider: "Claude", category: "cyber", explanation: null });
  const parser = path.resolve(cwd, "src/parser.ts");
  assert.deepEqual(await controller.heldPaths(parent, [parser, path.resolve(cwd, "README.md")]), [{ sliceId, paths: [parser] }]);
  await controller.start(parent, sliceId, { profileId: "gpt", brief: "Edited goal" });
  assert.deepEqual(await controller.heldPaths(parent, [parser]), []);
});

test("runs start with distinct provisional names no agent could choose, so each still names itself", async () => {
  const { controller, events } = harness();
  for (let index = 0; index < 28; index++) {
    const sliceId = await controller.create(parent, { title: `Slice ${index}`, brief: "Goal", claims: [] });
    await controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" });
  }
  const names = events.filter(event => event.startsWith("create ")).map(event => event.slice("create ".length));
  assert.equal(new Set(names).size, 28);
  for (const name of names) assert.equal(isChoosableAgentName(name), false, name);
});

test("a run stays sealed with its claims after the user stops it; the next run starts only after it settles them back", async () => {
  const { controller, events, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  await controller.start(parent, sliceId, { profileId: "opus", brief: "Goal" });
  const wren = slices()[0]!.runThreadId!;
  assert.equal(await controller.sealedRun(parent, wren), true);
  await assert.rejects(controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" }), /Stop the subagent running this slice/);
  await controller.stopRun(parent, sliceId);
  assert.equal(slices()[0]!.runThreadId, wren, "a stopped run keeps its slice and claims");
  assert.equal(await controller.sealedRun(parent, wren), true);
  await controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" });
  assert.equal(await controller.sealedRun(parent, wren), false);
  assert.deepEqual(events, [
    "create Run A", "transfer Run A src/parser.ts,src/transforms.ts", "forward Run A",
    "stop Run A", "settle Run A",
    "create Run B", "transfer Run B src/parser.ts,src/transforms.ts", "forward Run B",
  ]);
});

test("a run finishing resolves nothing; only the user's Done settles it and resolves the waited slice", async () => {
  const { controller, events, outcomes, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  await controller.start(parent, sliceId, { profileId: "opus", brief: "Goal" });
  let settled = false;
  const wait = controller.wait(parent, [sliceId], new AbortController().signal, false).then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(events.includes("attention true"));
  const wren = slices()[0]!.runThreadId!;
  outcomes.set(wren, "completed");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "a completed run still waits on the user");
  assert.equal(await controller.sealedRun(parent, wren), true);
  await controller.resolve(parent, sliceId, "doneByUser");
  const result = await wait;
  assert.equal(result.slice.state, "completed");
  assert.equal(result.runName, "Run A");
  assert.equal(events.at(-1), "attention ended");
  assert.ok(events.includes("settle Run A"));
  assert.ok(!events.includes("stop Run A"), "a finished run is not stopped again");
  assert.equal(await controller.sealedRun(parent, wren), false);
});

test("Done on a stopped run records the user's own completion; Drop stops a working run and settles it", async () => {
  const done = harness();
  const doneId = await done.controller.create(parent, { title: "Match", brief: "Goal", claims });
  await done.controller.start(parent, doneId, { profileId: "opus", brief: "Goal" });
  await done.controller.stopRun(parent, doneId);
  await done.controller.resolve(parent, doneId, "doneByUser");
  assert.equal(done.slices()[0]!.state, "doneByUser");

  const { controller, events, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  await controller.start(parent, sliceId, { profileId: "opus", brief: "Goal" });
  const wait = controller.wait(parent, [sliceId], new AbortController().signal, true);
  await controller.resolve(parent, sliceId, "dropped");
  assert.equal((await wait).slice.state, "dropped");
  assert.equal(slices()[0]!.state, "dropped");
  assert.deepEqual(events.slice(-2), ["stop Run A", "settle Run A"]);
  assert.ok(!events.some(event => event.startsWith("attention")));
  await assert.rejects(controller.resolve(parent, sliceId, "doneByUser"), /already resolved/);
});
