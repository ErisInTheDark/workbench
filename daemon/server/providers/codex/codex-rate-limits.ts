/*
 * Exports:
 * - codexRateLimitSnapshot: one Codex wire rate-limit snapshot as Workbench windows, or null when it is unusable.
 * - codexAccountLimits: a Codex `account/rateLimits/read` response as Workbench sources, all read by one account.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type {
  WorkbenchAccountIdentity, WorkbenchAccountLimits, WorkbenchRateLimitSnapshot,
} from "workbench-shared/workbench/provider/provider-account";
import { rateLimitWindow, rateLimitWindowKind } from "../rate-limit-windows";

const DEFAULT_LIMIT_ID = "codex";

const wireWindow = z.object({
  usedPercent: z.number(),
  windowDurationMins: z.number().positive().nullable(),
  /** Epoch seconds. */
  resetsAt: z.number().nullable(),
}).nullable().catch(null);

const wireSnapshot = z.object({
  limitId: z.string().min(1).nullable().catch(null),
  limitName: z.string().min(1).max(80).nullable().catch(null),
  primary: wireWindow,
  secondary: wireWindow,
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: z.string().nullable() }).nullable().catch(null),
  rateLimitReachedType: z.string().nullable().catch(null),
});

const wireResponse = z.object({
  rateLimits: wireSnapshot,
  rateLimitsByLimitId: z.record(z.string(), wireSnapshot).nullable().catch(null),
});

function snapshotOf(wire: z.infer<typeof wireSnapshot>, fallbackLimitId: string): WorkbenchRateLimitSnapshot {
  const windows = ([["primary", wire.primary], ["secondary", wire.secondary]] as const).flatMap(([slot, window]) => window
    ? [rateLimitWindow(rateLimitWindowKind(window.windowDurationMins, slot), {
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt === null ? null : window.resetsAt * 1_000,
    })]
    : []);
  const balance = wire.credits?.hasCredits && !wire.credits.unlimited ? Number(wire.credits.balance) : Number.NaN;
  return {
    limitId: wire.limitId ?? fallbackLimitId,
    limitName: wire.limitName,
    windows,
    extraCredits: Number.isFinite(balance) && balance >= 0 ? balance : null,
    extraUsage: wire.credits !== null && (wire.credits.unlimited || wire.credits.hasCredits),
    capped: wire.rateLimitReachedType !== null,
    stale: false,
  };
}

export function codexRateLimitSnapshot(wire: unknown): WorkbenchRateLimitSnapshot | null {
  const conformed = conformToZodSchema(wireSnapshot, wire);
  return conformed.success ? snapshotOf(conformed.data, DEFAULT_LIMIT_ID) : null;
}

/** Codex mirrors its default bucket into the named ones; it joins them only when no named bucket carries it. */
export function codexAccountLimits(response: unknown, identity: WorkbenchAccountIdentity | null): WorkbenchAccountLimits {
  const conformed = conformToZodSchema(wireResponse, response);
  if (!conformed.success) throw new Error("Codex returned unreadable rate limits.");
  const named = Object.entries(conformed.data.rateLimitsByLimitId ?? {}).map(([limitId, wire]) => snapshotOf(wire, limitId));
  const fallback = snapshotOf(conformed.data.rateLimits, DEFAULT_LIMIT_ID);
  const snapshots = named.some(({ limitId }) => limitId === fallback.limitId) ? named : [fallback, ...named];
  return {
    sources: snapshots.map(rateLimits => ({ rateLimits, identity })),
    preferredLimitId: DEFAULT_LIMIT_ID,
    limitIdByModelProvider: null,
  };
}
