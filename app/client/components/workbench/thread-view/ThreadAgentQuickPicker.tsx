/*
 * Exports:
 * - default ThreadAgentQuickPicker: compact agent selection with full-editor activation; a chosen agent's trigger hover
 *   shows its profile editor row.
 * - getThreadAgentQuickChoices: derive stable quick choices and canonical selected state from the agent catalogue.
 */
"use client";

import type { WorkbenchAgentOption } from "workbench-shared/types";
import { areWorkbenchAgentPathsEqual } from "workbench-shared/workbench/agent-paths";
import PressDragMenu, { type PressDragMenuItem } from "../../ui/PressDragMenu";
import { AgentPickerRow } from "./ThreadAgentPicker";

interface ThreadAgentQuickChoice {
  id: string;
  agentPath: string | null;
  checked: boolean;
  description: string;
  name: string;
  path: string | null;
}

export function getThreadAgentQuickChoices(
  agents: readonly WorkbenchAgentOption[],
  selectedAgentPath: string | null,
): ThreadAgentQuickChoice[] {
  return [
    {
      id: "default",
      agentPath: null,
      checked: areWorkbenchAgentPathsEqual(selectedAgentPath, null),
      description: "",
      name: "Default agent",
      path: null,
    },
    ...agents.map((agent) => ({
      id: `agent:${agent.path}`,
      agentPath: agent.path,
      checked: areWorkbenchAgentPathsEqual(selectedAgentPath, agent.path),
      description: agent.description,
      name: agent.name,
      path: agent.path,
    })),
  ];
}

/** A named agent as its menu row shows it: name, definition path, then the start of its description. */
function AgentChoiceContent({ choice }: { choice: ThreadAgentQuickChoice }) {
  return <>
    <span className="block w-full truncate font-semibold text-text">{choice.name}</span>
    <span className="block w-full truncate text-xs leading-snug text-fg/muted">{choice.path}</span>
    {choice.description ? <span className="line-clamp-2 w-full whitespace-pre-wrap text-xs leading-snug text-fg/muted">{choice.description}</span> : null}
  </>;
}

export default function ThreadAgentQuickPicker({
  agents,
  label,
  selectedAgentPath,
  onEdit,
  onOpen,
  onSelect,
}: {
  agents: readonly WorkbenchAgentOption[];
  label: string;
  selectedAgentPath: string | null;
  onEdit: (trigger: HTMLElement, ribbon: HTMLElement) => void;
  onOpen: () => void;
  onSelect: (agentPath: string | null) => void;
}) {
  const choices = getThreadAgentQuickChoices(agents, selectedAgentPath);
  const choicesById = new Map(choices.map(choice => [choice.id, choice]));
  const picked = choices.find(choice => choice.checked && choice.path);
  const hover = picked?.path
    ? <div className="-mx-2 -my-1 max-w-[min(26rem,80vw)] min-w-0 text-transcript"><AgentPickerRow agent={{ ...picked, path: picked.path }} /></div>
    : null;
  const openEditor = (trigger: HTMLButtonElement) => {
    const ribbon = trigger.parentElement;
    if (ribbon) onEdit(trigger, ribbon);
  };
  const items: PressDragMenuItem[] = [
    { id: "edit", content: "Edit agents" },
    ...choices.map(choice => ({
      id: choice.id,
      checked: choice.checked,
      content: choice.path ? <AgentChoiceContent choice={choice} /> : choice.name,
    })),
  ];

  return <PressDragMenu
    label={`Composer agent: ${label}`}
    tooltip={hover}
    align="end"
    triggerClassName="max-w-48 truncate text-text"
    items={items}
    onOpen={onOpen}
    onActivate={openEditor}
    onSelect={(id, trigger) => {
      if (id === "edit") {
        openEditor(trigger);
        return;
      }
      const choice = choicesById.get(id);
      if (choice) onSelect(choice.agentPath);
    }}
  >
    <span className="truncate">{label}</span>
  </PressDragMenu>;
}
