/*
 * No production exports. Tests protect what a steps update reports (starting a step is never news) and how each step's
 * link to its last change moves: only on a reported change, and dropped steps lose theirs.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { advanceAgentSteps, reportAgentStepChanges, type AgentStep } from "./agent-steps";

const step = (title: string, status: AgentStep["status"]): AgentStep => ({ title, status });

test("a first update always reports, and an update that only starts a step does not", () => {
  assert.equal(reportAgentStepChanges(undefined, [step("a", "pending")]).any, true);
  const started = reportAgentStepChanges([step("a", "pending")], [step("a", "inProgress")]);
  assert.deepEqual({ any: started.any, moved: started.moved }, { any: false, moved: [] });
  const finished = reportAgentStepChanges([step("a", "inProgress"), step("b", "pending")], [step("a", "completed"), step("b", "inProgress")]);
  assert.deepEqual(finished.moved.map(moved => moved.title), ["a"]);
});

test("links move only to updates that report a step's change, and dropped steps lose theirs", () => {
  const first = advanceAgentSteps(null, [step("a", "pending"), step("b", "pending")], "u1");
  assert.equal(first.arguments.previous, undefined);
  assert.deepEqual(first.arguments.changedAt, { a: "u1", b: "u1" });

  const started = advanceAgentSteps(first.state, [step("a", "inProgress"), step("b", "pending")], "u2");
  assert.deepEqual(started.arguments.changedAt, { a: "u1", b: "u1" }, "starting a step leaves its link");
  assert.deepEqual(started.arguments.previous, first.state.steps);

  const revised = advanceAgentSteps(started.state, [step("a", "completed"), step("c", "pending")], "u3");
  assert.deepEqual(revised.arguments.changedAt, { a: "u3", c: "u3" });
  assert.deepEqual(revised.arguments.previous, started.state.steps);
});
