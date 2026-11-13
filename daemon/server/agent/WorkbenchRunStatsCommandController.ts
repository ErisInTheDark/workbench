/*
 * Exports:
 * - default WorkbenchRunStatsCommandController: validate project scope and render the finished-run comparison agents read through `wb stats runs`.
 */
import { formatDuration } from "workbench-shared/workbench/format-duration";
import type { WorkbenchStatsReadRequest, WorkbenchStatsSectionData } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { StatsRunFigures } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import { WorkbenchRunStatsExecutionRequestSchema } from "../lib/workbench/commands/stats-command-definitions";

function money(value: number | undefined) {
  return value === undefined ? "unpriced" : `$${value < 1 ? value.toFixed(3) : value.toFixed(2)}`;
}

function row(figures: StatsRunFigures, name: string) {
  const phases = figures.phases
    .map((phase) => `${phase.mode} ${Math.round(figures.workMs.median ? phase.workMs / figures.workMs.median * 100 : 0)}%`).join(", ");
  return [
    String(figures.runs).padStart(5), formatDuration(figures.workMs.median).padStart(6),
    `(${formatDuration(figures.workMs.low)}-${formatDuration(figures.workMs.high)})`.padEnd(16),
    money(figures.costUsd?.median).padStart(8), figures.steers.toFixed(1).padStart(6),
    ` ${name} · ${phases}`,
  ].join(" ");
}

export default class WorkbenchRunStatsCommandController {
  constructor(private readonly options: {
    resolveProject(cwd: string): Promise<{ id: string; name: string }>;
    read(request: Omit<WorkbenchStatsReadRequest, "section">): Promise<WorkbenchStatsSectionData<"runs">>;
  }) {}

  async execute(input: object, signal: AbortSignal) {
    const parsed = WorkbenchRunStatsExecutionRequestSchema.safeParse(input);
    if (!parsed.success) return new Response("Invalid run statistics arguments.\n", { status: 400 });
    signal.throwIfAborted();
    const { allProjects, range } = parsed.data;
    const project = allProjects ? null : await this.options.resolveProject(parsed.data.cwd);
    signal.throwIfAborted();
    const { runs: { models } } = await this.options.read({ projectIds: project ? [project.id] : null, range });
    signal.throwIfAborted();

    const total = models.reduce((sum, model) => sum + model.all.runs, 0);
    const lines = [
      `${range} · ${project ? project.name : "all projects"} · ${total.toLocaleString("en-US")} finished runs (workflow loops through Inspect, Brief, Implement and Review; a thread runs once per loop; subagents included)`,
      "Medians per model over all its runs, then per effort, weighted toward runs that proposed more files. Work excludes waits; cost is plan-scaled on subscription harnesses.",
      "",
      " Runs  Work  (range)          Cost  Steers  Model / effort · phases",
    ];
    for (const model of models) {
      lines.push(row(model.all, `${model.provider} ${model.model ?? "unrecorded model"}`));
      for (const effort of model.efforts) lines.push(row(effort, `  ${effort.effort}`));
    }
    if (!models.length) lines.push("No full workflow loop finished in this period.");
    return new Response(`${lines.join("\n")}\n`);
  }
}
