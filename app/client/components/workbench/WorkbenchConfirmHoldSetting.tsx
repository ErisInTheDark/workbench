/*
 * Exports:
 * - default WorkbenchConfirmHoldSetting: the confirm buttons row picking how hold-to-confirm controls confirm, its
 *   modifier choice wearing the same diamond those controls show.
 */
"use client";

import type { WorkbenchConfirmHoldMode } from "workbench-shared/workbench/settings/workbench-setting-definitions";

import { holdConfirmModifierLabel } from "../ui/hold-confirm-mode";
import HoldConfirmModifierMarker from "../ui/HoldConfirmModifierMarker";
import RadioRow from "../ui/RadioRow";
import { WORKBENCH_SETTING_DEFINITIONS } from "../../workbench/state/workbench-settings";
import { useSettings } from "./use-settings";

const definition = WORKBENCH_SETTING_DEFINITIONS.confirmHolds;

export default function WorkbenchConfirmHoldSetting({ onError }: { onError: (message: string) => void }) {
  const settings = useSettings(null);
  const value = settings.get("confirmHolds");
  const unavailable = settings.unavailable("confirmHolds");
  const key = holdConfirmModifierLabel();
  return <section className="flex min-w-0 flex-col items-start gap-2 py-3">
    <div>
      <h3 className="m-0 text-sm font-semibold text-text">{definition.label}</h3>
      <p className="m-0 mt-1 text-detail text-fg/muted">{definition.description}</p>
    </div>
    <RadioRow<WorkbenchConfirmHoldMode>
      ariaLabel={definition.label}
      disabled={unavailable}
      size="comfortable"
      value={value}
      onChange={mode => { void settings.set("confirmHolds", mode).catch((error: Error) => onError(error.message)); }}
      options={(definition.options ?? []).map(option => option.value === "modifier" ? {
        value: option.value, label: `Hold ${key}`, tooltip: option.description,
        icon: <HoldConfirmModifierMarker backed={false} nudges={0} className="mr-1.5" />,
      } : { value: option.value, label: option.label, tooltip: option.description })}
    />
    {unavailable ? <p className="m-0 w-full text-xs text-fg/muted">Available after the app database is reloaded.</p> : null}
  </section>;
}
