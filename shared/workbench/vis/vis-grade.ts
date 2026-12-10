/*
 * Exports:
 * - VisGradeReportSchema/VisGradeReport: what a kit page measured about itself for an agent's check: its stages, and per
 *   question which stages each probed value visibly changes.
 * - VisGradeBaseline/visGradeBaseline: the questions and locks the user last answered on, kept from a report at `wb vis read`.
 * - VisGradeFindings/gradeVisReport: what a report says about the round: options and stages nothing distinguishes, questions
 *   no real component reads, and what changed since the user's last answer.
 * - formatVisGrade: the grade notes a screenshot ends with.
 */
import { z } from "workbench-shared/schema";
import { visLockId, type VisControls } from "./vis-contract";

const name = z.string().min(1).max(500);

const VisGradeProbeSchema = z.object({
  /** Per probed value, the stages whose visible content differs from the current pick's. */
  changes: z.record(z.string(), z.array(name).max(200)),
  /** Per probed value, a digest of every stage's visible content, so values that look alike can be found. */
  signatures: z.record(z.string(), z.string().max(100)),
});

const VisGradeQuestionSchema = z.object({
  id: name,
  /** `choice` is a Question with options, `previews` an Options set, `range` a slider probed at both ends. */
  kind: z.enum(["choice", "previews", "range"]),
  values: z.array(z.string().max(500)).max(200),
  picked: z.string().max(500),
  /** Whether a real component reads the id through `useVisVariant` or `useVisValue`. */
  read: z.boolean(),
  /** Null when the probe ran out of time before reaching this question. */
  probe: VisGradeProbeSchema.nullable(),
});

export const VisGradeReportSchema = z.object({
  /** Story stages and Options previews, in page order. */
  stages: z.array(name).max(200),
  questions: z.array(VisGradeQuestionSchema).max(200),
  /** False when the page looked different before and after probing, so its option effects are not trustworthy. */
  stable: z.boolean(),
});
export type VisGradeReport = z.infer<typeof VisGradeReportSchema>;

export interface VisGradeBaseline {
  questions: { id: string; values: readonly string[]; locked: boolean }[];
}

export function visGradeBaseline(report: VisGradeReport, controls: VisControls): VisGradeBaseline {
  return { questions: report.questions.map(({ id, values }) => ({ id, values, locked: controls[visLockId(id)] === "true" })) };
}

export interface VisGradeFindings {
  counts: { stages: number; questions: number; options: number };
  /** `unstable`: nothing per option is reported; `partial`: the probe ran out of time, so stage findings are skipped. */
  measured: "full" | "partial" | "unstable";
  /** Values other than the pick that change nothing visible in any stage. */
  invisible: { id: string; values: string[] }[];
  /** Groups of values that change something yet look exactly alike. */
  lookalike: { id: string; values: string[] }[];
  /** Choice and range questions no real component reads. */
  unread: string[];
  /** Stages no probed value of any question changes. */
  unchangedStages: string[];
  /** Choice and previews questions offering two options or fewer. */
  narrow: string[];
  sinceAnswer: null | {
    removed: { id: string; locked: boolean }[];
    added: string[];
    removedOptions: { id: string; values: string[] }[];
    addedOptions: { id: string; values: string[] }[];
    /** Unlocked questions still offering exactly what the user answered on. */
    untouched: string[];
    shrinkOnly: boolean;
  };
}

