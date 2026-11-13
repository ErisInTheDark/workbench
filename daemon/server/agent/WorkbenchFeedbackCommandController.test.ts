/* No production exports. Tests protect which project a feedback submission is recorded against, and how marking reports answers. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchFeedbackRecord } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchFeedbackCommandController from "./WorkbenchFeedbackCommandController";

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("feedback-command-");
  context.after(() => temporary.dispose());
  const app = path.join(temporary.path, "app");
  const library = path.join(temporary.path, "library");
  await fs.mkdir(path.join(library, "src"), { recursive: true });
  await fs.mkdir(app);
  await fs.writeFile(path.join(library, "src", "index.ts"), "");
  const recorded: WorkbenchFeedbackRecord[] = [];
  const resolved: string[] = [];
  const controller = new WorkbenchFeedbackCommandController({
    resolveCaller: async () => ({
      harness: "claude", model: null, projectId: testProjectIds.project, reasoningEffort: null, threadId: WorkbenchThreadIdSchema.parse("thread"),
    }),
    resolveProjectId: async (cwd) => {
      resolved.push(cwd);
      if (!cwd.startsWith(library)) throw new Error("Feedback path cwd must be inside a discovered Workbench project.");
      return testProjectIds.other;
    },
    projectName: () => null,
    record: async (entry) => recorded.push(entry),
    read: async () => ({ page: 1, pages: 1, rows: [] }),
    setState: async (ids, state) => {
      marked.push({ ids: [...ids], state });
      return ids.filter(id => id < 100).length;
    },
  });
  const marked: Array<{ ids: number[]; state: string }> = [];
  const submit = (input: object) => controller.submit({
    category: "bug", channel: "project", cwd: app, report: "broken", threadId: "thread", title: "Broken", ...input,
  }, new AbortController().signal);
  const mark = (input: object) => controller.mark({ cwd: app, ...input }, new AbortController().signal);
  return { library, mark, marked, recorded, resolved, submit };
}

test("marking settles each named report once and says how many did not change", async (context) => {
  const { mark, marked } = await fixture(context);
  const response = await mark({ as: "archived", ids: [7, 7, 404] });
  assert.equal(response.status, 200);
  assert.deepEqual(marked, [{ ids: [7, 404], state: "archived" }]);
  assert.match(await response.text(), /1 of 2[^]*1 already archived or not on this machine/u);
  assert.equal((await mark({ as: "deleted", ids: [7] })).status, 400, "deletion is not a feedback state");
});

test("project feedback defaults to the caller's project", async (context) => {
  const { recorded, submit } = await fixture(context);
  assert.equal((await submit({})).status, 200);
  assert.equal(recorded[0]?.projectId, testProjectIds.project);
});

test("a path relative to the caller's cwd, or a file in it, records against the project owning that path", async (context) => {
  const { library, recorded, resolved, submit } = await fixture(context);
  assert.equal((await submit({ path: "../library" })).status, 200);
  assert.equal((await submit({ path: "../library/src/index.ts" })).status, 200);
  assert.deepEqual(recorded.map(({ projectId }) => projectId), [testProjectIds.other, testProjectIds.other]);
  assert.deepEqual(resolved, [library, path.join(library, "src")]);
});

test("unusable paths answer the agent and record nothing", async (context) => {
  const { recorded, submit } = await fixture(context);
  assert.equal((await submit({ channel: "wb", path: "../library" })).status, 400);
  assert.equal((await submit({ path: "../missing" })).status, 400);
  await assert.rejects(submit({ path: "." }), /discovered Workbench project/u);
  assert.equal(recorded.length, 0);
});
