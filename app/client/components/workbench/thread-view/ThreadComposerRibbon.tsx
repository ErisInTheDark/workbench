/*
 * Exports:
 * - default ThreadComposerRibbon: flush profile and grouped model controls plus direct Custom profile sliders, swiping sideways
 *   with faded edges when they overflow.
 */
"use client";

import type { ReactNode } from "react";
import { contextWindowFloor } from "workbench-shared/workbench/thread/thread-profile";
import { ZapIcon } from "../workbench-icons";
import PressDragSlider from "../../ui/PressDragSlider";
import { sliderAccentColour, sliderSpectrumColour } from "../../ui/slider-colours";
import { formatProfileContext } from "./composer-profile-label";
import { FastModeTooltip } from "./ThreadProfileEditor";
import { tooltip } from "../../ui/tooltip-attributes";
import TooltipWarmSection from "../../ui/TooltipWarmSection";

export default function ThreadComposerRibbon({
  agentControl,
  currentReasoningEffort,
  isFastModeEnabled,
  modelControl,
  modelId,
  onFastModeToggle,
  onReasoningEffortChange,
  supportedReasoningEfforts,
  context,
  onContextChange,
  profileControl,
  selectedProfileLabel = null,
  targetControl,
  showsFastModeControl,
  showsProfileControl = true,
  showsReasoningEffortControl,
}: {
  agentControl: ReactNode;
  currentReasoningEffort: string | null;
  isFastModeEnabled: boolean;
  modelControl: ReactNode;
  modelId: string | null;
  onFastModeToggle: () => void;
  onReasoningEffortChange: (effort: string) => void;
  supportedReasoningEfforts: string[];
  context: { value: number; defaultTokens: number; minimumTokens?: number; maximumTokens: number } | null;
  onContextChange: (tokens: number) => void;
  profileControl?: ReactNode;
  selectedProfileLabel?: string | null;
  targetControl?: ReactNode;
  showsFastModeControl: boolean;
  showsProfileControl?: boolean;
  showsReasoningEffortControl: boolean;
}) {
  return (
    <TooltipWarmSection className="inline-flex min-w-0 max-w-full items-center overflow-x-auto scroll-edge-fade-x whitespace-nowrap text-[0.78em] font-medium text-text *:shrink-0 [&>button]:touch-pan-x [&>span[aria-hidden]]:h-4">
      {targetControl ? <>{targetControl}<span className="w-px bg-[color-mix(in_srgb,var(--text)_10%,transparent)]" aria-hidden="true" /></> : null}
      {showsProfileControl && profileControl ? <>{profileControl}
      {!selectedProfileLabel ? <span className="w-px bg-[color-mix(in_srgb,var(--text)_10%,transparent)]" aria-hidden="true" /> : null}</> : null}
      {!selectedProfileLabel ? <>
      {modelControl}
      {context ? <>
        <span className="w-px bg-[color-mix(in_srgb,var(--text)_10%,transparent)]" aria-hidden="true" />
        <PressDragSlider key={`${modelId}:context`} label="Context window" min={contextWindowFloor(context)} max={context.maximumTokens} step={1000} value={context.value} format={formatProfileContext} colour={sliderSpectrumColour} onChange={onContextChange} />
      </> : null}
      {showsReasoningEffortControl && supportedReasoningEfforts.length ? (
        <>
          <span className="w-px bg-[color-mix(in_srgb,var(--text)_10%,transparent)]" aria-hidden="true" />
          <PressDragSlider key={`${modelId}:effort`} label="Reasoning effort" min={0} max={supportedReasoningEfforts.length - 1} step={1} value={Math.max(0, supportedReasoningEfforts.indexOf(currentReasoningEffort ?? ""))} valueText={currentReasoningEffort ?? "Default"} format={(index) => supportedReasoningEfforts[index] ?? ""} colour={sliderAccentColour} onChange={(index) => onReasoningEffortChange(supportedReasoningEfforts[index])} />
        </>
      ) : null}
      {showsFastModeControl ? (
        <>
          <span className="w-px bg-[color-mix(in_srgb,var(--text)_10%,transparent)]" aria-hidden="true" />
          <button
            type="button"
            aria-label={isFastModeEnabled ? "Turn fast mode off" : "Turn fast mode on"}
            aria-pressed={isFastModeEnabled}
            className="enabled:cursor-pointer relative isolate inline-flex shrink-0 items-center justify-center bg-transparent px-2.5 py-2 text-text transition before:pointer-events-none before:absolute before:inset-1 before:-z-10 before:rounded-lg before:transition-colors before:content-[''] enabled:hover:before:bg-fg/6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-soft"
            {...tooltip(<FastModeTooltip on={isFastModeEnabled} />)}
            onClick={onFastModeToggle}
          >
            <ZapIcon size={18} className={isFastModeEnabled ? "fill-current" : undefined} />
          </button>
        </>
      ) : null}
      <span className="w-px bg-[color-mix(in_srgb,var(--text)_10%,transparent)]" aria-hidden="true" />
      {agentControl}
      </> : null}
    </TooltipWarmSection>
  );
}
