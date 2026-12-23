/*
 * Exports:
 * - default ThreadProfileQuickPicker: compact profile actions using authoritative composer selection, grouping the
 *   user's own profiles apart from subagent ones; a selected profile's trigger hover shows its profile editor row, naming
 *   what its ribbon hides.
 */
"use client";

import type {
  WorkbenchAgentOption, WorkbenchComposerProfile, WorkbenchComposerProfileSlot, WorkbenchComposerSettings, WorkbenchHarness,
  WorkbenchModelOption,
} from "workbench-shared/types";
import { getWorkbenchAgentPathLabel } from "workbench-shared/workbench/agent-paths";
import { isSubagentProfile } from "workbench-shared/workbench/state/composer-profile-state";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import PressDragMenu, { type PressDragMenuGroup, type PressDragMenuItem } from "../../ui/PressDragMenu";
import { BotIcon, SparkleIcon } from "../workbench-icons";
import ComposerProfileLabel from "./ComposerProfileLabel";
import ComposerProfileSummary from "./ComposerProfileSummary";
import { getComposerProfileDisplayParts, type ComposerProfileDisplayParts } from "./composer-profile-label";
import { ProfilePickerRow } from "./ThreadProfilePicker";
import { composerProfileRecency, orderComposerProfiles } from "./composer-profile-order";
import WorkbenchRelativeTime from "../WorkbenchRelativeTime";

export default function ThreadProfileQuickPicker({
  slot, fallbackSettings, agents, modelsByHarness, label, selectedLabel, onEdit, onOpen,
}: {
  slot: WorkbenchComposerProfileSlot;
  fallbackSettings: WorkbenchComposerSettings;
  agents: readonly WorkbenchAgentOption[];
  /** Every loaded catalogue, so profiles on other providers show their model's name. */
  modelsByHarness: Partial<Record<WorkbenchHarness, readonly WorkbenchModelOption[]>>;
  /** Plain text naming the selection for its accessible name. */
  label: string;
  selectedLabel: ComposerProfileDisplayParts | null;
  onEdit: (trigger: HTMLElement, ribbon: HTMLElement) => void;
  onOpen: () => void;
}) {
  const profiles = useWorkbenchComposerProfiles();
  const openEditor = (trigger: HTMLButtonElement) => {
    const ribbon = trigger.parentElement;
    if (ribbon) onEdit(trigger, ribbon);
  };
  const describe = (profile: WorkbenchComposerProfile) => {
    const agent = agents.find(entry => entry.path === profile.agentPath)?.name
      ?? getWorkbenchAgentPathLabel(profile.agentPath) ?? "Default agent";
    const model = modelsByHarness[profile.harness]?.find(entry => entry.id === profile.model);
    return { agent, model: model?.displayName ?? profile.model, name: getComposerProfileDisplayParts(profile, agent, model?.displayName) };
  };
  const selected = profiles.controller.getSelectedProfile(slot);
  const getGroups = (): PressDragMenuGroup[] => {
    const selection = profiles.controller.getDisplaySelection(slot);
    const selectedId = selection.kind === "profile" ? selection.profileId : null;
    const item = (profile: WorkbenchComposerProfile): PressDragMenuItem => {
      const { agent, model, name } = describe(profile);
      const recency = composerProfileRecency(profile);
      return {
        id: `profile:${profile.id}`,
        checked: selectedId === profile.id,
        content: <>
          <span className="flex w-full min-w-0 items-baseline gap-3">
            <ComposerProfileLabel className="font-semibold text-text" label={name} />
            <span className="ml-auto shrink-0 text-xs font-normal text-fg/muted">
              <WorkbenchRelativeTime label={profile.lastUsedAt == null ? "Last edited" : "Last used"} timestampMs={recency} />
            </span>
          </span>
          <ComposerProfileSummary agent={agent} model={model} settings={profile} />
        </>,
      };
    };
    const ordered = orderComposerProfiles(profiles.snapshot.profiles, "oldest");
    const edit: PressDragMenuItem = { id: "edit", content: "Edit profiles" };
    const custom: PressDragMenuItem = { id: "custom", content: "Custom", checked: selection.kind === "custom" };
    const mine = ordered.filter(profile => !isSubagentProfile(profile));
    const subagent = ordered.filter(isSubagentProfile);
    return [
      ...(subagent.length ? [{ id: "subagent", label: "For subagents", navigation: <BotIcon size={20} />, items: subagent.map(item) }] : []),
      { id: "user", label: "Yours", navigation: <SparkleIcon size={20} />, items: [edit, ...mine.map(item), custom] },
    ];
  };
  return <PressDragMenu
    label={`Composer profile: ${label}`}
    tooltip={selected ? <div className="-mx-2 -my-1 max-w-[min(26rem,80vw)] min-w-0 text-transcript">
      <ProfilePickerRow agents={agents} modelsByHarness={modelsByHarness} profile={selected} />
    </div> : null}
    align="end"
    triggerClassName="text-text"
    groupNavigationLabel="Profile kinds"
    groups={getGroups()}
    onOpen={() => { onOpen(); void profiles.controller.refreshProfiles(); }}
    onActivate={openEditor}
    onSelect={(id, trigger) => {
      if (id === "edit") {
        openEditor(trigger);
      } else if (id === "custom") {
        void profiles.controller.selectCustom(slot, profiles.controller.resolveSettings(slot) ?? fallbackSettings);
      } else {
        profiles.controller.selectProfile(slot, id.slice("profile:".length));
      }
    }}
  >
    <BotIcon className="shrink-0" size={18} />
    {selectedLabel ? <ComposerProfileLabel className="font-semibold" label={selectedLabel} /> : null}
  </PressDragMenu>;
}
