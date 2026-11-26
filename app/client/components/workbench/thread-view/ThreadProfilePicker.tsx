/*
 * Exports:
 * - default ThreadProfilePicker: profile cards containing selection, editing, scope and deletion.
 */
"use client";

import { useEffect, useState } from "react";
import FlushInput from "../../ui/FlushInput";
import type { WorkbenchAgentOption, WorkbenchComposerProfile, WorkbenchComposerProfileSlot, WorkbenchComposerSettings, WorkbenchModelOption } from "workbench-shared/types";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import IconButton from "../../ui/IconButton";
import { OptionCard } from "../../ui/OptionCards";
import { BinIcon, SparkleIcon } from "../workbench-icons";
import PlaintextEditable from "./PlaintextEditable";
import ThreadPickerGroupMoveButton from "./ThreadPickerGroupMoveButton";
import ComposerProfileLabel from "./ComposerProfileLabel";
import { getComposerProfileDisplayLabel, getComposerProfileDisplayParts } from "./composer-profile-label";
import { orderComposerProfiles } from "./composer-profile-order";
import { tooltip } from "../../ui/tooltip-attributes";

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

  return <div>
    <PlaintextEditable
      ariaLabel="Profile description"
      className="min-h-[1.45rem] whitespace-pre-wrap break-words text-[0.78em] leading-[1.6] text-fg/muted outline-none before:pointer-events-none before:text-fg/muted-soft data-[empty=true]:before:content-[attr(data-placeholder)]"
      onBlur={(event) => commit(event.currentTarget.innerText)}
      onChange={setDraft}
      placeholder="Describe when this profile should be used as a subagent…"
      spellCheck
      value={draft}
    />
  </div>;
}

export default function ThreadProfilePicker ({ agents, currentSettings, models, projectId, slot }: {
  agents: WorkbenchAgentOption[]; currentSettings: WorkbenchComposerSettings;
  models: WorkbenchModelOption[];
  projectId: string | null; slot: WorkbenchComposerProfileSlot;
}) {
  const { controller, snapshot } = useWorkbenchComposerProfiles();
  const selection = controller.getSelection(slot);
  const selectedProfile = selection.kind === "profile" ? controller.getProfile(selection.profileId) : null;
  const visible = controller.getVisibleProfiles(projectId);
  const profiles = orderComposerProfiles(selectedProfile && !visible.some(({ id }) => id === selectedProfile.id) ? [selectedProfile, ...visible] : visible, "newest");
  const globals = profiles.filter(({ scope }) => scope.kind === "global");
  const projects = profiles.filter(({ scope }) => scope.kind === "project");
  void snapshot;

  const renderProfile = (profile: WorkbenchComposerProfile) => {
    const model = models.find(({ id }) => id === profile.model) ?? null;
    const agent = agents.find(({ path }) => path === profile.agentPath) ?? null;
    const label = getComposerProfileDisplayLabel(profile, agent?.name, model?.displayName);
    const active = selection.kind === "profile" && selection.profileId === profile.id;
    return <OptionCard
      key={profile.id}
      density="tight"
      isChecked={active}
      showMarker={false}
      label={<ComposerProfileLabel label={getComposerProfileDisplayParts(profile, agent?.name, model?.displayName)} />}
      onClick={() => controller.selectProfile(slot, profile.id)}
      labelEditor={active ? <span className="inline-block min-w-[8ch] max-w-full" onClick={(event) => event.stopPropagation()}>
        <FlushInput ariaLabel="Profile name" placeholder={label} value={profile.name}
          className="text-[0.96em] font-semibold text-text"
          onCommit={(name) => { void controller.updateProfile(profile.id, { name }); }} />
      </span> : undefined}
      actions={<>
        {projectId ? <ThreadPickerGroupMoveButton direction={profile.scope.kind === "global" ? "down" : "up"} disabled={profile.scope.kind === "project" && profile.agentSource === "project"} label={profile.scope.kind === "global" ? `Move ${label} to this project` : `Promote ${label} globally`} onClick={() => { void controller.updateProfile(profile.id, { scope: profile.scope.kind === "global" ? { kind: "project", projectId } : { kind: "global" } }); }} /> : null}
        <IconButton size="small" tone="danger" label={`Remove ${label}`} onClick={() => { void controller.deleteProfile(profile.id); }}><BinIcon size={16} /></IconButton>
      </>}
      description={!active ? <span className="line-clamp-2">{profile.description}</span> : undefined}
    >
      {active ? <ProfileDescriptionEditable description={profile.description} onCommit={(description) => { void controller.updateProfile(profile.id, { description }); }} /> : null}
    </OptionCard>;
  };

  return <section aria-label="Composer profiles">
    <div role="group" aria-label="Composer profiles" className="mt-1 grid gap-2">
      <OptionCard density="tight" isChecked={selection.kind === "custom"} label="Custom" onClick={() => { void controller.selectCustom(slot, currentSettings); }} />
      <p className="mt-2 mb-0 px-1 text-[0.78em] font-semibold uppercase tracking-[0.12em] text-fg/muted">Global</p>{globals.map(renderProfile)}
      {projectId ? <><p className="mt-2 mb-0 px-1 text-[0.78em] font-semibold uppercase tracking-[0.12em] text-fg/muted">Project</p>{projects.map(renderProfile)}</> : null}
    </div>
    <div className="mt-4 flex items-center justify-end gap-2 text-[0.78em] text-fg/muted">
      <button type="button" disabled={!currentSettings.model} aria-label="Create profile" {...tooltip("Create profile")} className="inline-flex items-center gap-2 rounded-md px-2 py-1 hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] disabled:cursor-not-allowed disabled:opacity-40" onClick={() => {
        void controller.createProfile({ ...currentSettings, name: "", scope: projectId ? { kind: "project", projectId } : { kind: "global" } }).then((profile) => {
          if (profile) controller.selectProfile(slot, profile.id);
        });
      }}><SparkleIcon size={16} /><span>New</span></button>
    </div>
  </section>;
}
