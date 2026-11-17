/*
 * Exports:
 * - COMMAND_CODE_BILLING_REQUEST_BUDGET_MS: abort budget for one billing request.
 * - CommandCodeBillingRequest/requestCommandCodeBilling: one bearer-authenticated billing GET, as a bounded outcome.
 * - CommandCodeAccount/readCommandCodeAccount: whoami's account and org scope.
 * - CommandCodeSubscription/readCommandCodeSubscription: the plan-bearing subscription and its billing period.
 * - CommandCodeUsage/readCommandCodeUsage: credits and summary facts for the current billing period.
 * - commandCodeQuota: combine one read's facts, keeping the previous value of every fact this read could not refresh.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type { CommandCodeQuota } from "../../opencode-workbench-rpc";

const BILLING_ORIGIN = "https://api.commandcode.ai";
/** The billing API often answers a request in 8-18 seconds. */
export const COMMAND_CODE_BILLING_REQUEST_BUDGET_MS = 25_000;
/** A real millisecond epoch is past 2001; smaller positive numbers are seconds. */
const EPOCH_MS_FLOOR = 1e12;
const PLAN_BEARING_STATUSES = new Set(["active", "trialing", "past_due"]);

export type CommandCodeBillingRequest =
  | { ok: true; body: unknown }
  | { ok: false; kind: "rejected" | "failed"; message: string };

/** Only the bearer header travels; failures never echo the key or the upstream body. */
export async function requestCommandCodeBilling(options: {
  token: string;
  path: string;
  query?: Record<string, string | null>;
  fetch?: typeof fetch;
  signal: AbortSignal;
}): Promise<CommandCodeBillingRequest> {
  const url = new URL(options.path, BILLING_ORIGIN);
  for (const [key, value] of Object.entries(options.query ?? {})) if (value !== null) url.searchParams.set(key, value);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(COMMAND_CODE_BILLING_REQUEST_BUDGET_MS)]);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, { headers: { authorization: `Bearer ${options.token}` }, signal });
  } catch {
    return { ok: false, kind: "failed", message: "Command Code billing request failed." };
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false, kind: "rejected",
      message: response.status === 401
        ? "Command Code rejected its API key."
        : "Command Code billing is unavailable for this account or plan.",
    };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, kind: "failed", message: `Command Code billing request failed (${response.status}).` };
  }
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false, kind: "failed", message: "Command Code returned unreadable billing data." };
  }
}

const epochSchema = z.union([z.number(), z.string()]);

function epochMs(value: z.infer<typeof epochSchema> | undefined) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value < EPOCH_MS_FLOOR ? value * 1_000 : value);
  }
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) || parsed <= 0 ? null : parsed;
}

const whoamiSchema = z.object({
  success: z.boolean().optional(),
  user: z.object({ id: z.string().min(1).optional(), userName: z.string().min(1).optional() }).optional(),
  org: z.object({ id: z.string().min(1).optional(), name: z.string().min(1).optional() }).nullable().optional(),
});

export interface CommandCodeAccount {
  /** Stable private identity: the user and org the key belongs to. */
  identity: string | null;
  orgId: string | null;
  label: string | null;
}

export function readCommandCodeAccount(body: unknown): CommandCodeAccount | null {
  const parsed = conformToZodSchema(whoamiSchema, body);
  if (!parsed.success || parsed.data.success === false) return null;
  const { user, org } = parsed.data;
  const orgId = org?.id ?? null;
  return {
    identity: user?.id ? `${user.id}\0${orgId ?? ""}` : null,
    orgId,
    label: (user?.userName ?? org?.name)?.slice(0, 320) ?? null,
  };
}

const subscriptionSchema = z.object({
  data: z.object({
    status: z.string().optional(),
    planId: z.string().min(1).optional(),
    currentPeriodStart: epochSchema.optional(),
    currentPeriodEnd: epochSchema.optional(),
  }).nullable().optional(),
});

export interface CommandCodeSubscription {
  /** Null unless the subscription still bears its plan (active, trialing or past due). */
  plan: string | null;
  /** The period start, verbatim, that pins the usage summary to this billing period. */
  since: string | null;
  periodEnd: number | null;
}

/** Null when the response carries no subscription record. */
export function readCommandCodeSubscription(body: unknown): CommandCodeSubscription | null {
  const parsed = conformToZodSchema(subscriptionSchema, body);
  const data = parsed.success ? parsed.data.data : null;
  if (!data) return null;
  const bearing = data.status !== undefined && PLAN_BEARING_STATUSES.has(data.status.toLowerCase());
  const since = data.currentPeriodStart;
  return {
    plan: bearing && data.planId ? data.planId.trim().toLowerCase().replace(/^individual-/u, "").slice(0, 80) || null : null,
    since: since === undefined || since === "" ? null : String(since),
    periodEnd: epochMs(data.currentPeriodEnd),
  };
}

