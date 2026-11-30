/*
 * Exports:
 * - OPENCODE_PROVIDERS: names and brand glyphs of providers reached through OpenCode, keyed by OpenCode provider id.
 * - openCodeProviderLabel: the name a provider's models are grouped under.
 * - default QuotaSourceIcon: the glyph of a quota source: its provider's own when OpenCode reaches it, else its harness's.
 */
"use client";

import type { ComponentType } from "react";
import type { WorkbenchHarness } from "workbench-shared/types";
import { CommandCodeIcon, HarnessIcon, OpenCodeIcon, OpenDesignIcon, SyntheticIcon, type IconProps } from "./workbench-icons";

/** OpenCode names each provider by id, and each provider's quota by the same id, so one key serves both. */
export const OPENCODE_PROVIDERS: Readonly<Record<string, { label: string; Icon?: ComponentType<IconProps> }>> = {
  commandcode: { label: "Command Code", Icon: CommandCodeIcon },
  opencode: { label: "OpenCode" },
  "opencode-go": { label: "OpenCode Go", Icon: OpenCodeIcon },
  "opencode-zen": { label: "OpenCode Zen" },
  "opendesign-go": { label: "OpenDesign Go", Icon: OpenDesignIcon },
  synthetic: { label: "Synthetic", Icon: SyntheticIcon },
};

export function openCodeProviderLabel(providerId: string) {
  return OPENCODE_PROVIDERS[providerId]?.label ?? `OpenCode / ${providerId}`;
}

export default function QuotaSourceIcon({ harness, limitId, ...props }: IconProps & { harness: WorkbenchHarness; limitId: string | null }) {
  const Provider = harness === "opencode" && limitId ? OPENCODE_PROVIDERS[limitId]?.Icon : undefined;
  return Provider ? <Provider {...props} /> : <HarnessIcon harness={harness} {...props} />;
}
