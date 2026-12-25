/*
 * Exports:
 * - default WorkbenchConfirmHoldSetting: the confirm buttons row picking how hold-to-confirm controls confirm, its
 *   modifier choice wearing the same diamond those controls show, beside a standard and a danger button to try it on.
 */
"use client";

import type { WorkbenchConfirmHoldMode } from "workbench-shared/workbench/settings/workbench-setting-definitions";

import { HOLD_CONFIRM_MS, holdConfirmModifierLabel } from "../ui/hold-confirm-mode";
import HoldConfirmModifierMarker from "../ui/HoldConfirmModifierMarker";
import PrimaryButton from "../ui/PrimaryButton";
import RadioRow from "../ui/RadioRow";
import { WORKBENCH_SETTING_DEFINITIONS } from "../../workbench/state/workbench-settings";
import { useSettings } from "./use-settings";

const definition = WORKBENCH_SETTING_DEFINITIONS.confirmHolds;

const confirmed = () => {};

export default function WorkbenchConfirmHoldSetting({ onError }: { onError: (message: string) => void }) {
  const settings = useSettings(null);
  const key = holdConfirmModifierLabel();
  return <section className="flex min-w-0 flex-col items-start gap-2 py-3">
    <h3 className="m-0 text-sm font-semibold text-text">{definition.label}</h3>
    <div className="flex flex-wrap items-center gap-2">
      <RadioRow<WorkbenchConfirmHoldMode>
        ariaLabel={definition.label}
        size="comfortable"
        value={settings.get("confirmHolds")}
        onChange={mode => { void settings.set("confirmHolds", mode).catch((error: Error) => onError(error.message)); }}
        options={(definition.options ?? []).map(option => option.value === "modifier" ? {
          value: option.value, label: `Hold ${key}`,
          icon: <HoldConfirmModifierMarker backed={false} nudges={0} className="mr-1.5" />,
        } : { value: option.value, label: option.label })}
      />
      <PrimaryButton shape="compact" holdToConfirmMs={HOLD_CONFIRM_MS.standard} onClick={confirmed}>Test confirmation</PrimaryButton>
      <PrimaryButton shape="compact" tone="danger" holdToConfirmMs={HOLD_CONFIRM_MS.danger} onClick={confirmed}>Test dangerous</PrimaryButton>
    </div>
  </section>;
}
