/*
 * Exports:
 * - default WorkbenchFontSetting: the font row: the theme's own font or one font over every theme, each choice named in
 *   the font it picks.
 */
"use client";

import type { WorkbenchFont } from "workbench-shared/workbench/settings/workbench-setting-definitions";
import OptionCards from "../ui/OptionCards";
import { WORKBENCH_SETTING_DEFINITIONS } from "../../workbench/state/workbench-settings";
import { useSettings } from "./use-settings";

const definition = WORKBENCH_SETTING_DEFINITIONS.font;

export default function WorkbenchFontSetting({ onError }: { onError: (message: string) => void }) {
  const settings = useSettings(null);
  const theme = settings.get("theme");
  return <section className="space-y-3 py-3">
    <h3 className="m-0 text-sm font-semibold text-text">{definition.label}</h3>
    <OptionCards<WorkbenchFont>
      ariaLabel={definition.label}
      columns={definition.columns ?? "one"}
      mode="radio"
      value={settings.get("font")}
      onChange={font => { void settings.set("font", font).catch((error: Error) => onError(error.message)); }}
      options={(definition.options ?? []).map(option => ({
        description: "",
        value: option.value,
        // Inheriting names itself in the current theme's own font.
        label: option.value === "theme"
          ? <span data-workbench-theme-preview={theme} className="font-sans">{option.label}</span>
          : <span data-workbench-font={option.value} className="font-sans">{option.label}</span>,
      }))}
    />
  </section>;
}
