/*
 * Exports:
 * - default WorkbenchDiffControls: a diff view's wrap and whitespace toggles and layout radio row, editing the one diff
 *   preference every diff in the browser tab shares.
 */
"use client";

import useDiffPreference from "../../../workbench/git/diff-preference";
import RadioRow from "../../ui/RadioRow";
import Toggle from "../../ui/Toggle";
import { PilcrowIcon, WrapTextIcon } from "../workbench-icons";

export default function WorkbenchDiffControls({ markdown = false }: {
  /** The file is markdown, so its diff can also show rendered. */
  markdown?: boolean;
}) {
  const [preference, setPreference] = useDiffPreference();
  const layout = !markdown && preference.layout === "markdown" ? "unified" : preference.layout;
  return <>
    <Toggle.Group label="Diff options">
      <Toggle icon={WrapTextIcon} label="Wrap" pressed={preference.wrap} onChange={wrap => setPreference({ wrap })}
        tooltip={preference.wrap ? "Long lines wrap" : "Long lines scroll"} />
      <Toggle icon={PilcrowIcon} label="Whitespace" pressed={preference.whitespace} onChange={whitespace => setPreference({ whitespace })}
        tooltip={preference.whitespace ? "Whitespace changes shown" : "Whitespace changes hidden"} />
    </Toggle.Group>
    <RadioRow ariaLabel="Diff layout" value={layout} onChange={value => setPreference({ layout: value })} options={[
      { value: "unified", label: "Unified", icon: null },
      { value: "split", label: "Split", icon: null },
      ...markdown ? [{ value: "markdown" as const, label: "Rendered", icon: null }] : [],
    ]} />
  </>;
}
