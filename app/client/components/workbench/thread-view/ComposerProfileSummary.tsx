/*
 * Exports:
 * - default ComposerProfileSummary: one muted line saying what a profile runs: its agent, model, effort, context cap and
 *   the provider the model runs through.
 */
"use client";

import type { WorkbenchComposerSettings } from "workbench-shared/types";
import { ModelProviderIcon, modelProviderLabel } from "../opencode-providers";
import { ZapIcon } from "../workbench-icons";
import { formatProfileContext } from "./composer-profile-label";

export default function ComposerProfileSummary({ agent, className = "", model, settings }: {
  /** The agent's display name. */
  agent: string;
  className?: string;
  /** The model's display name. */
  model: string;
  settings: Pick<WorkbenchComposerSettings, "harness" | "model" | "reasoningEffort" | "serviceTier" | "contextWindowTokens">;
}) {
  return <span className={`block w-full truncate text-xs leading-snug text-fg/muted ${className}`}>
    <span className="font-semibold">{agent}</span> via {settings.serviceTier === "fast"
      ? <><ZapIcon className="inline align-[-0.1em]" size={12} /><span className="sr-only">fast</span>{" "}</> : null}
    <span className="font-semibold">{model}</span>
    {settings.reasoningEffort ? <> <span className="font-semibold capitalize">{settings.reasoningEffort}</span></> : null}
    {settings.contextWindowTokens ? <> <span className="font-semibold tabular-nums">{formatProfileContext(settings.contextWindowTokens)}</span></> : null}
    {" "}via <span className="inline-flex items-baseline gap-0.5 align-baseline font-semibold">
      <ModelProviderIcon className="shrink-0 self-center" harness={settings.harness} modelId={settings.model} size={16} />
      <span>{modelProviderLabel(settings.harness, settings.model)}</span>
    </span>
  </span>;
}
