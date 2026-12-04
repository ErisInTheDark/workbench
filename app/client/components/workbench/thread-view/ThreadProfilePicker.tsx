/*
 * Exports:
 * - ComposerProfileCreateButton: save the current custom settings as a new profile and select it.
 * - ThreadProfileDetails: the selected profile's name and description editors.
 * - default ThreadProfilePicker: profile rows containing selection, cloning and deletion.
 */
"use client";

import { useEffect, useState } from "react";
import FlushInput from "../../ui/FlushInput";
import type {
  WorkbenchAgentOption, WorkbenchComposerProfile, WorkbenchComposerProfileSlot, WorkbenchComposerSettings, WorkbenchHarness,
  WorkbenchModelOption,
} from "workbench-shared/types";
import { getWorkbenchAgentPathLabel } from "workbench-shared/workbench/agent-paths";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import IconButton from "../../ui/IconButton";
import { ModelProviderIcon } from "../opencode-providers";
import { BinIcon, CopyIcon, SparkleIcon } from "../workbench-icons";
import { liveRowClassNames } from "../LiveTextField";
import PlaintextEditable from "./PlaintextEditable";
import ComposerProfileLabel from "./ComposerProfileLabel";
import ComposerProfileSummary from "./ComposerProfileSummary";
import { getComposerProfileDisplayLabel, getComposerProfileDisplayParts } from "./composer-profile-label";
import { orderComposerProfiles } from "./composer-profile-order";
import ThreadPickerRow from "./ThreadPickerRow";

type ModelsByHarness = Partial<Record<WorkbenchHarness, readonly WorkbenchModelOption[]>>;

function normalizeProfileDescription (value: string) {
  return value.replace(/\r\n?/gu, "\n").trim();
}

function ProfileDescriptionEditable ({ description = "", onCommit }: { description?: string; onCommit: (description: string | undefined) => void }) {
  const [draft, setDraft] = useState(description);

  useEffect(() => {
    setDraft(description);
  }, [description]);

  const commit = (value: string) => {
    const normalized = normalizeProfileDescription(value);
    setDraft(normalized);
    if (normalized !== description) onCommit(normalized || undefined);
  };

  return <PlaintextEditable
    ariaLabel="Profile description"
    className="min-h-[1.45rem] whitespace-pre-wrap break-words text-[0.78em] leading-[1.6] text-fg/muted outline-none before:pointer-events-none before:text-fg/muted-soft data-[empty=true]:before:content-[attr(data-placeholder)]"
    onBlur={(event) => commit(event.currentTarget.innerText)}
    onChange={setDraft}
    placeholder="Describe when this profile should be used as a subagent…"
    spellCheck
    value={draft}
  />;
}

function profileLabels(agents: readonly WorkbenchAgentOption[], modelsByHarness: ModelsByHarness) {
  return (profile: WorkbenchComposerProfile) => {
    const agent = agents.find(({ path }) => path === profile.agentPath) ?? null;
    const model = modelsByHarness[profile.harness]?.find(({ id }) => id === profile.model) ?? null;
    return {
      agent: agent?.name ?? getWorkbenchAgentPathLabel(profile.agentPath) ?? "Default agent",
      model: model?.displayName ?? profile.model,
      text: getComposerProfileDisplayLabel(profile, agent?.name, model?.displayName),
      parts: getComposerProfileDisplayParts(profile, agent?.name, model?.displayName),
    };
  };
}

export function ComposerProfileCreateButton({ currentSettings, slot }: { currentSettings: WorkbenchComposerSettings; slot: WorkbenchComposerProfileSlot }) {
  const { controller } = useWorkbenchComposerProfiles();
  return <IconButton size="compact" display="hover-border" label="New profile" disabled={!currentSettings.model} onClick={() => {
    // Profiles running a project's agent file cannot be global.
    const scope = currentSettings.agentSource === "project" && slot.projectId
      ? { kind: "project" as const, projectId: slot.projectId } : { kind: "global" as const };
    void controller.createProfile({ ...currentSettings, name: "", scope }).then((profile) => {
      if (profile) controller.selectProfile(slot, profile.id);
    });
  }}><SparkleIcon size={16} /></IconButton>;
}

export function ThreadProfileDetails({ agents, modelsByHarness, profile }: {
  agents: readonly WorkbenchAgentOption[];
  modelsByHarness: ModelsByHarness;
  profile: WorkbenchComposerProfile;
}) {
  const { controller } = useWorkbenchComposerProfiles();
  const label = profileLabels(agents, modelsByHarness)(profile);
  return <div className="grid min-w-0 gap-0.5">
    <FlushInput ariaLabel="Profile name" placeholder={label.text} value={profile.name}
      className="text-[1.05em] font-semibold text-text"
      onCommit={(name) => { void controller.updateProfile(profile.id, { name }); }} />
    <ProfileDescriptionEditable description={profile.description} onCommit={(description) => { void controller.updateProfile(profile.id, { description }); }} />
  </div>;
}

export default function ThreadProfilePicker ({ agents, currentSettings, modelsByHarness, projectId, slot }: {
  agents: readonly WorkbenchAgentOption[]; currentSettings: WorkbenchComposerSettings;
  modelsByHarness: ModelsByHarness;
  projectId: string | null; slot: WorkbenchComposerProfileSlot;
}) {
  const { controller, snapshot } = useWorkbenchComposerProfiles();
  const clone = (profile: WorkbenchComposerProfile) => {
    void controller.createProfile({ ...profile, name: profile.name ? `${profile.name} copy` : "" }).then((copy) => {
      if (copy) controller.selectProfile(slot, copy.id);
    });
  };
  const labelOf = profileLabels(agents, modelsByHarness);
  const selection = controller.getSelection(slot);
  const selectedProfile = selection.kind === "profile" ? controller.getProfile(selection.profileId) : null;
  const visible = controller.getVisibleProfiles(projectId);
  const profiles = orderComposerProfiles(selectedProfile && !visible.some(({ id }) => id === selectedProfile.id) ? [selectedProfile, ...visible] : visible, "newest");
  void snapshot;

  return <div role="group" aria-label="Composer profiles" className="grid grid-cols-1 gap-px">
    <ThreadPickerRow selected={selection.kind === "custom"} onClick={() => { void controller.selectCustom(slot, currentSettings); }} label="Custom"
      leading={<ModelProviderIcon harness={currentSettings.harness} modelId={currentSettings.model} size={16} />} />
    {profiles.map((profile) => {
      const label = labelOf(profile);
      const active = selection.kind === "profile" && selection.profileId === profile.id;
      return <ThreadPickerRow
        key={profile.id}
        selected={active}
        ariaLabel={label.text}
        onClick={() => controller.selectProfile(slot, profile.id)}
        leading={<ModelProviderIcon harness={profile.harness} modelId={profile.model} size={16} />}
        label={<ComposerProfileLabel label={label.parts} className="max-w-full font-semibold" />}
        description={<>
          <ComposerProfileSummary agent={label.agent} model={label.model} settings={profile} />
          {profile.description ? <span className="block truncate italic">{profile.description}</span> : null}
        </>}
        actions={<span className={`flex items-center ${active ? "" : liveRowClassNames.reveal}`}>
          <IconButton size="compact" display="bare" label={`Clone ${label.text}`}
            onClick={() => clone(profile)}><CopyIcon size={16} /></IconButton>
          <IconButton size="compact" display="bare" tone="danger" label={`Remove ${label.text}`}
            onClick={() => { void controller.deleteProfile(profile.id); }}><BinIcon size={16} /></IconButton>
        </span>}
      />;
    })}
  </div>;
}
