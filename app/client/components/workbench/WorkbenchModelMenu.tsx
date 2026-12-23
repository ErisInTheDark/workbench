/*
 * Exports:
 * - default WorkbenchModelMenu: grouped favourite/recent/provider model drag menu over supplied catalogues, whose trigger
 *   can describe the selected model on hover.
 */
"use client";

import type { ReactNode } from "react";
import type { WorkbenchHarness, WorkbenchModelOption } from "workbench-shared/types";
import { matchesWorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import { useWorkbenchClientState } from "./workbench-client-state-context";
import ModelGroupIcon, { modelGroupHasOwnIcon } from "./ModelGroupIcon";
import { ModelProviderIcon } from "./opencode-providers";
import {
  groupWorkbenchModels, selectFavouriteModels, selectModelGroupDisclosures, type WorkbenchGroupedModel,
} from "./workbench-model-groups";
import PressDragMenu, { type PressDragMenuGroup } from "../ui/PressDragMenu";
import { ModelPickerRow } from "./thread-view/ThreadModelPicker";

/** A model as its menu row shows it: provider glyph and name. */
function ModelChoiceContent({ harness, model }: { harness: WorkbenchHarness; model: WorkbenchModelOption }) {
  return <span className="flex min-w-0 items-center gap-2">
    <ModelProviderIcon harness={harness} modelId={model.id} size={16} className="shrink-0" />
    <span className="truncate">{model.displayName}</span>
  </span>;
}

/** What a model-name trigger leaves out, as the profile editor's model row shows it: where the model runs and its facts. */
function WorkbenchModelDetails({ harness, model }: { harness: WorkbenchHarness; model: WorkbenchModelOption }) {
  return <div className="-mx-2 -my-1 max-w-[min(26rem,80vw)] min-w-0 text-transcript">
    <ModelPickerRow harness={harness} model={model} showProvider />
  </div>;
}

export default function WorkbenchModelMenu ({
  catalogues, allowedHarnesses, selected, label, describeSelected, align, children, onOpen, onSelect,
}: {
  catalogues: Partial<Record<WorkbenchHarness, readonly WorkbenchModelOption[]>>;
  allowedHarnesses: readonly WorkbenchHarness[];
  selected: { harness: WorkbenchHarness; modelId: string } | null;
  label: string;
  /** The trigger's hover describes the selected model, for triggers that show only its name. */
  describeSelected: boolean;
  align?: "center" | "end";
  /** Trigger content. */
  children: ReactNode;
  onOpen?: () => void;
  onSelect: (entry: WorkbenchGroupedModel) => void;
}) {
  const favourites = useWorkbenchClientState(selectFavouriteModels);
  const disclosureOpen = new Map(useWorkbenchClientState(selectModelGroupDisclosures));
  const groups = groupWorkbenchModels({
    catalogues, favourites, allowedHarnesses, now: Date.now(), order: "drag",
  });
  const choices = new Map<string, WorkbenchGroupedModel>();
  const menuGroups: PressDragMenuGroup[] = groups.map(group => ({
    id: group.id,
    label: group.label,
    open: disclosureOpen.get(group.id) ?? true,
    empty: "No models here yet.",
    navigation: modelGroupHasOwnIcon(group) ? <ModelGroupIcon group={group} size={20} /> : undefined,
    items: group.models.map(entry => {
      const id = `${group.id}\0${entry.harness}\0${entry.model.id}`;
      choices.set(id, entry);
      return {
        id,
        checked: selected?.harness === entry.harness && matchesWorkbenchModelOption(entry.model, selected.modelId),
        content: <ModelChoiceContent harness={entry.harness} model={entry.model} />,
      };
    }),
  }));
  const selectedModel = describeSelected && selected
    ? catalogues[selected.harness]?.find(model => matchesWorkbenchModelOption(model, selected.modelId)) ?? null : null;
  return <PressDragMenu
    label={label}
    tooltip={selectedModel && selected ? <WorkbenchModelDetails harness={selected.harness} model={selectedModel} /> : null}
    groupNavigationLabel="Model sections"
    align={align}
    triggerClassName="text-text"
    groups={menuGroups}
    onOpen={onOpen}
    onSelect={id => {
      const choice = choices.get(id);
      if (choice) onSelect(choice);
    }}
  >{children}</PressDragMenu>;
}
