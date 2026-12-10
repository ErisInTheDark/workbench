/* No production exports. Protect that a vis grade finds options and stages nothing distinguishes, and rounds that leave the user's last answer unexamined. */
import assert from "node:assert/strict";
import test from "node:test";
import { visLockId } from "./vis-contract";
import { gradeVisReport, visGradeBaseline, type VisGradeReport } from "./vis-grade";

type Question = VisGradeReport["questions"][number];

function question(id: string, changes: Record<string, string[]>, overrides: Partial<Question> = {}): Question {
  const values = Object.keys(changes);
  const signatures = Object.fromEntries(values.map(value => [value, changes[value]!.length ? `sig-${value}` : "sig-pick"]));
  return { id, kind: "choice", values, picked: values[0]!, read: true, probe: { changes, signatures }, ...overrides };
}

function report(questions: Question[], stages = ["desktop", "phone"]): VisGradeReport {
  return { stages, questions, stable: true };
}

test("an option that changes nothing visible is found, and so is a stage no option changes", () => {
  const findings = gradeVisReport(report([question("lead", { bar: [], tint: [], label: ["desktop"] })]), null);
  assert.deepEqual(findings.invisible, [{ id: "lead", values: ["tint"] }]);
  assert.deepEqual(findings.unchangedStages, ["phone"]);
});

test("options that each change something but look exactly alike are grouped", () => {
  const lead = question("lead", { bar: [], tint: ["desktop"], label: ["desktop"], dot: ["phone"] });
  lead.probe!.signatures = { bar: "a", tint: "b", label: "b", dot: "c" };
  assert.deepEqual(gradeVisReport(report([lead]), null).lookalike, [{ id: "lead", values: ["tint", "label"] }]);
});

test("an unstable page makes no per-option or stage claims", () => {
  const findings = gradeVisReport({ ...report([question("lead", { bar: [], tint: [] })]), stable: false }, null);
  assert.equal(findings.measured, "unstable");
  assert.deepEqual(findings.invisible, []);
  assert.deepEqual(findings.unchangedStages, []);
});

test("a probe that ran out of time skips stage findings it cannot back", () => {
  const findings = gradeVisReport(report([question("lead", { bar: [], tint: ["desktop"] }), question("jump", { a: [], b: [] }, { probe: null })]), null);
  assert.equal(findings.measured, "partial");
  assert.deepEqual(findings.unchangedStages, []);
});

test("choice questions no real component reads are named; previews never are", () => {
  const findings = gradeVisReport(report([
    question("lead", { bar: [], tint: ["desktop"] }, { read: false }),
    question("page", { one: [], two: ["phone"] }, { kind: "previews", read: false }),
  ]), null);
  assert.deepEqual(findings.unread, ["lead"]);
});

test("since the user's answer: unlocked questions left as they were, and a round that only shrank", () => {
  const answered = report([
    question("lead", { bar: [], tint: ["desktop"] }),
    question("jump", { corner: [], above: ["desktop"] }),
    question("pager", { header: [], controls: ["desktop"] }),
    question("dots", { small: [], big: ["phone"] }),
  ]);
  const baseline = visGradeBaseline(answered, { [visLockId("pager")]: "true" });
  const next = report([
    question("lead", { bar: [], tint: ["desktop"] }),
    question("jump", { corner: [], above: ["desktop"] }),
    question("pager", { controls: [] }),
  ]);
  const answer = gradeVisReport(next, baseline).sinceAnswer!;
  assert.deepEqual(answer.untouched, ["lead", "jump"]);
  assert.deepEqual(answer.removed, [{ id: "dots", locked: false }]);
  assert.deepEqual(answer.removedOptions, [{ id: "pager", values: ["header"] }]);
  assert.equal(answer.shrinkOnly, true);
});

test("a round that adds alternatives is not shrink-only and leaves nothing untouched", () => {
  const baseline = visGradeBaseline(report([question("lead", { bar: [], tint: ["desktop"] })]), {});
  const answer = gradeVisReport(report([question("lead", { bar: [], tint: ["desktop"], label: ["phone"] })]), baseline).sinceAnswer!;
  assert.equal(answer.shrinkOnly, false);
  assert.deepEqual(answer.untouched, []);
  assert.deepEqual(answer.addedOptions, [{ id: "lead", values: ["label"] }]);
});
