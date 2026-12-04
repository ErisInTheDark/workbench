/*
 * Exports:
 * - default ModelLabel: a model shown by the glyph of the provider it runs through and its name, optionally naming
 *   that provider too.
 */
"use client";

import type { WorkbenchHarness } from "workbench-shared/types";
import { ModelProviderIcon, modelProviderLabel } from "./opencode-providers";
import type { IconProps } from "./workbench-icons";

export default function ModelLabel({ className = "", harness, modelId, name, showProvider = false, size = 16 }: {
  className?: string;
  harness: WorkbenchHarness;
  modelId: string;
  /** The model's display name. */
  name: string;
  /** Name the provider after the model, where the same model name can come from several. */
  showProvider?: boolean;
  size?: IconProps["size"];
}) {
  return <span className={`inline-flex min-w-0 items-center gap-1.5 ${className}`}>
    <ModelProviderIcon harness={harness} modelId={modelId} size={size} className="shrink-0" />
    <span className="truncate">{name}</span>
    {showProvider ? <span className="shrink-0 text-[0.9em] font-normal text-fg/muted">{modelProviderLabel(harness, modelId)}</span> : null}
  </span>;
}