const windowSchema = z.object({
  used: z.number().finite(),
  cap: z.number().finite().optional(),
  resetAt: epochSchema.optional(),
});
const creditsSchema = z.object({
  success: z.boolean().optional(),
  windowLimits: z.object({
    limited: z.boolean().optional(),
    fiveHour: windowSchema.optional(),
    weekly: windowSchema.optional(),
  }).optional(),
  credits: z.object({
    monthlyCredits: z.number().finite().optional(),
    purchasedCredits: z.number().finite().optional(),
  }).optional(),
});
const summarySchema = z.object({
  success: z.boolean().optional(),
  totalMonthlyCredits: z.number().finite().optional(),
});

type Window = NonNullable<CommandCodeQuota["fiveHour"]>;

/** Facts one read refreshed; `undefined` means this read could not say, `null` that upstream says there is none. */
export interface CommandCodeUsage {
  limited?: boolean;
  fiveHour?: Window | null;
  weekly?: Window | null;
  monthlyRemaining?: number;
  monthlySpent?: number;
  purchasedCredits?: number;
}

function usageWindow(window: z.infer<typeof windowSchema> | undefined): Window | null {
  // A missing or non-positive cap is an unknown window, never 0% used.
  if (!window || window.cap === undefined || window.cap <= 0) return null;
  return {
    usedPercent: Math.min(100, Math.max(0, 100 * window.used / window.cap)),
    resetsAt: epochMs(window.resetAt),
  };
}

export function readCommandCodeUsage(credits: unknown, summary: unknown): CommandCodeUsage {
  const usage: CommandCodeUsage = {};
  const parsedCredits = credits === undefined ? null : conformToZodSchema(creditsSchema, credits);
  if (parsedCredits?.success && parsedCredits.data.success !== false) {
    const { windowLimits, credits: balance } = parsedCredits.data;
    if (windowLimits) {
      if (windowLimits.limited !== undefined) usage.limited = windowLimits.limited;
      usage.fiveHour = usageWindow(windowLimits.fiveHour);
      usage.weekly = usageWindow(windowLimits.weekly);
    }
    if (balance?.monthlyCredits !== undefined) usage.monthlyRemaining = Math.max(0, balance.monthlyCredits);
    if (balance?.purchasedCredits !== undefined) usage.purchasedCredits = Math.max(0, balance.purchasedCredits);
  }
  const parsedSummary = summary === undefined ? null : conformToZodSchema(summarySchema, summary);
  if (parsedSummary?.success && parsedSummary.data.success !== false && parsedSummary.data.totalMonthlyCredits !== undefined) {
    usage.monthlySpent = Math.max(0, parsedSummary.data.totalMonthlyCredits);
  }
  return usage;
}

/**
 * One read's quota. Facts this read could not refresh keep `previous` (same account, same billing period); the
 * plan and renewal always follow the subscription, so a cancelled plan never lingers.
 */
export function commandCodeQuota(input: {
  accountFingerprint: string;
  accountLabel: string | null;
  observedAt: number;
  subscription: CommandCodeSubscription | null;
  usage: CommandCodeUsage;
  stale: boolean;
  previous: CommandCodeQuota | null;
}): CommandCodeQuota {
  const { usage, previous, subscription } = input;
  const limited = usage.limited ?? previous?.limited ?? null;
  const rolling = (fresh: Window | null | undefined, kept: Window | null | undefined) =>
    limited === false ? null : fresh !== undefined ? fresh : kept ?? null;
  const monthlyCap = usage.monthlyRemaining !== undefined && usage.monthlySpent !== undefined
    ? usage.monthlyRemaining + usage.monthlySpent : null;
  const renewsAt = subscription?.periodEnd ?? null;
  const startsAt = epochMs(subscription?.since ?? undefined);
  const period = { renewsAt, periodMins: renewsAt !== null && startsAt !== null && renewsAt > startsAt
    ? Math.round((renewsAt - startsAt) / 60_000) : null };
  return {
    accountFingerprint: input.accountFingerprint,
    accountLabel: input.accountLabel,
    observedAt: input.observedAt,
    stale: input.stale,
    plan: subscription?.plan ?? null,
    limited,
    fiveHour: rolling(usage.fiveHour, previous?.fiveHour),
    weekly: rolling(usage.weekly, previous?.weekly),
    monthly: monthlyCap !== null && monthlyCap > 0
      ? { usedPercent: Math.min(100, 100 * usage.monthlySpent! / monthlyCap), ...period }
      : previous?.monthly ? { ...previous.monthly, ...period } : null,
    purchasedCredits: usage.purchasedCredits ?? previous?.purchasedCredits ?? null,
  };
}
