/*
 * Exports:
 * - copyIdMenuItem: the context-menu item that copies one identifier, such as a thread id.
 */
"use client";

import { writeTextToClipboard } from "../../workbench/dom/clipboard";
import { CopyIcon } from "./workbench-icons";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";

export function copyIdMenuItem(identifier: string): WorkbenchContextMenuDefinition["items"][number] {
  return {
    icon: <CopyIcon size={16} />,
    id: "copy-id",
    label: "Copy ID",
    onSelect: () => { void writeTextToClipboard(identifier); },
  };
}
