/*
 * Exports:
 * - default WorkbenchFileActions: the end of every file editor's toolbar, in one order: the editor's own extras, undo and
 *   redo, then save and the editor's reset, as one run of icon buttons split by dividers.
 */
"use client";

import type { ComponentProps, ReactNode } from "react";
import IconButton from "../../ui/IconButton";
import { commandTooltip, EDITOR_TOOLTIP } from "../markdown-editor/editor-tooltips";
import { Redo2Icon, Undo2Icon } from "../workbench-icons";
import WorkbenchSaveButton from "./WorkbenchSaveButton";

function Divider() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-fg/10" />;
}

export default function WorkbenchFileActions({ extras, history, reset, save }: {
  /** Editor-specific actions before history, such as the folder index. */
  extras?: ReactNode;
  history: {
    canUndo: boolean; canRedo: boolean; onUndo: () => void; onRedo: () => void;
    /** Marks the buttons as editor commands, so pressing them keeps the editor's selection. */
    commandAttributes?: boolean;
  };
  /** The editor's way back: revert to saved, or delete the draft. */
  reset?: ReactNode;
  /** Absent where the editor has nothing to save yet. */
  save?: ComponentProps<typeof WorkbenchSaveButton>;
}) {
  const command = (name: "undo" | "redo") => history.commandAttributes ? { "data-editor-command": name } : {};
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {extras ? <>{extras}<Divider /></> : null}
      <IconButton label="Undo" tooltip={commandTooltip("undo")} tooltipOptions={EDITOR_TOOLTIP} size="small" display="hover-border"
        disabled={!history.canUndo} onClick={history.onUndo} {...command("undo")}><Undo2Icon size={16} /></IconButton>
      <IconButton label="Redo" tooltip={commandTooltip("redo")} tooltipOptions={EDITOR_TOOLTIP} size="small" display="hover-border"
        disabled={!history.canRedo} onClick={history.onRedo} {...command("redo")}><Redo2Icon size={16} /></IconButton>
      {save || reset ? <><Divider />{save ? <WorkbenchSaveButton {...save} /> : null}{reset}</> : null}
    </span>
  );
}