function lookalikes(values: readonly string[], signatures: Record<string, string>) {
  const groups = new Map<string, string[]>();
  for (const value of values) {
    const signature = signatures[value];
    if (signature === undefined) continue;
    groups.set(signature, [...groups.get(signature) ?? [], value]);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

function since(report: VisGradeReport, baseline: VisGradeBaseline): NonNullable<VisGradeFindings["sinceAnswer"]> {
  const current = new Map(report.questions.map(question => [question.id, question]));
  const before = new Map(baseline.questions.map(question => [question.id, question]));
  const removed = baseline.questions.filter(({ id }) => !current.has(id)).map(({ id, locked }) => ({ id, locked }));
  const added = report.questions.filter(({ id }) => !before.has(id)).map(({ id }) => id);
  const removedOptions: { id: string; values: string[] }[] = [];
  const addedOptions: { id: string; values: string[] }[] = [];
  const untouched: string[] = [];
  for (const question of report.questions) {
    const old = before.get(question.id);
    if (!old || question.kind === "range") continue;
    const gone = old.values.filter(value => !question.values.includes(value));
    const fresh = question.values.filter(value => !old.values.includes(value));
    if (gone.length) removedOptions.push({ id: question.id, values: gone });
    if (fresh.length) addedOptions.push({ id: question.id, values: fresh });
    if (!gone.length && !fresh.length && !old.locked) untouched.push(question.id);
  }
  const shrank = removed.length > 0 || removedOptions.length > 0;
  return { removed, added, removedOptions, addedOptions, untouched, shrinkOnly: shrank && !added.length && !addedOptions.length };
}

export function gradeVisReport(report: VisGradeReport, baseline: VisGradeBaseline | null): VisGradeFindings {
  const choices = report.questions.filter(question => question.kind !== "range");
  const probed = report.questions.filter(question => question.probe);
  const complete = probed.length === report.questions.length;
  const findings: VisGradeFindings = {
    counts: {
      stages: report.stages.length,
      questions: report.questions.length,
      options: choices.reduce((total, question) => total + question.values.length, 0),
    },
    measured: !report.stable ? "unstable" : complete ? "full" : "partial",
    invisible: [],
    lookalike: [],
    unread: report.questions.filter(question => question.kind !== "previews" && !question.read).map(({ id }) => id),
    unchangedStages: [],
    narrow: choices.filter(question => question.values.length <= 2).map(({ id }) => id),
    sinceAnswer: baseline ? since(report, baseline) : null,
  };
  if (!report.stable) return findings;
  const changed = new Set<string>();
  for (const { id, values, picked, probe } of probed) {
    if (!probe) continue;
    const others = values.filter(value => value !== picked);
    const invisible = others.filter(value => !probe.changes[value]?.length);
    if (invisible.length) findings.invisible.push({ id, values: invisible });
    const visible = others.filter(value => !invisible.includes(value));
    for (const group of lookalikes(visible, probe.signatures)) findings.lookalike.push({ id, values: group });
    for (const value of visible) for (const stage of probe.changes[value] ?? []) changed.add(stage);
  }
  // A stage the pick itself shapes still counts as changed by that question: some other value redraws it.
  if (complete) findings.unchangedStages = report.stages.filter(stage => !changed.has(stage));
  return findings;
}

function quoted(values: readonly string[]) {
  return values.map(value => JSON.stringify(value)).join(", ");
}

/** The notes a screenshot ends with; `report` is null when the page sent none. */
export function formatVisGrade(report: VisGradeReport | null, baseline: VisGradeBaseline | null) {
  if (!report) return "Grade: the page reported no kit inventory (not built with the vis kit, or it timed out), so nothing was measured.\n";
  const findings = gradeVisReport(report, baseline);
  const { counts } = findings;
  const lines = [`- ${counts.stages} stages, ${counts.questions} questions, ${counts.options} options.`];
  if (findings.measured === "unstable") lines.push("- The page looked different before and after probing (an animation or timer), so option effects were not measured.");
  if (findings.measured === "partial") lines.push("- The probe ran out of time; unprobed questions and stage findings are missing.");
  for (const { id, values } of findings.invisible) lines.push(`- ${JSON.stringify(id)} ${quoted(values)}: changes nothing visible in any stage, with the other questions at their current picks.`);
  for (const { id, values } of findings.lookalike) lines.push(`- ${JSON.stringify(id)} ${quoted(values)}: look exactly alike in every stage.`);
  for (const stage of findings.unchangedStages) lines.push(`- Stage ${JSON.stringify(stage)}: no option changes it; cut it or give it a question.`);
  if (findings.unread.length) lines.push(`- No real component reads ${quoted(findings.unread)} (useVisVariant/useVisValue); if the vis file draws these options, move them into their owner.`);
  if (findings.narrow.length) lines.push(`- ${findings.narrow.length} of ${counts.questions} questions offer two options or fewer: ${quoted(findings.narrow)}.`);
  const answer = findings.sinceAnswer;
  if (answer) {
    const changes = [
      ...answer.removed.map(({ id, locked }) => `removed ${JSON.stringify(id)}${locked ? " (locked)" : " (UNLOCKED)"}`),
      ...answer.added.map(id => `added ${JSON.stringify(id)}`),
      ...answer.removedOptions.map(({ id, values }) => `${JSON.stringify(id)} lost ${quoted(values)}`),
      ...answer.addedOptions.map(({ id, values }) => `${JSON.stringify(id)} gained ${quoted(values)}`),
    ];
    lines.push(`- Since the user's last answer: ${changes.length ? changes.join("; ") : "no questions or options changed"}.`);
    if (answer.shrinkOnly) lines.push("- This round only removed things since that answer.");
    if (answer.untouched.length) lines.push(`- Unlocked questions offering exactly what the user answered on: ${quoted(answer.untouched)}. Their notes may apply to these too; give each another look.`);
  }
  lines.push("Consider: is each option a design the user would want to choose, in the project's visual language, with reused UI keeping the meaning it has where it lives?");
  return `Grade (measured in the page; visibility only):\n${lines.join("\n")}\n`;
}
