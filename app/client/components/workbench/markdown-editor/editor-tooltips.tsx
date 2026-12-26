/*
 * Exports:
 * - EDITOR_TOOLTIP: the delay and placement editor chrome tooltips share.
 * - commandTooltip: tooltip content naming an editor command with this platform's keybind chip.
 */
"use client";

import { describeKeybind, EDITOR_COMMANDS, shownKeybind, type EditorCommand } from "../../../workbench/editor/editor-commands";
import Keybind, { isApplePlatform } from "../../ui/Keybind";

/** Editor chrome tooltips open a little sooner than the default, below their toolbar. */
export const EDITOR_TOOLTIP = { delayMs: 350, placement: "bottom" } as const;

export function commandTooltip(command: EditorCommand) {
  const { label } = EDITOR_COMMANDS[command];
  const keybind = shownKeybind(command, isApplePlatform());
  return (
    <span className="flex items-center gap-2.5 whitespace-nowrap">
      <span>{label}</span>
      {keybind ? <Keybind keys={describeKeybind(keybind, isApplePlatform())} /> : null}
    </span>
  );
}
