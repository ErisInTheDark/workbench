/* No production exports. Tests protect which instruction selection a message launches with and when it is recorded. */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchInstructionSelection } from "workbench-shared/workbench/provider/provider-input";
import WorkbenchThreadInstructionSelectionController, { type WorkbenchThreadInstructionKind } from "./WorkbenchThreadInstructionSelectionController";

const threadId = WorkbenchThreadIdSchema.parse("thread");

const review = { name: "review", description: "", path: "C:/skills/review/SKILL.md", relativePath: "skills/review/SKILL.md" };

function fixture(kind: WorkbenchThreadInstructionKind, options: { stored?: WorkbenchInstructionSelection; failWrites?: boolean } = {}) {
  const warnings: string[] = [];
  const activations: string[][] = [];
  let stored = options.stored ?? null;
  const setKind = (next: WorkbenchThreadInstructionKind) => { kind = next; };
  const owner = new WorkbenchThreadInstructionSelectionController({
    store: async command => {
      if (command.kind === "record") {
        if (options.failWrites) throw new Error("disk full");
        stored = command.selection;
      }
      return stored;
    },
    readThreadKind: async () => kind,
    readSkills: async () => [review],
    recordSkillActivations: async (_thread, paths) => { activations.push([...paths]); },
    now: () => 1,
    log: entry => { warnings.push(formatProcessLog(entry)); },
  });
  return { owner, warnings, activations, setKind, stored: () => stored };
}

test("input resolves the skills it names, with or without its own selection, and activating them records them", async () => {
  const text = (value: string) => [{ type: "text" as const, text: value, text_elements: [] }];
  const { owner, activations } = fixture("thread", { stored: { workflowIds: ["review"] } });
  assert.deepEqual(await owner.resolve(threadId, undefined, text("answer\n\n/review this")), {
    workflowIds: ["review"], activatedSkillPaths: [review.path],
  });
  assert.deepEqual(await owner.resolve(threadId, { workflowIds: [] }, text("/review")), {
    workflowIds: [], activatedSkillPaths: [review.path],
  });
  assert.deepEqual(await owner.resolve(threadId, undefined), { workflowIds: ["review"] }, "agent messages are not parsed");
  await owner.activateSkills(threadId, []);
  await owner.activateSkills(threadId, [review.path]);
  assert.deepEqual(activations, [[review.path]]);
});

test("a thread with no recorded selection launches with its kind's default workflow", async () => {
  assert.deepEqual(await fixture("thread").owner.resolve(threadId, undefined), { workflowIds: ["default"] });
  assert.deepEqual(await fixture("subagent").owner.resolve(threadId, { activatedSkillPaths: ["skills/a"] }), {
    workflowIds: ["subagent"], activatedSkillPaths: ["skills/a"],
  });
  assert.deepEqual(await fixture("daemon").owner.resolve(threadId, { subagentName: "Marigold" }), {
    subagentName: "Marigold", workflowIds: ["daemon"],
  });
  assert.deepEqual(await fixture("daemon", { stored: { subagentName: "Marigold" } }).owner.readSelection(threadId), {
    subagentName: "Marigold", workflowIds: ["daemon"],
  }, "a recorded selection that never chose workflows still runs its kind's default");
});

test("a promoted subagent's selection resets to its new kind's default, replacing the subagent workflow", async () => {
  const { owner, setKind, stored } = fixture("subagent", { stored: { workflowIds: ["subagent"] } });
  setKind("daemon");
  await owner.resetToKindDefault(threadId);
  assert.deepEqual(stored(), { workflowIds: ["daemon"] });
  setKind("thread");
  await owner.resetToKindDefault(threadId);
  assert.deepEqual(await owner.resolve(threadId, undefined), { workflowIds: ["default"] });
});

test("an explicit empty workflow choice is a selection: it launches as sent and is remembered", async () => {
  const { owner, stored } = fixture("thread", { stored: { workflowIds: ["review"] } });
  assert.deepEqual(await owner.resolve(threadId, { workflowIds: [] }), { workflowIds: [] });
  await owner.record(threadId, { workflowIds: [], activatedSkillPaths: ["skills/a"] });
  assert.deepEqual(stored(), { workflowIds: [] });
  await owner.record(threadId, { activatedSkillPaths: ["skills/b"] });
  assert.deepEqual(stored(), { workflowIds: [] });
});

test("a selection without workflows keeps the recorded workflows, for launching and for later messages", async () => {
  const { owner, stored } = fixture("subagent", { stored: { workflowIds: ["default"], subagentName: "Marigold" } });
  const parentMessage = { subagentName: "Marigold", workbenchOrigin: "https://wb.local" };
  assert.deepEqual(await owner.resolve(threadId, parentMessage), { ...parentMessage, workflowIds: ["default"] });
  await owner.record(threadId, parentMessage);
  assert.deepEqual(stored(), { ...parentMessage, workflowIds: ["default"] });
  assert.deepEqual(await owner.resolve(threadId, undefined), { ...parentMessage, workflowIds: ["default"] });
});

test("a failed record only warns, since its message already landed", async () => {
  const { owner, warnings } = fixture("thread", { failWrites: true });
  await owner.record(threadId, { workflowIds: ["review"] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /disk full/u);
});
