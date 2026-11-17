/*
 * Exports:
 * - WorkbenchRateLimitWindowSchema/WorkbenchRateLimitWindow: quota usage and reset time.
 * - WorkbenchRateLimitSnapshotSchema/WorkbenchRateLimitSnapshot: account display facts.
 * - WorkbenchAccountIdentitySchema/WorkbenchAccountIdentity: which signed-in account a limits read belongs to.
 * - WorkbenchAccountLimitsSchema/WorkbenchAccountLimits: default and named quota snapshots with their accounts; which
 *   snapshot a model spends; whether a snapshot shows a usage cap.
 * - WorkbenchSelectedRateLimits: one selected snapshot, its limit id and its account.
 */
import { z } from "workbench-shared/schema";

export const WorkbenchRateLimitWindowSchema = z.object({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullable(),
  resetsAt: z.number().nullable(),
  /** Names a window whose length varies, such as a billing month; otherwise the duration names it. */
  label: z.string().min(1).max(40).nullable().optional(),
});
export type WorkbenchRateLimitWindow = z.infer<typeof WorkbenchRateLimitWindowSchema>;

export const WorkbenchRateLimitSnapshotSchema = z.object({
  limitId: z.string().nullable(),
  limitName: z.string().nullable(),
  primary: WorkbenchRateLimitWindowSchema.nullable(),
  secondary: WorkbenchRateLimitWindowSchema.nullable(),
  tertiary: WorkbenchRateLimitWindowSchema.nullable().optional(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: z.string().nullable() }).nullable(),
  individualLimit: z.object({
    limit: z.string(), used: z.string(), remainingPercent: z.number(), resetsAt: z.number(),
  }).nullable().default(null),
  spendControlReached: z.boolean().nullable().default(null),
  planType: z.string().nullable(),
  rateLimitReachedType: z.string().nullable().default(null),
  /** The last good read, shown after a later refresh of this source failed. */
  stale: z.boolean().optional(),
});
export type WorkbenchRateLimitSnapshot = z.infer<typeof WorkbenchRateLimitSnapshotSchema>;

/** Which account the limits belong to: a one-way fingerprint that tells accounts apart, and an optional private display label. */
export const WorkbenchAccountIdentitySchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{16,64}$/u),
  label: z.string().min(1).max(320).nullable(),
});
export type WorkbenchAccountIdentity = z.infer<typeof WorkbenchAccountIdentitySchema>;

export const WorkbenchAccountLimitsSchema = z.object({
  preferredLimitId: z.string().nullable().default(null),
  rateLimits: WorkbenchRateLimitSnapshotSchema,
  rateLimitsByLimitId: z.record(z.string(), WorkbenchRateLimitSnapshotSchema).nullable(),
  /** Absent or null when the provider cannot say which account is signed in. */
  identity: WorkbenchAccountIdentitySchema.nullish(),
  /** Accounts of named snapshots read from separate sources; a missing entry falls back to `identity`. */
  identitiesByLimitId: z.record(z.string(), WorkbenchAccountIdentitySchema).nullish(),
  /**
   * Set when quota depends on the model: maps the provider segment of a `provider/model` id to the named snapshot
   * that model spends. Models of unlisted providers spend no reported quota.
   */
  limitIdByModelProvider: z.record(z.string(), z.string()).nullish(),
});
export type WorkbenchAccountLimits = z.infer<typeof WorkbenchAccountLimitsSchema>;

export interface WorkbenchSelectedRateLimits {
  limitId: string | null;
  rateLimits: WorkbenchRateLimitSnapshot;
  identity: WorkbenchAccountIdentity | null;
}

function modelProvider(model: string | null | undefined) {
  const separator = model?.indexOf("/") ?? -1;
  return separator > 0 ? model!.slice(0, separator) : null;
}

export const WorkbenchAccountLimits = {
  /** The provider segment of a `provider/model` id, which names the quota that model spends; null without one. */
  modelProvider,

  /**
   * The snapshot a turn on `model` spends. Model-dependent limits answer only for mapped providers; others keep the
   * preferred snapshot, then the default's named copy, then any named one, then the default.
   */
  select(limits: WorkbenchAccountLimits, { model }: { model?: string | null } = {}): WorkbenchSelectedRateLimits | null {
    const byId = limits.rateLimitsByLimitId ?? {};
    const named = (limitId: string | null | undefined) => {
      if (!limitId) return null;
      const rateLimits = byId[limitId] ?? (limits.rateLimits.limitId === limitId ? limits.rateLimits : null);
      return rateLimits ? {
        limitId, rateLimits,
        identity: limits.identitiesByLimitId?.[limitId] ?? limits.identity ?? null,
      } : null;
    };
    if (limits.limitIdByModelProvider) {
      const provider = modelProvider(model);
      return provider ? named(limits.limitIdByModelProvider[provider]) : null;
    }
    const legacy = { limitId: limits.rateLimits.limitId, rateLimits: limits.rateLimits, identity: limits.identity ?? null };
    if (!limits.preferredLimitId) return legacy;
    return named(limits.preferredLimitId) ?? named(limits.rateLimits.limitId) ?? named(Object.keys(byId)[0]) ?? legacy;
  },

  /** Null below the cap. At it, when quota returns in ms: the latest exhausted window's reset, or null when none says. */
  usageCap({ rateLimits }: Pick<WorkbenchAccountLimits, "rateLimits">): { resumeAt: number | null } | null {
    const exhausted = [rateLimits.primary, rateLimits.secondary, rateLimits.tertiary]
      .filter((window): window is WorkbenchRateLimitWindow => Boolean(window && window.usedPercent >= 100));
    if (!exhausted.length && !rateLimits.rateLimitReachedType) return null;
    const resets = exhausted.flatMap(window => window.resetsAt === null ? [] : [window.resetsAt * 1_000]);
    return { resumeAt: resets.length ? Math.max(...resets) : null };
  },
};
