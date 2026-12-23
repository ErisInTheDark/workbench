/*
 * Exports:
 * - ComposerProfileCreateButton: save the current custom settings as a new profile and select it.
 * - ThreadProfileDetails: the selected profile's name and description editors; the description shows live everywhere
 *   while typed and saves when its field is left.
 * - ProfilePickerRow: one profile's row (provider glyph, name, what it runs, description), pickable or shown alone.
 * - default ThreadProfilePicker: profile rows under the user's own and subagent headings, containing selection, cloning
 *   and deletion.
 */
"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import DividerHeading from "../../ui/DividerHeading";
import FlushInput from "../../ui/FlushInput";
import type {
  WorkbenchAgentOption, WorkbenchComposerProfile, WorkbenchComposerProfileSlot, WorkbenchComposerSettings, WorkbenchHarness,
  WorkbenchModelOption,
} from "workbench-shared/types";
import { getWorkbenchAgentPathLabel } from "workbench-shared/workbench/agent-paths";
import { isSubagentProfile } from "workbench-shared/workbench/state/composer-profile-state";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import IconButton from "../../ui/IconButton";
import { ModelProviderIcon } from "../opencode-providers";
import { BinIcon, BotIcon, CopyIcon, SparkleIcon } from "../workbench-icons";
import { liveRowClassNames } from "../LiveTextField";
import PlaintextEditable from "./PlaintextEditable";
import ComposerProfileLabel from "./ComposerProfileLabel";
import ComposerProfileSummary from "./ComposerProfileSummary";
import { getComposerProfileDisplayLabel, getComposerProfileDisplayParts } from "./composer-profile-label";
import { orderComposerProfiles } from "./composer-profile-order";
import ThreadPickerRow from "./ThreadPickerRow";

type ModelsByHarness = Partial<Record<WorkbenchHarness, readonly WorkbenchModelOption[]>>;

const PROFILE_SECTIONS = [
  { label: "Yours", empty: "No profiles of your own yet.", holds: (profile: WorkbenchComposerProfile) => !isSubagentProfile(profile) },
  { label: "For subagents", empty: "No subagent profiles yet.", holds: isSubagentProfile },
] as const;

function normalizeProfileDescription (value: string) {
  return value.replace(/\r\n?/gu, "\n").trim();
}

