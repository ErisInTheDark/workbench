/*
 * Exports:
 * - default ThreadRateLimits: render composer controls, provider, the quota's source, windows, extra credits, staleness
 *   and trailing status.
 */
"use client";

import type { ReactNode } from "react";

import type { WorkbenchRateLimitSnapshot as RateLimitSnapshot } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchRateLimitWindow as RateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchHarness } from "workbench-shared/types";
import {
  formatRateLimitCredits,
  formatRateLimitResetTime,
  formatRateLimitSource,
  formatRateLimitWindowLabel,
} from "../../../workbench/rate-limit-display";
import ThreadHarnessControl from "./ThreadHarnessControl";

function formatUsedPercent (value: number) {
  return `${Math.round(value)}%`;
}

function RateLimitWindowText ({
  fallback,
  window,
}: {
  fallback: string;
  window: RateLimitWindow;
}) {
  return (
    <span className="inline-flex items-baseline gap-2 whitespace-nowrap">
      <span className="font-semibold text-text">{formatRateLimitWindowLabel(window.windowDurationMins, fallback, window.label)}</span>
      <span>{formatUsedPercent(100 - window.usedPercent)}</span>
      {/* An untouched window has not started, so its reset is meaningless. */}
      {window.usedPercent > 0 ? (
        <span>{formatRateLimitResetTime(window.resetsAt === null ? null : window.resetsAt * 1_000)}</span>
      ) : null}
    </span>
  );
}

export default function ThreadRateLimits ({
  harness,
  leadingContent = null,
  rateLimits,
  showsHarnessControl = true,
  trailingContent = null,
}: {
  harness: WorkbenchHarness;
  leadingContent?: ReactNode;
  rateLimits: RateLimitSnapshot | null;
  showsHarnessControl?: boolean;
  trailingContent?: ReactNode;
}) {
  if (!leadingContent && !trailingContent && !rateLimits?.primary && !rateLimits?.secondary && !rateLimits?.tertiary && !rateLimits?.limitName) {
    return null;
  }

  const harnessControl = showsHarnessControl ? <ThreadHarnessControl harness={harness} /> : null;
  const leadingControl = showsHarnessControl ? leadingContent : null;
  const source = rateLimits ? formatRateLimitSource(harness, rateLimits.limitId, rateLimits.limitName) : null;
  const credits = formatRateLimitCredits(rateLimits?.credits ?? null);

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1 text-[0.78em] leading-[1.6] text-fg/muted">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {leadingControl}
        <div className="flex justify-center">{harnessControl}</div>
        {source ? <span className="whitespace-nowrap">{source}</span> : null}
        {(rateLimits?.primary || rateLimits?.secondary || rateLimits?.tertiary || credits) ? (
          <p className={`mb-0 flex flex-wrap gap-x-5 gap-y-1 ${rateLimits?.stale ? "opacity-60" : ""}`}>
            {rateLimits?.primary ? (
              <RateLimitWindowText fallback="Primary" window={rateLimits.primary} />
            ) : null}
            {rateLimits?.secondary ? (
              <RateLimitWindowText fallback="Secondary" window={rateLimits.secondary} />
            ) : null}
            {rateLimits?.tertiary ? (
              <RateLimitWindowText fallback="Tertiary" window={rateLimits.tertiary} />
            ) : null}
            {credits ? <span className="whitespace-nowrap">{credits}</span> : null}
            {rateLimits?.stale ? <span className="whitespace-nowrap">Stale</span> : null}
          </p>
        ) : null}
      </div>
      {trailingContent}
    </div>
  );
}
