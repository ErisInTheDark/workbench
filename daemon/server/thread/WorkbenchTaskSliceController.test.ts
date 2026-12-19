/* No production exports. Tests protect where a task slice's claims live, what resolves it, and when its waiting agent needs attention. */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ProjectIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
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
        events.push(`create ${name}`);
        return threadId;
      },
      unsettledNames: async () => new Set([...children.values()].map(name => name.toLocaleLowerCase())),
      name: async (_parent, _project, threadId) => children.get(threadId) ?? null,
      transferClaims: async ({ childName, paths }) => { events.push(`transfer ${childName} ${paths.join(",")}`); },
      adoptClaims: async ({ childName, paths }) => { events.push(`adopt ${childName} ${paths.join(",")}`); },
      lock: async (_project, threadId, locked) => { events.push(`${locked ? "lock" : "unlock"} ${children.get(threadId)}`); },
      stop: async threadId => { events.push(`stop ${children.get(threadId)}`); },
    },
    activeTurn: async () => turn,
    reportWait: async (_project, _thread, sliceId, turnId) => { events.push(turnId ? `attention ${sliceId === slices[0]?.id}` : "attention ended"); },
    now: () => 1,
  });
  return { controller, events, slices: () => slices };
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

test("run names stay letters-only after the preferred names are taken", async () => {
  const { controller, events } = harness();
  for (let index = 0; index < 11; index++) {
    const sliceId = await controller.create(parent, { title: `Slice ${index}`, brief: "Goal", claims: [] });
    await controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" });
  }
  const names = events.filter(event => event.startsWith("create ")).map(event => event.slice("create ".length));
  assert.equal(names.length, 11);
  for (const name of names) assert.match(name, /^\p{L}+$/u);
});

test("claims move to a run before it locks, come back when the user stops it, and a replacement gets them again", async () => {
  const { controller, events, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  await controller.start(parent, sliceId, { profileId: "opus", brief: "Goal" });
  await assert.rejects(controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" }), /Stop the subagent running this slice/);
  await controller.stopRun(parent, sliceId);
  assert.equal(slices()[0]!.runThreadId, null);
  assert.equal(slices()[0]!.state, "pending");
  await controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" });
  assert.deepEqual(events, [
    "create Wren", "transfer Wren src/parser.ts,src/transforms.ts", "lock Wren",
    "unlock Wren", "stop Wren", "adopt Wren src/parser.ts,src/transforms.ts",
    "create Moss", "transfer Moss src/parser.ts,src/transforms.ts", "lock Moss",
  ]);
});

test("only a completing run, Done or Drop resolves a waited slice; a run the user stopped leaves the agent waiting", async () => {
  const { controller, events, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  await controller.start(parent, sliceId, { profileId: "opus", brief: "Goal" });
  let settled = false;
  const wait = controller.wait(parent, [sliceId], new AbortController().signal, false).then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(events.includes("attention true"));
  await controller.observeRun(parent, WorkbenchThreadIdSchema.parse("run-1"), "stopped");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(slices()[0]!.runThreadId, null);
  await controller.start(parent, sliceId, { profileId: "gpt", brief: "Goal" });
  await controller.observeRun(parent, WorkbenchThreadIdSchema.parse("run-2"), "completed");
  const result = await wait;
  assert.equal(result.slice.state, "completed");
  assert.equal(result.runName, "Moss");
  assert.equal(events.at(-1), "attention ended");
  assert.ok(events.includes("adopt Moss src/parser.ts,src/transforms.ts"));
  assert.deepEqual(await controller.heldPaths(parent, [path.resolve(cwd, "src/parser.ts")]), []);
});

test("Drop stops a working run and returns its claims; waiting beside children never needs attention", async () => {
  const { controller, events, slices } = harness();
  const sliceId = await controller.create(parent, { title: "Match", brief: "Goal", claims });
  await controller.start(parent, sliceId, { profileId: "opus", brief: "Goal" });
  const wait = controller.wait(parent, [sliceId], new AbortController().signal, true);
  await controller.resolve(parent, sliceId, "dropped");
  assert.equal((await wait).slice.state, "dropped");
  assert.equal(slices()[0]!.state, "dropped");
  assert.ok(events.includes("stop Wren"));
  assert.ok(!events.some(event => event.startsWith("attention")));
  await assert.rejects(controller.resolve(parent, sliceId, "doneByUser"), /already resolved/);
});
