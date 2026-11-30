/*
 * Exports:
 * - default ReloadImpactChips: tiny glyph chips for what a reload or update does that needs a warning: a red restart glyph
 *   per restarted process and a grey database glyph when a store migrates.
 */
"use client";

import StateTooltip from "../../ui/StateTooltip";
import { tooltip } from "../../ui/tooltip-attributes";
import { DatabaseArrowUpIcon, ResetIcon } from "../workbench-icons";
import type { ReloadImpact } from "./reload-device";

const MIGRATES_TOOLTIP = <StateTooltip states={[{
  icon: <DatabaseArrowUpIcon className="text-fg/muted" size={14} />, label: "Migrates a database",
}]} />;

export default function ReloadImpactChips({ impact, named = true }: {
  impact: ReloadImpact;
  /** Tree nodes name their scope already, so their restart glyph stands alone. */
  named?: boolean;
}) {
  if (!impact.restarts.length && !impact.migrates) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.7rem] font-semibold leading-none">
      {(named ? impact.restarts : impact.restarts.slice(0, 1)).map(name => (
        <span className="inline-flex items-center gap-0.5 text-danger" key={name}
          {...tooltip(<StateTooltip states={[{
            icon: <ResetIcon className="text-danger" size={14} />,
            label: named ? `Restarts ${name}` : "Restarts its process",
          }]} />, { placement: "right" })}>
          <ResetIcon size={12} />{named ? name : null}
        </span>
      ))}
      {impact.migrates ? (
        <span className="inline-flex items-center text-fg/muted" {...tooltip(MIGRATES_TOOLTIP, { placement: "right" })}>
          <DatabaseArrowUpIcon size={12} />
        </span>
      ) : null}
    </span>
  );
}
