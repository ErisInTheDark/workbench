/*
 * Exports:
 * - modelGroupHasOwnIcon: whether a model group's glyph tells it apart, so section navigation can list it.
 * - default ModelGroupIcon: a model group's glyph: favourites, recent, or its provider's.
 */
"use client";

import QuotaSourceIcon, { OPENCODE_PROVIDERS } from "./opencode-providers";
import { ClockIcon, StarIcon, type IconProps } from "./workbench-icons";
import type { WorkbenchModelGroup } from "./workbench-model-groups";

/** OpenCode providers without a glyph of their own would all repeat OpenCode's. */
export function modelGroupHasOwnIcon(group: WorkbenchModelGroup) {
  return !group.providerId || group.providerId === "opencode" || Boolean(OPENCODE_PROVIDERS[group.providerId]?.Icon);
}

export default function ModelGroupIcon({ group, ...props }: IconProps & { group: WorkbenchModelGroup }) {
  if (group.kind === "favourites") return <StarIcon {...props} />;
  if (group.kind === "recent" || !group.harness) return <ClockIcon {...props} />;
  return <QuotaSourceIcon harness={group.harness} limitId={group.providerId ?? null} {...props} />;
}
