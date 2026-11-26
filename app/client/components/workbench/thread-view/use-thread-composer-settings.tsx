/*
 * Exports:
 * - ThreadComposerSettingsSource: the settings a composer previews for its next turn, and where direct edits go without a profile slot.
 * - default useThreadComposerSettings: own one composer's profile editor, agent and model loading (with model updates and the
 *   opencode missing-model fill) and its settings ribbon and editor popover, writing changes through its profile slot or the
 *   source's direct callbacks.
 */
"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { matchesWorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import { areWorkbenchAgentPathsEqual, getWorkbenchAgentPathLabel } from "workbench-shared/workbench/agent-paths";
import type {
  ThreadPayload, WorkbenchComposerProfileSlot, WorkbenchComposerSettings, WorkbenchHarness, WorkbenchListModelsOptions, WorkbenchModelOption,
} from "workbench-shared/types";
import { useWorkbenchDaemonClient } from "../WorkbenchWorkspaceContext";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import WorkbenchModelQuickPicker from "../WorkbenchModelQuickPicker";
import { getComposerProfileDisplayLabel, getComposerProfileDisplayParts } from "./composer-profile-label";
import { formatHarnessLabel } from "./harness-label";
import ThreadAgentQuickPicker from "./ThreadAgentQuickPicker";
import ThreadComposerRibbon from "./ThreadComposerRibbon";
import ThreadProfileEditor from "./ThreadProfileEditor";
import ThreadProfileEditorController, { type ProfileEditorSection } from "./ThreadProfileEditorController";
import ThreadProfileQuickPicker from "./ThreadProfileQuickPicker";

export interface ThreadComposerSettingsSource {
  /** Identifies what the composer edits; changing it closes the editor. */
  id: string;
  harness: WorkbenchHarness;
  model: string | null;
  agentPath: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
  contextWindowTokens?: number | null;
  /** Without a profile slot (or its settings write), each control writes here. */
  direct: {
    model(model: string): void;
    reasoningEffort(effort: string | null): void;
    serviceTier(serviceTier: string | null): void;
    agent(agentPath: string | null): void;
  };
}

