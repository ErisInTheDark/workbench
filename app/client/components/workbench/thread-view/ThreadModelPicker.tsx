/*
 * Exports:
 * - default ThreadModelPicker: grouped model rows in their own scroller, with provider navigation and favourites.
 * - ModelPickerRow: one model's row (provider glyph, name, facts), pickable or shown alone.
 */
"use client";

import { Fragment, useRef, useState, type ReactNode } from "react";
import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import type { WorkbenchHarness, WorkbenchModelOption } from "workbench-shared/types";
import { matchesWorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import { prefersReducedMotion } from "../../../tailwind/motion-timing";
import ModelGroupIcon, { modelGroupHasOwnIcon } from "../ModelGroupIcon";
import { ModelProviderIcon, modelProviderLabel } from "../opencode-providers";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../workbench-client-state-context";
import { StarIcon } from "../workbench-icons";
import IconButton from "../../ui/IconButton";
import { selectModelGroupDisclosures, type WorkbenchGroupedModel, type WorkbenchModelGroup } from "../workbench-model-groups";
import Disclosure from "../../ui/Disclosure";
import DividerHeading from "../../ui/DividerHeading";
import { tooltip } from "../../ui/tooltip-attributes";
import ThreadPickerRow from "./ThreadPickerRow";

function formatContextWindow (tokens: number | null) {
	if (!tokens) {
		return null;
	}

	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	}

	if (tokens >= 1_000) {
		return `${Math.round(tokens / 1_000)}k`;
	}

	return `${tokens}`;
}

function buildFeatureList (model: WorkbenchModelOption) {
	const features: ReactNode[] = [];

	if (model.billingMultiplier !== undefined && model.billingMultiplier !== null) {
		features.push(<span className={
			model.billingMultiplier === 0 ? "text-blue-400"
				: model.billingMultiplier < 0.5 ? "text-green-400"
					: model.billingMultiplier <= 1 ? "text-yellow-500"
						: "text-rose-500"
		}>{model.billingMultiplier}x</span>);
	}

	const contextWindow = formatContextWindow(model.maxContextWindowTokens);
	if (contextWindow) {
		features.push(contextWindow);
	}

	if (model.supportsVision) {
		features.push("Vision");
	}

	return features;
}

/** A model's billing multiplier, context window and vision, joined for one muted line. */
function modelFacts (model: WorkbenchModelOption) {
	return buildFeatureList(model).map((feature, index) => <Fragment key={index}>
		{index ? " · " : null}{feature}
	</Fragment>);
}

export function ModelPickerRow ({ actions, harness, model, onClick, selected, showProvider }: {
	actions?: ReactNode;
	harness: WorkbenchHarness;
	model: WorkbenchModelOption;
	onClick?: () => void;
	selected?: boolean;
	/** Names the provider beside the model, for lists mixing providers. */
	showProvider: boolean;
}) {
	const facts = modelFacts(model);
	return <ThreadPickerRow
		selected={selected}
		onClick={onClick}
		leading={<ModelProviderIcon harness={harness} modelId={model.id} size={16} className="shrink-0" />}
		label={showProvider
			? <>{model.displayName} <span className="pl-1 text-[0.9em] font-normal text-fg/muted">{modelProviderLabel(harness, model.id)}</span></>
			: model.displayName}
		description={facts.length ? facts : undefined}
		actions={actions}
	/>;
}

