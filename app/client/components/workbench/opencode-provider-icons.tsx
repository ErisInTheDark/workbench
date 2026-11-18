/*
 * Exports:
 * - OPENCODE_PROVIDER_ICONS: brand glyphs of providers reached through OpenCode, keyed by OpenCode provider id.
 * - default QuotaSourceIcon: the glyph of a quota source: its provider's own when OpenCode reaches it, else its harness's.
 */
"use client";

import type { ComponentType } from "react";
import type { WorkbenchHarness } from "workbench-shared/types";
import { CommandCodeIcon, HarnessIcon, OpenCodeIcon, SyntheticIcon, type IconProps } from "./workbench-icons";

/** OpenCode names each provider by id, and each provider's quota by the same id, so one key serves both. */
export const OPENCODE_PROVIDER_ICONS: Readonly<Record<string, ComponentType<IconProps>>> = {
  commandcode: CommandCodeIcon,
  "opencode-go": OpenCodeIcon,
  synthetic: SyntheticIcon,
};

export default function QuotaSourceIcon({ harness, limitId, ...props }: IconProps & { harness: WorkbenchHarness; limitId: string | null }) {
  const Provider = harness === "opencode" && limitId ? OPENCODE_PROVIDER_ICONS[limitId] : undefined;
  return Provider ? <Provider {...props} /> : <HarnessIcon harness={harness} {...props} />;
}
