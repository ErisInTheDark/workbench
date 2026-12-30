/*
 * Exports:
 * - WorkbenchRateLimitWindowSchema/WorkbenchRateLimitWindow: one keyed, provider-labelled quota window: use, reset or
 *   next refill, how it refills, which models spend it, the wider window it sits within and whether it is extra usage;
 *   whether a model spends it and how much of that wider window it may still take.
 * - WorkbenchRateLimitSnapshotSchema/WorkbenchRateLimitSnapshot: one quota source's windows, extra credits, whether
 *   extra usage carries turns past exhausted windows, and cap.
 * - WorkbenchAccountIdentitySchema/WorkbenchAccountIdentity: which signed-in account a limits read belongs to.
 * - WorkbenchAccountLimitsSchema/WorkbenchAccountLimits: every quota source with its account; which source a model
 *   spends; whether a source caps a model's turns.
 * - WorkbenchSelectedRateLimits: one selected source, its limit id and its account.
 */
import { z } from "workbench-shared/schema";

export const WorkbenchRateLimitWindowSchema = z.object({
  /** Stable within its source across reads, so history follows the window: "5h", "weekly", "monthly", "extra". */
  key: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  usedPercent: z.number().min(0).max(100),
  durationMins: z.number().positive().nullable(),
  /** Epoch ms: the reset, or for a refilling window its next refill. */
  resetsAt: z.number().int().nonnegative().nullable(),
  /** Used quota returns `percent` at a time every `everyMins` instead of all at once at the reset. */
  refill: z.object({
    percent: z.number().positive().max(100),
    everyMins: z.number().positive(),
  }).nullable().default(null),
  /** The models that spend this window, as the provider names them ("Fable"); absent when every model does. */
  models: z.string().min(1).max(40).nullish(),
  /** Its use also spends the window keyed `key`, and its whole allowance is `percent` of that window's. */
  within: z.object({
    key: z.string().min(1).max(40),
    percent: z.number().positive().max(100),
  }).nullish(),
  /** Paid usage turns spend only once included windows run out, so it never caps turns by itself. */
  extra: z.boolean().optional(),
});
export type WorkbenchRateLimitWindow = z.infer<typeof WorkbenchRateLimitWindowSchema>;

export const WorkbenchRateLimitWindow = {
  /** Whether a turn on `model` spends the window; an unknown model is taken to. */
  spentBy(window: Pick<WorkbenchRateLimitWindow, "models">, model: string | null | undefined) {
    return !window.models || !model || model.toLowerCase().includes(window.models.toLowerCase());
  },

  /**
   * How much of `wider` the allowance `inner` may still take, in `wider`'s percent: what `inner` has left at its share
   * of `wider`, never more than `wider` has left.
   */
  openShare(inner: Pick<WorkbenchRateLimitWindow, "usedPercent" | "within">, wider: Pick<WorkbenchRateLimitWindow, "usedPercent">) {
    const own = Math.max(0, 100 - inner.usedPercent) * (inner.within?.percent ?? 100) / 100;
    return Math.min(own, Math.max(0, 100 - wider.usedPercent));
  },
};

export const WorkbenchRateLimitSnapshotSchema = z.object({
  limitId: z.string().min(1),
  limitName: z.string().min(1).max(80).nullable(),
  windows: z.array(WorkbenchRateLimitWindowSchema).max(8),
  /** Purchased balance in the provider's own units, kept apart from included quota. */
  extraCredits: z.number().nonnegative().nullable().default(null),
  /** Turns go on, billed as extra usage, once included windows run out. */
  extraUsage: z.boolean().default(false),
  /** The provider says turns are refused now, whatever the windows show. */
  capped: z.boolean().default(false),
  /** The last good read, shown after a later refresh of this source failed. */
  stale: z.boolean().default(false),
});
export type WorkbenchRateLimitSnapshot = z.infer<typeof WorkbenchRateLimitSnapshotSchema>;

/** Which account the limits belong to: a one-way fingerprint that tells accounts apart, and an optional private display label. */
export const WorkbenchAccountIdentitySchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{16,64}$/u),
  label: z.string().min(1).max(320).nullable(),
});
export type WorkbenchAccountIdentity = z.infer<typeof WorkbenchAccountIdentitySchema>;

export const WorkbenchAccountLimitsSchema = z.object({
  /** Every source read, each with the account that read it; null when the provider cannot say who is signed in. */
  sources: z.array(z.object({
    rateLimits: WorkbenchRateLimitSnapshotSchema,
    identity: WorkbenchAccountIdentitySchema.nullable(),
  })).max(16),
  /** The source turns spend when nothing names one; null means the first. */
  preferredLimitId: z.string().nullable().default(null),
  /**
   * Set when quota depends on the model: maps the provider segment of a `provider/model` id to the source that model
   * spends. Models of unlisted providers spend no reported quota.
   */
  limitIdByModelProvider: z.record(z.string(), z.string()).nullable().default(null),
});
export type WorkbenchAccountLimits = z.infer<typeof WorkbenchAccountLimitsSchema>;

export interface WorkbenchSelectedRateLimits {
  limitId: string;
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

  /** The source a turn on `model` spends: by model provider when limits depend on it, else the preferred, else the first. */
  select(limits: WorkbenchAccountLimits, { model }: { model?: string | null } = {}): WorkbenchSelectedRateLimits | null {
    const named = (limitId: string | null | undefined) => {
      const source = limitId ? limits.sources.find(({ rateLimits }) => rateLimits.limitId === limitId) : undefined;
      return source ? { limitId: source.rateLimits.limitId, rateLimits: source.rateLimits, identity: source.identity } : null;
    };
    if (limits.limitIdByModelProvider) {
      const provider = modelProvider(model);
      return provider ? named(limits.limitIdByModelProvider[provider]) : null;
    }
    return named(limits.preferredLimitId) ?? named(limits.sources[0]?.rateLimits.limitId);
  },

  /**
   * Null below the cap for a turn on `model`, which only the included windows that model spends decide, and never while
   * extra usage carries turns past them. At it, when quota returns in ms: the latest exhausted window's reset (a
   * refilling window's next refill), or null when none says.
   */
  usageCap(
    { rateLimits }: Pick<WorkbenchSelectedRateLimits, "rateLimits">, { model }: { model?: string | null } = {},
  ): { resumeAt: number | null } | null {
    const exhausted = rateLimits.windows.filter(window =>
      !window.extra && window.usedPercent >= 100 && WorkbenchRateLimitWindow.spentBy(window, model));
    if (!rateLimits.capped && (!exhausted.length || rateLimits.extraUsage)) return null;
    const resets = exhausted.flatMap(window => window.resetsAt === null ? [] : [window.resetsAt]);
    return { resumeAt: resets.length ? Math.max(...resets) : null };
  },
};
