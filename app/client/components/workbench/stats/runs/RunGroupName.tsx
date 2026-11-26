/*
 * Exports:
 * - default RunGroupName: a model in its hue, with a drag menu choosing whose figures show: all of its runs, or one effort's.
 *   A model with a single effort names it without a choice.
 */
import type { StatsRunModel } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import PressDragMenu from "../../../ui/PressDragMenu";
import { tooltip } from "../../../ui/tooltip-attributes";
import { statsModelName, statsModelSource } from "../stats-formatters";
import { statsModelHueStyle } from "../usage/stats-model-colours";

const ALL = "average";
const PILL = "shrink-0 rounded-full bg-fg/7 px-1.5 py-px text-[0.68rem] font-medium text-fg/muted";

export default function RunGroupName({ effort, hue, model, onEffort }: {
  /** Null shows all of the model's runs. */
  effort: string | null;
  hue: number | undefined;
  model: StatsRunModel;
  onEffort: (effort: string | null) => void;
}) {
  const name = statsModelName(model.model);
  const runs = (count: number) => <span className="pl-4 tabular-nums text-fg/muted">{count} {count === 1 ? "run" : "runs"}</span>;
  return (
    <span className="flex min-w-0 items-center gap-2 text-[0.8rem]" {...tooltip(`${model.model ?? "Unknown model"} · ${statsModelSource(model.provider, model.model)}`)}>
      <span
        aria-hidden="true"
        className={`size-2 shrink-0 rounded-full [--hue-chroma:55%] ${hue === undefined ? "bg-fg/40" : "bg-hue-[var(--model-hue)]"}`}
        style={statsModelHueStyle(hue)}
      />
      <span className="min-w-0 truncate font-medium text-text">{name}</span>
      {model.efforts.length === 1 ? (
        <span className={PILL} {...tooltip("Reasoning effort")}>{model.efforts[0]!.effort}</span>
      ) : model.efforts.length ? (
        <PressDragMenu
          align="start"
          heading="Reasoning effort"
          items={[
            { id: ALL, checked: effort === null, content: <span className="flex w-full justify-between">average{runs(model.all.runs)}</span> },
            ...model.efforts.map((entry) => ({
              id: entry.effort,
              checked: entry.effort === effort,
              content: <span className="flex w-full justify-between">{entry.effort}{runs(entry.runs)}</span>,
            })),
          ]}
          label={`Reasoning effort shown for ${name}: ${effort ?? ALL}`}
          onSelect={(id) => onEffort(model.efforts.some((entry) => entry.effort === id) ? id : null)}
          triggerAppearance="plain"
          triggerClassName={`${PILL} hover:bg-fg/12 hover:text-text`}
        >
          {effort ?? ALL}
        </PressDragMenu>
      ) : null}
    </span>
  );
}
