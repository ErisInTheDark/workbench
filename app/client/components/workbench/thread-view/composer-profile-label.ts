/*
 * Exports:
 * - ComposerProfileDisplayParts: a profile's label text and whether its fast marker follows.
 * - getComposerProfileDisplayParts: a profile's custom or settings-based label, for displays that draw the fast marker as an icon.
 * - getComposerProfileDisplayLabel: the same label as plain text (accessible names, placeholders), without persisting fallback text.
 */
import type { WorkbenchComposerProfile } from "workbench-shared/types";
import { formatHarnessLabel } from "./harness-label";

type DisplayedProfile = Pick<WorkbenchComposerProfile, "name" | "agentPath" | "harness" | "model" | "reasoningEffort" | "serviceTier">;

export type ComposerProfileDisplayParts = { text: string; fast: boolean };

export function getComposerProfileDisplayParts(
  profile: DisplayedProfile,
  agentLabel?: string | null,
  modelLabel?: string | null,
): ComposerProfileDisplayParts {
  if (profile.name.trim()) return { text: profile.name.trim(), fast: false };
  const prefix = profile.agentPath ? `${agentLabel || profile.agentPath} on ` : "";
  const details = [modelLabel || profile.model, profile.reasoningEffort].filter(Boolean).join(" ");
  return { text: `${prefix}${formatHarnessLabel(profile.harness)}: ${details}`, fast: profile.serviceTier === "fast" };
}

export function getComposerProfileDisplayLabel(profile: DisplayedProfile, agentLabel?: string | null, modelLabel?: string | null) {
  const { text, fast } = getComposerProfileDisplayParts(profile, agentLabel, modelLabel);
  return fast ? `${text} fast` : text;
}