function ProfileDescriptionEditable ({ description = "", onCommit, onPreview }: {
  description?: string;
  /** Saves the description once its field is left. */
  onCommit: (description: string | undefined) => void;
  /** Shows the description everywhere while it is typed. */
  onPreview: (description: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(description);
  const edited = useRef(false);
  const latest = useRef({ draft, onCommit });
  latest.current = { draft, onCommit };

  // Closing the editor removes the field without blurring it; typed text still saves instead of lingering as a preview.
  useEffect(() => () => {
    if (edited.current) latest.current.onCommit(normalizeProfileDescription(latest.current.draft) || undefined);
  }, []);

  // Typing previews its own trimmed text back; only a description changed elsewhere replaces the draft.
  useEffect(() => {
    setDraft(current => normalizeProfileDescription(current) === description ? current : description);
  }, [description]);

  return <PlaintextEditable
    ariaLabel="Profile description"
    className="min-h-[1.45rem] whitespace-pre-wrap break-words text-[0.78em] leading-[1.6] text-fg/muted outline-none before:pointer-events-none before:text-fg/muted-soft data-[empty=true]:before:content-[attr(data-placeholder)]"
    onBlur={(event) => {
      const normalized = normalizeProfileDescription(event.currentTarget.innerText);
      setDraft(normalized);
      if (edited.current) onCommit(normalized || undefined);
      edited.current = false;
    }}
    onChange={(value) => {
      setDraft(value);
      edited.current = true;
      onPreview(normalizeProfileDescription(value) || undefined);
    }}
    placeholder="Is this for subagents? Describe when to use it…"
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
    void controller.createProfile({ ...currentSettings, name: "" }).then((profile) => {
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
    <div className="flex min-w-0 items-start gap-1.5">
      <BotIcon size={16} className={`mt-[0.2em] shrink-0 transition-colors ${isSubagentProfile(profile) ? "text-text" : "text-fg/muted-soft"}`} />
      <div className="min-w-0 flex-1"><ProfileDescriptionEditable key={profile.id} description={profile.description}
        onPreview={(description) => controller.previewDescription(profile.id, description)}
        onCommit={(description) => {
          controller.previewDescription(profile.id, null);
          void controller.updateProfile(profile.id, { description });
        }} /></div>
    </div>
  </div>;
}

export function ProfilePickerRow ({ actions, agents, modelsByHarness, onClick, profile, selected }: {
  actions?: ReactNode;
  agents: readonly WorkbenchAgentOption[];
  modelsByHarness: ModelsByHarness;
  onClick?: () => void;
  profile: WorkbenchComposerProfile;
  selected?: boolean;
}) {
  const label = profileLabels(agents, modelsByHarness)(profile);
  return <ThreadPickerRow
    selected={selected}
    ariaLabel={label.text}
    onClick={onClick}
    leading={<ModelProviderIcon harness={profile.harness} modelId={profile.model} size={16} />}
    label={<ComposerProfileLabel label={label.parts} className="max-w-full font-semibold" />}
    description={<>
      <ComposerProfileSummary agent={label.agent} model={label.model} settings={profile} />
      {profile.description ? <span className={`block italic ${onClick ? "truncate" : "whitespace-pre-wrap"}`}>{profile.description}</span> : null}
    </>}
    actions={actions}
  />;
}

export default function ThreadProfilePicker ({ agents, currentSettings, modelsByHarness, slot }: {
  agents: readonly WorkbenchAgentOption[]; currentSettings: WorkbenchComposerSettings;
  modelsByHarness: ModelsByHarness;
  slot: WorkbenchComposerProfileSlot;
}) {
  const { controller, snapshot } = useWorkbenchComposerProfiles();
  const clone = (profile: WorkbenchComposerProfile) => {
    void controller.createProfile({ ...profile, name: profile.name ? `${profile.name} copy` : "" }).then((copy) => {
      if (copy) controller.selectProfile(slot, copy.id);
    });
  };
  const labelOf = profileLabels(agents, modelsByHarness);
  const selection = controller.getSelection(slot);
  const profiles = orderComposerProfiles(snapshot.profiles, "newest");

  const row = (profile: WorkbenchComposerProfile) => {
    const label = labelOf(profile);
    const active = selection.kind === "profile" && selection.profileId === profile.id;
    return <ProfilePickerRow
      agents={agents}
      key={profile.id}
      modelsByHarness={modelsByHarness}
      profile={profile}
      selected={active}
      onClick={() => controller.selectProfile(slot, profile.id)}
      actions={<span className={`flex items-center ${active ? "" : liveRowClassNames.reveal}`}>
        <IconButton size="compact" display="bare" label={`Clone ${label.text}`}
          onClick={() => clone(profile)}><CopyIcon size={16} /></IconButton>
        <IconButton size="compact" display="bare" tone="danger" label={`Remove ${label.text}`}
          onClick={() => { void controller.deleteProfile(profile.id); }}><BinIcon size={16} /></IconButton>
      </span>}
    />;
  };

  return <div role="group" aria-label="Composer profiles" className="grid grid-cols-1 gap-px">
    <ThreadPickerRow selected={selection.kind === "custom"} onClick={() => { void controller.selectCustom(slot, currentSettings); }} label="Custom"
      leading={<ModelProviderIcon harness={currentSettings.harness} modelId={currentSettings.model} size={16} />} />
    {PROFILE_SECTIONS.map((section) => {
      const held = profiles.filter(section.holds);
      return <section key={section.label} aria-label={section.label} className="grid grid-cols-1 gap-px pt-1">
        <DividerHeading className="py-1 pl-2 pr-1">{section.label}</DividerHeading>
        {held.length ? held.map(row) : <p className="m-0 px-2 py-1 text-xs text-fg/muted">{section.empty}</p>}
      </section>;
    })}
  </div>;
}
