/*
 * Exports:
 * - default WorkbenchDisplayMenu: every editor's one Display menu. Its button reads "Display" with the file's added and
 *   removed line counts since sealed, repeated beside the menu's Diff label; the menu holds the editor's own choices around the shared ones: the diff against
 *   sealed with its Unified or Split layout (the one diff preference every diff shares; just on or off where each pane
 *   lays the diff out itself), and wrap and whitespace for editors of plain text. Choices with nothing to act on leave the menu.
 */
"use client";

import useDiffPreference from "../../../workbench/git/diff-preference";
import Toggle, { TOGGLE_WORD_CLASS } from "../../ui/Toggle";
import type { WorkbenchContextMenuControl, WorkbenchContextMenuDefinition, WorkbenchContextMenuItem } from "../WorkbenchContextMenuContext";
import WorkbenchMenuButton from "../WorkbenchMenuButton";
import { ChevronDownIcon, EyeOffIcon, FileTextIcon, GitCompareIcon, PilcrowIcon, SquareAxisVerticalIcon, SquareTextIcon, WrapTextIcon } from "../workbench-icons";

export interface WorkbenchDisplayChanges {
  shown: boolean;
  onShow: (shown: boolean) => void;
  added: number;
  removed: number;
}

function LineCounts({ added, className = "ml-1", removed }: { added: number; className?: string; removed: number }) {
  if (!added && !removed) return null;
  return <span aria-hidden="true" className={`${className} inline-flex gap-1 font-mono text-[0.7rem] font-medium tabular-nums`}>
    {added ? <span className="text-success">+{added}</span> : null}
    {removed ? <span className="text-danger">-{removed}</span> : null}
  </span>;
}

export default function WorkbenchDisplayMenu({
  accent = false, asToggle = false, changes, disabled = false, id, layouts = true, lead = [], pressed = false, rendered = false, rest = [], show = [], text = false, word = "Display",
}: {
  /** The button reads in the accent colour, as markdown's does while suggesting. */
  accent?: boolean;
  /** When the menu would hold only the diff's on and off, draw the button as that toggle instead. */
  asToggle?: boolean;
  /** Changes since sealed; null while the file has none; `"view"` for a diff view, which is always its diff. */
  changes: WorkbenchDisplayChanges | "view" | null;
  /** A diff view of markdown, which can also show rendered. */
  rendered?: boolean;
  disabled?: boolean;
  id: string;
  /** The diff's Unified or Split layout is chosen here; false where each pane chooses how it shows the diff. */
  layouts?: boolean;
  /** The editor's own groups before the shared ones, such as markdown's editing mode. */
  lead?: readonly WorkbenchContextMenuItem[];
  /** Whether any of the editor's own choices differ from their defaults, so the button reads on. */
  pressed?: boolean;
  /** The editor's own groups after the shared ones. */
  rest?: readonly WorkbenchContextMenuItem[];
  /** The editor's own things to show, in a Show group after the diff. */
  show?: readonly WorkbenchContextMenuControl[];
  /** The editor edits plain text, so wrap and whitespace apply. */
  text?: boolean;
  word?: string;
}) {
  const [preference, setPreference] = useDiffPreference();
  const layout = !rendered && preference.layout === "markdown" ? "unified" : preference.layout;
  const toggle = changes && changes !== "view" ? changes : null;
  const diffShown = changes === "view" || Boolean(toggle?.shown);
  const pick = (next: "unified" | "split" | "markdown") => () => { setPreference({ layout: next }); toggle?.onShow(true); };
  // The diff and its layout are one choice: off, or shown one way.
  // An editor of several panes lays the diff out in each pane, so its menu only turns it on.
  const shownControls: WorkbenchContextMenuControl[] = layouts ? [
    { id: "unified", icon: <SquareTextIcon size={16} />, label: "Unified", checked: diffShown && layout === "unified", onSelect: pick("unified") },
    { id: "split", icon: <SquareAxisVerticalIcon size={16} />, label: "Split", checked: diffShown && layout === "split", onSelect: pick("split") },
    ...rendered ? [{ id: "rendered", icon: <FileTextIcon size={16} />, label: "Rendered", checked: layout === "markdown", onSelect: pick("markdown") }] : [],
  ] : toggle ? [{ id: "on", icon: <GitCompareIcon size={16} />, label: "On", checked: toggle.shown, onSelect: () => toggle.onShow(true) }] : [];
  const diffControls: WorkbenchContextMenuControl[] = [
    ...toggle ? [{ id: "off", icon: <EyeOffIcon size={16} />, label: "Off", checked: !toggle.shown, onSelect: () => toggle.onShow(false) }] : [],
    ...shownControls,
  ];
  const menu: WorkbenchContextMenuDefinition = {
    id,
    label: "Display",
    items: [
      ...lead,
      ...changes ? [{ id: "diff", kind: "control-group" as const, label: "Diff", presentation: "connected" as const,
        labelEnd: toggle ? <LineCounts added={toggle.added} className="" removed={toggle.removed} /> : undefined,
        closeOnSelect: false, controls: diffControls }] : [],
      ...show.length ? [{ id: "show", kind: "control-group" as const, label: "Show", presentation: "independent" as const,
        closeOnSelect: false, controls: [...show] }] : [],
      ...text ? [{ id: "text", kind: "control-group" as const, label: "Text", presentation: "independent" as const, closeOnSelect: false,
        controls: [
          { id: "wrap", icon: <WrapTextIcon size={16} />, label: "Wrap long lines", checked: preference.wrap,
            onSelect: () => setPreference({ wrap: !preference.wrap }) },
          ...diffShown ? [{ id: "whitespace", icon: <PilcrowIcon size={16} />, label: "Whitespace changes", checked: preference.whitespace,
            onSelect: () => setPreference({ whitespace: !preference.whitespace }) }] : [],
        ] }] : [],
      ...rest,
    ],
  };
  const counts = toggle ? <LineCounts added={toggle.added} removed={toggle.removed} /> : null;
  // A menu holding only the diff's on and off is just that switch, which keeps its counts.
  if (asToggle && toggle && !layouts && !lead.length && !show.length && !text && !rest.length) {
    return (
      <span data-editor-command="display-menu" className="flex shrink-0">
        <Toggle display="word" label="Diff" tooltip={false} disabled={disabled} pressed={toggle.shown} onChange={toggle.onShow} trailing={counts} />
      </span>
    );
  }
  return (
    <span data-editor-command="display-menu" className="flex shrink-0">
      <WorkbenchMenuButton
        label="Display"
        tooltip={false}
        disabled={disabled}
        menu={menu}
        pressed={Boolean(toggle?.shown) || pressed}
        className={`${TOGGLE_WORD_CLASS} ${accent ? "text-accent!" : ""}`}
      >
        {/* The counts sit on the word's baseline. */}
        <span className="inline-flex items-baseline px-0.5 text-[0.8rem] font-medium">
          {word}
          {counts}
        </span>
        <ChevronDownIcon size={12} />
      </WorkbenchMenuButton>
    </span>
  );
}