export default function ThreadModelPicker ({
	favouriteKeys,
	groups,
	loadingByHarness,
	errorByHarness,
	onSelectModel,
	onToggleFavourite,
	selectedModelId,
	selectedHarness,
	favouritesDisabled = false,
}: {
	favouriteKeys: ReadonlySet<string>;
	groups: readonly WorkbenchModelGroup[];
	loadingByHarness: Partial<Record<WorkbenchHarness, boolean>>;
	errorByHarness: Partial<Record<WorkbenchHarness, string>>;
	onSelectModel: (entry: WorkbenchGroupedModel) => void;
	onToggleFavourite: (entry: WorkbenchGroupedModel) => void;
	selectedModelId: string | null;
	selectedHarness: WorkbenchHarness;
	favouritesDisabled?: boolean;
}) {
	const scroll = useRef<HTMLDivElement>(null);
	const clientStateController = useWorkbenchClientStateController();
	const canPersistDisclosures = useWorkbenchClientState(state => state.schemaVersion >= appStateReleases.modelGroupDisclosures.version);
	const [disclosureError, setDisclosureError] = useState("");
	const disclosureOpen = new Map(useWorkbenchClientState(selectModelGroupDisclosures));
	const toggleDisclosure = (groupId: string, open: boolean) => {
		setDisclosureError("");
		void clientStateController.put({ kind: "modelGroupDisclosure", groupId, open }).catch(() => {
			console.warn("Unable to save model section preference.");
			setDisclosureError("Unable to save model section preference. Please try again.");
		});
	};
	const scrollToGroup = (id: string) => {
		const section = [...(scroll.current?.querySelectorAll<HTMLElement>("[data-model-group]") ?? [])]
			.find(candidate => candidate.dataset.modelGroup === id);
		if (!scroll.current || !section) return;
		// Opening fires the group's toggle, which remembers it like a press on its heading.
		if (section instanceof HTMLDetailsElement) section.open = true;
		scroll.current.scrollTo({
			top: scroll.current.scrollTop + section.getBoundingClientRect().top - scroll.current.getBoundingClientRect().top,
			behavior: prefersReducedMotion() ? "auto" : "smooth",
		});
	};

	const renderModel = (entry: WorkbenchGroupedModel, mixed: boolean) => {
		const { harness, model } = entry;
		const isSelected = selectedHarness === harness && selectedModelId !== null
			&& matchesWorkbenchModelOption(model, selectedModelId);
		const favourite = [model.id, ...(model.aliases ?? [])]
			.some(id => favouriteKeys.has(`${harness}\0${id}`));
		return <ModelPickerRow
			harness={harness}
			key={`${harness}:${model.id}`}
			model={model}
			showProvider={mixed}
			selected={isSelected}
			onClick={() => onSelectModel(entry)}
			actions={<IconButton
				size="compact"
				display="bare"
				disabled={favouritesDisabled}
				label={`${favourite ? "Unfavourite" : "Favourite"} ${model.displayName}`}
				aria-pressed={favourite}
				onClick={() => onToggleFavourite(entry)}
			><StarIcon size={16} className={favourite ? "fill-current" : undefined} /></IconButton>}
		/>;
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			{disclosureError ? <p role="alert" className="m-0 px-2 pb-2 text-xs text-danger">{disclosureError}</p> : null}
			<div className="flex min-h-0 flex-1 items-stretch gap-1">
				<nav aria-label="Model providers" className="scrollbar-hover-reveal flex shrink-0 flex-col items-center overflow-y-auto overscroll-contain">
					{groups.filter(modelGroupHasOwnIcon).map(group => <button
						key={group.id}
						type="button"
						aria-label={group.label}
						{...tooltip(group.label, { placement: "right" })}
						className="enabled:cursor-pointer flex size-8 shrink-0 items-center justify-center rounded-lg text-fg/muted hover:bg-fg/6 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
						onClick={() => scrollToGroup(group.id)}
					>
						<ModelGroupIcon group={group} size={18} />
					</button>)}
				</nav>
				<div ref={scroll} className="scrollbar-hover-reveal min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
					{groups.map(group => <Disclosure key={group.id}
						data-model-group={group.id}
						role="group" aria-label={group.label}
						className="pb-1"
						summaryClassName="pl-2 pr-1"
						defaultOpen={true}
						open={canPersistDisclosures ? disclosureOpen.get(group.id) ?? true : undefined}
						onToggle={canPersistDisclosures ? event => {
							const open = event.currentTarget.open;
							if (open !== (disclosureOpen.get(group.id) ?? true)) toggleDisclosure(group.id, open);
						} : undefined}
						summary={<DividerHeading className="py-1">{group.label}</DividerHeading>}
					>
						{group.models.length ? <div className="grid grid-cols-1 gap-px">
							{group.models.map(entry => renderModel(entry, group.kind !== "provider"))}
						</div> : group.harness && loadingByHarness[group.harness] ? <p role="status" className="m-0 text-xs text-fg/muted">Loading models...</p>
							: group.harness && errorByHarness[group.harness] ? <p role="alert" className="m-0 text-xs text-danger">{errorByHarness[group.harness]}</p>
								: <p className="m-0 text-xs text-fg/muted">No models here yet.</p>}
					</Disclosure>)}
				</div>
			</div>
		</div>
	);
}
