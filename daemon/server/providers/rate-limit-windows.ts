/*
 * Exports:
 * - RATE_LIMIT_WINDOWS: the standard quota windows providers share, so every source keys and labels them alike.
 * - rateLimitWindow: build one window of a standard or named kind from a provider reading.
 * - rateLimitWindowKind: the standard kind a window of some duration is, else a kind named by that duration.
 */
import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";

interface WindowKind {
  key: string;
  label: string;
  durationMins: number | null;
}

export const RATE_LIMIT_WINDOWS = {
  fiveHour: { key: "5h", label: "5h", durationMins: 300 },
  weekly: { key: "weekly", label: "Weekly", durationMins: 10_080 },
  monthly: { key: "monthly", label: "Monthly", durationMins: 43_200 },
} as const satisfies Record<string, WindowKind>;

const DAY_MINS = 24 * 60;

/** Windows of an unfamiliar length are keyed and labelled by it, so they still follow their own history. */
export function rateLimitWindowKind(durationMins: number | null, fallback: string): WindowKind {
  const standard = Object.values(RATE_LIMIT_WINDOWS).find(kind => kind.durationMins === durationMins);
  if (standard) return standard;
  if (durationMins === null) return { key: fallback, label: fallback[0]!.toUpperCase() + fallback.slice(1), durationMins };
  const label = durationMins % DAY_MINS === 0 ? `${durationMins / DAY_MINS}d`
    : durationMins % 60 === 0 ? `${durationMins / 60}h` : `${durationMins}m`;
  return { key: `${durationMins}m`, label, durationMins };
}

export function rateLimitWindow(kind: WindowKind, reading: {
  usedPercent: number;
  /** Epoch ms. */
  resetsAt: number | null;
  /** Overrides the kind's length, such as a billing month's real length. */
  durationMins?: number | null;
  refill?: WorkbenchRateLimitWindow["refill"];
}): WorkbenchRateLimitWindow {
  return {
    key: kind.key,
    label: kind.label,
    usedPercent: Math.min(100, Math.max(0, reading.usedPercent)),
    durationMins: reading.durationMins === undefined ? kind.durationMins : reading.durationMins,
    resetsAt: reading.resetsAt === null ? null : Math.max(0, Math.round(reading.resetsAt)),
    refill: reading.refill ?? null,
  };
}
