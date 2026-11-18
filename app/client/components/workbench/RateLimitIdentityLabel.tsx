/*
 * Exports:
 * - default RateLimitIdentityLabel: a quota source's glyph beside its name, with the harness that reaches it dimmed and
 *   an optional detail line under the name, as the stats limit cards and the composer's limits both name it.
 */
"use client";

import type { ReactNode } from "react";
import type { WorkbenchHarness } from "workbench-shared/types";
import { formatRateLimitIdentity } from "../../workbench/rate-limit-display";
import QuotaSourceIcon from "./opencode-provider-icons";

export default function RateLimitIdentityLabel({ detail = null, harness, limitId, limitName }: {
  /** A line under the name, such as the machines that report the source. */
  detail?: ReactNode;
  harness: WorkbenchHarness;
  limitId: string;
  limitName: string | null;
}) {
  const { name, via } = formatRateLimitIdentity(harness, limitId, limitName);
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <QuotaSourceIcon className="shrink-0" harness={harness} limitId={limitId} size={16} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{name}{via ? <span className="font-normal text-fg/muted"> ({via})</span> : null}</span>
        {detail}
      </span>
    </span>
  );
}