export default function useThreadComposerSettings({
  enabled,
  onListModels,
  onSlotSettingsChange,
  projectId,
  slot,
  source,
  subscribeModelUpdates,
  targetControl,
}: {
  /** Comment composers show no settings and load nothing. */
  enabled: boolean;
  onListModels: (harness: ThreadPayload["harness"], options?: WorkbenchListModelsOptions) => Promise<WorkbenchModelOption[]>;
  /** Present when edits go through the profile slot; also told the new settings. */
  onSlotSettingsChange?: (settings: WorkbenchComposerSettings) => void;
  projectId: string;
  slot?: WorkbenchComposerProfileSlot;
  source: ThreadComposerSettingsSource;
  subscribeModelUpdates?: (listener: (harness: ThreadPayload["harness"]) => void) => () => void;
  targetControl?: ReactNode;
}) {
  const daemon = useWorkbenchDaemonClient();
  const { controller: composerProfileController, snapshot: composerProfileSnapshot } = useWorkbenchComposerProfiles();
  const [profileEditor] = useState(() => new ThreadProfileEditorController());
  const editorState = useSyncExternalStore(profileEditor.subscribe, profileEditor.getSnapshot, profileEditor.getSnapshot);
  const [editorAnchor, setEditorAnchor] = useState<{ trigger: HTMLElement; ribbon: HTMLElement } | null>(null);
  const resolvedComposerSettings = slot ? composerProfileController.resolveSettings(slot) : null;
  const activeHarness = resolvedComposerSettings?.harness ?? source.harness;
  const allowedHarnesses = useMemo<readonly WorkbenchHarness[]>(() => slot?.kind === "thread"
    ? [activeHarness] : installedProviderKeys, [slot?.kind, activeHarness]);
  const availableModels = editorState.modelsByHarness[activeHarness] ?? [];
  const availableAgents = editorState.agents;
  const hasEffectiveProfile = !slot || Boolean(resolvedComposerSettings?.model);
  const selectedModel = source.model;
  const selectedModelOption = selectedModel
    ? availableModels.find((model) => matchesWorkbenchModelOption(model, selectedModel)) ?? null : null;
  const defaultModelOption = availableModels.find((model) => model.isDefault) ?? null;
  const modelOptionForControls = selectedModel ? selectedModelOption : defaultModelOption;
  const modelButtonLabel = activeHarness === "opencode" && !availableModels.length
    ? editorState.modelsErrorByHarness[activeHarness] ? "Model unavailable" : "Loading..."
    : selectedModelOption?.displayName ?? selectedModel ?? "Default model";
  const supportedReasoningEfforts = modelOptionForControls?.supportedReasoningEfforts ?? [];
  const currentReasoningEffort = source.reasoningEffort;
  const showsReasoningEffortControl = enabled && Boolean(modelOptionForControls?.supportsReasoningEffort);
  const showsFastModeControl = enabled && Boolean(modelOptionForControls?.supportsFastMode);
  const isFastModeEnabled = source.serviceTier === "fast";
  const isProfilePickerOpen = enabled && editorState.open;
  const selectedAgent = availableAgents.find((agent) => areWorkbenchAgentPathsEqual(agent.path, source.agentPath)) ?? null;
  const agentButtonLabel = selectedAgent?.name
    ?? getWorkbenchAgentPathLabel(source.agentPath)
    ?? "Default agent";
  const selectedProfile = slot ? composerProfileController.getSelectedProfile(slot) : null;
  const profileButtonParts = selectedProfile ? getComposerProfileDisplayParts(selectedProfile, agentButtonLabel, modelButtonLabel) : null;
  const profileButtonLabel = selectedProfile
    ? getComposerProfileDisplayLabel(selectedProfile, agentButtonLabel, modelButtonLabel)
    : "Custom";
  const currentComposerSettings: WorkbenchComposerSettings = resolvedComposerSettings ?? {
    agentPath: source.agentPath,
    agentSource: selectedAgent?.source ?? null,
    harness: source.harness,
    model: selectedModel ?? modelOptionForControls?.id ?? "",
    reasoningEffort: currentReasoningEffort,
    serviceTier: isFastModeEnabled ? "fast" : null,
    contextWindowTokens: source.contextWindowTokens,
  };
  const loadAvailableAgents = useCallback(() => profileEditor.loadAgents(async () => {
    const payload = await daemon.agents.list({ projectId });
    return payload.data ?? [];
  }), [daemon, profileEditor, projectId]);
  // Callers pass fresh closures each render; loading must not restart for that.
  const slotSettingsChange = useRef(onSlotSettingsChange);
  slotSettingsChange.current = onSlotSettingsChange;
  const slotKey = slot ? JSON.stringify(slot) : null;
  const loadAvailableModels = useCallback(async (harness: WorkbenchComposerSettings["harness"], forceRefresh = false) => {
    const models = await profileEditor.loadModels(harness, () => onListModels(harness, { forceRefresh }));
    if (models && slot && harness === "opencode"
      && await composerProfileController.fillMissingModel(slot, harness, models)) {
      const settings = composerProfileController.resolveSettings(slot);
      if (settings) slotSettingsChange.current?.(settings);
    }
    return models;
  }, [composerProfileController, onListModels, profileEditor, slotKey, source.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const openProfileEditor = (section: ProfileEditorSection, trigger: HTMLElement, ribbon: HTMLElement) => {
    setEditorAnchor({ trigger, ribbon });
    profileEditor.toggle(section);
    void composerProfileController.refreshProfiles();
    if (section === "model") void Promise.all(allowedHarnesses.map(harness => loadAvailableModels(harness, true)));
  };

  useEffect(() => {
    profileEditor.close();
    setEditorAnchor(null);
  }, [source.id, projectId, profileEditor]);
  useEffect(() => {
    profileEditor.resetAgents();
    if (enabled) void loadAvailableAgents();
    return () => profileEditor.resetAgents();
  }, [enabled, profileEditor, loadAvailableAgents]);
  useEffect(() => {
    profileEditor.resetModels();
    if (enabled) void Promise.all(allowedHarnesses.map(harness => loadAvailableModels(harness)));
    return () => profileEditor.resetModels();
  }, [allowedHarnesses, enabled, profileEditor, loadAvailableModels]);
  useEffect(() => subscribeModelUpdates?.((harness) => {
    if (enabled && allowedHarnesses.includes(harness)) void loadAvailableModels(harness);
  }), [subscribeModelUpdates, enabled, allowedHarnesses, loadAvailableModels]);
  const wasEditorOpenRef = useRef(false);
  useEffect(() => {
    if (wasEditorOpenRef.current && !editorState.open) void loadAvailableModels(activeHarness);
    wasEditorOpenRef.current = editorState.open;
  }, [activeHarness, editorState.open, loadAvailableModels]);

  const applyDirectSettingsChange = (nextSettings: WorkbenchComposerSettings, applyCustomChange: () => void) => {
    if (slot && onSlotSettingsChange) {
      onSlotSettingsChange(nextSettings);
      composerProfileController.selectCustom(slot, nextSettings);
      return;
    }
    applyCustomChange();
  };
  const selectQuickModel = (harness: WorkbenchComposerSettings["harness"], model: WorkbenchModelOption) => {
    const nextSettings: WorkbenchComposerSettings = {
      ...currentComposerSettings,
      harness,
      model: model.id,
      reasoningEffort: model.supportsReasoningEffort
        ? model.defaultReasoningEffort ?? model.supportedReasoningEfforts[0] ?? null : null,
      serviceTier: harness === currentComposerSettings.harness && model.supportsFastMode
        ? currentComposerSettings.serviceTier : null,
      contextWindowTokens: model.contextWindow?.defaultTokens ?? null,
    };
    applyDirectSettingsChange(nextSettings, () => {
      source.direct.model(model.id);
      source.direct.reasoningEffort(nextSettings.reasoningEffort);
      source.direct.serviceTier(nextSettings.serviceTier);
    });
  };
  const changeReasoningEffort = (nextEffort: string) => {
    applyDirectSettingsChange(
      { ...currentComposerSettings, reasoningEffort: nextEffort },
      () => source.direct.reasoningEffort(nextEffort),
    );
  };

  const ribbon = !enabled ? null
    : !hasEffectiveProfile && slot && !composerProfileController.hasSelection(slot) && !composerProfileSnapshot.error ? (
      <div
        role="status"
        aria-label="Loading composer profile"
        className="workbench-skeleton h-9 w-48 max-w-full rounded-full"
      />
    ) : (
      <ThreadComposerRibbon
        targetControl={targetControl}
        modelId={source.model}
        agentControl={<ThreadAgentQuickPicker
          agents={availableAgents}
          label={agentButtonLabel}
          selectedAgentPath={currentComposerSettings.agentPath}
          onOpen={() => {
            profileEditor.close();
            void loadAvailableAgents();
          }}
          onEdit={(trigger, ribbonElement) => openProfileEditor("agent", trigger, ribbonElement)}
          onSelect={(agentPath, agentSource) => applyDirectSettingsChange(
            { ...currentComposerSettings, agentPath, agentSource },
            () => source.direct.agent(agentPath),
          )}
        />}
        currentReasoningEffort={currentReasoningEffort ?? "default"}
        isFastModeEnabled={isFastModeEnabled}
        modelControl={<WorkbenchModelQuickPicker
          allowedHarnesses={allowedHarnesses}
          harness={currentComposerSettings.harness}
          modelName={modelButtonLabel}
          providerLabel={formatHarnessLabel(currentComposerSettings.harness)}
          modelId={currentComposerSettings.model}
          threadId={source.id}
          onOpen={() => {
            profileEditor.close();
            void Promise.all(allowedHarnesses.map(harness => loadAvailableModels(harness, true)));
          }}
          onSelect={({ harness, model }) => selectQuickModel(harness, model)}
        />}
        profileControl={slot ? <ThreadProfileQuickPicker
          slot={slot}
          fallbackSettings={currentComposerSettings}
          agents={availableAgents}
          models={availableModels}
          label={profileButtonLabel}
          selectedLabel={profileButtonParts}
          onOpen={profileEditor.close}
          onEdit={(trigger, ribbonElement) => {
            setEditorAnchor({ trigger, ribbon: ribbonElement });
            profileEditor.open("profile");
            void composerProfileController.refreshProfiles();
          }}
        /> : null}
        selectedProfileLabel={selectedProfile ? profileButtonLabel : null}
        showsFastModeControl={showsFastModeControl}
        showsReasoningEffortControl={showsReasoningEffortControl}
        onFastModeToggle={() => {
          const serviceTier = isFastModeEnabled ? null : "fast";
          applyDirectSettingsChange(
            { ...currentComposerSettings, serviceTier },
            () => source.direct.serviceTier(serviceTier),
          );
        }}
        onReasoningEffortChange={changeReasoningEffort}
        supportedReasoningEfforts={supportedReasoningEfforts}
        context={modelOptionForControls?.contextWindow ? {
          ...modelOptionForControls.contextWindow,
          value: currentComposerSettings.contextWindowTokens ?? modelOptionForControls.contextWindow.defaultTokens,
        } : null}
        onContextChange={(contextWindowTokens) => applyDirectSettingsChange({ ...currentComposerSettings, contextWindowTokens }, () => {})}
      />
    );

  const editor = enabled && editorState.open && editorAnchor && slot ? <ThreadProfileEditor
    key={`${projectId}:${source.id}`}
    anchor={editorAnchor.ribbon}
    trigger={editorAnchor.trigger}
    controller={profileEditor}
    slot={slot}
    fallbackSettings={currentComposerSettings}
    onCustomChange={(settings) => applyDirectSettingsChange(settings, () => {
      source.direct.model(settings.model);
      source.direct.reasoningEffort(settings.reasoningEffort);
      source.direct.serviceTier(settings.serviceTier);
      source.direct.agent(settings.agentPath);
    })}
    onRefreshModels={(harness) => { void loadAvailableModels(harness, true); }}
    onRefreshAgents={() => { void loadAvailableAgents(); }}
  /> : null;

  return { editor, hasEffectiveProfile, isProfilePickerOpen, profileError: composerProfileSnapshot.error, ribbon, selectedProfile, settings: currentComposerSettings };
}
