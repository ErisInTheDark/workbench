/*
 * Exports:
 * - SubscriptionPlanValue: what one plan period cost for one model and the API-priced usage it bought.
 * - SubscriptionPlan: one plan's per-model values and the value unlisted models borrow, if any.
 * - SUBSCRIPTION_PLANS: plans by billing source: subscription harnesses and namespaced subscription routes.
 * - subscriptionPlanFor: the plan a usage fact bills through, or null for pay-as-you-go sources.
 * - poolScale: the factor turning API-priced usage into plan cost across plans that share one model.
 * - planScale: the factor for one model (or its variant) on a plan, pooled with every plan listing it; null when the plan holds
 *   no value.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import type { ApiBillingSource } from "../api-pricing.ts";

export interface SubscriptionPlanValue {
  planUsd: number;
  /** API-priced usage the plan bought, measured from real use or the plan's stated allowance. */
  apiUsd: number;
  /** API-priced usage bought outside the model's peak hours, when the allowance ignores the API's off-peak discount. */
  offPeakApiUsd?: number;
  /** What the plan buys of each declared variant (MODEL_VARIANTS) that draws its allowance at another rate. */
  variants?: Readonly<Record<string, Omit<SubscriptionPlanValue, "variants">>>;
}

export interface SubscriptionPlan {
  /** Keyed by catalogue model id; values hold for that plan and model only. */
  models: Readonly<Record<string, SubscriptionPlanValue>>;
  fallback?: SubscriptionPlanValue;
}

// Fable can only draw on half of the plan; the other half goes to other models.
const FABLE_5_2: SubscriptionPlanValue = { planUsd: 100, apiUsd: 3027 };
const OPUS_5_5: SubscriptionPlanValue = { planUsd: 200, apiUsd: 14662 };
const GPT_6_1_SOL: SubscriptionPlanValue = { planUsd: 200, apiUsd: 5210 };

/**
 * Cost = API estimate x planUsd / apiUsd. Only some models are measured; a "relative" line borrows a measured
 * model's value, so that model keeps its API price ratio to the measured one. Treat relative lines as guesses.
 */
export const SUBSCRIPTION_PLANS: {
  harness: Partial<Record<WorkbenchHarness, SubscriptionPlan>>;
  namespace: Readonly<Record<string, SubscriptionPlan>>;
} = {
  harness: {
    claude: {
      models: {
        "claude-fable-5-2": FABLE_5_2,
        "claude-opus-5-5": OPUS_5_5,
        "claude-fable-5-1": FABLE_5_2, // relative: not measured, borrows Fable 5.2
        "claude-mythos-5-1": FABLE_5_2, // relative: not measured, borrows Fable 5.2
        "claude-fable-5": FABLE_5_2, // relative: not measured, borrows Fable 5.2
        "claude-mythos-5": FABLE_5_2, // relative: not measured, borrows Fable 5.2
        "claude-opus-5": OPUS_5_5, // relative: not measured, borrows Opus 5.5
        "claude-opus-4-8": OPUS_5_5, // relative: not measured, borrows Opus 5.5
        "claude-sonnet-5-5": OPUS_5_5, // relative: not measured, borrows Opus 5.5
        "claude-sonnet-5": OPUS_5_5, // relative: not measured, borrows Opus 5.5
        "claude-sonnet-4-6": OPUS_5_5, // relative: not measured, borrows Opus 5.5
        "claude-haiku-5-5": OPUS_5_5, // relative: not measured, borrows Opus 5.5
        "claude-haiku-4-5": OPUS_5_5, // relative: not measured, borrows Opus 5.5
      },
      fallback: OPUS_5_5, // relative: every other Claude model borrows Opus 5.5
    },
    codex: {
      models: {
        "gpt-6.1-sol": GPT_6_1_SOL,
        "gpt-6.2-astra": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-6.2-sol": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-6.1-terra": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-6-astra": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-6-sol": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-6-luna": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-5.6-sol": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-5.6-terra": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
        "gpt-5.6-luna": GPT_6_1_SOL, // relative: not measured, borrows GPT 6.1 sol
      },
      fallback: GPT_6_1_SOL, // relative: every other OpenAI model borrows GPT 6.1 sol
    },
  },
  // Stated DeepSeek v4.1 Flash allowances, assuming full monthly use.
  namespace: {
    "opencode-go": { models: { "deepseek-v4.1-flash": { planUsd: 40, apiUsd: 200 } } },
    commandcode: { models: { "deepseek-v4.1-flash": { planUsd: 10, apiUsd: 100 } } },
    // Counts tokens, so DeepSeek's off-peak discount halves what the allowance is worth at API prices.
    synthetic: { models: { "deepseek-v4.1-flash": { planUsd: 30, apiUsd: 251, offPeakApiUsd: 125.5 } } },
    "opendesign-go": {
      models: {
        "deepseek-v4.1-flash": { planUsd: 10, apiUsd: 120, variants: { "deepseek-v4.1-flash-eco": { planUsd: 10, apiUsd: 220 } } },
      },
    },
  },
};

const EVERY_PLAN = [...Object.values(SUBSCRIPTION_PLANS.harness), ...Object.values(SUBSCRIPTION_PLANS.namespace)];

export function subscriptionPlanFor(billing: ApiBillingSource): SubscriptionPlan | null {
  return (billing.route === "harness" ? SUBSCRIPTION_PLANS.harness[billing.harness] : SUBSCRIPTION_PLANS.namespace[billing.namespace]) ?? null;
}

/** Plans sharing a model pool their cost over the usage they buy together. */
export function poolScale(values: readonly SubscriptionPlanValue[], peak: boolean) {
  const planUsd = values.reduce((sum, value) => sum + value.planUsd, 0);
  const apiUsd = values.reduce((sum, value) => sum + (peak ? value.apiUsd : value.offPeakApiUsd ?? value.apiUsd), 0);
  return planUsd / apiUsd;
}

/** A variant the plan prices pools only with plans pricing that variant; one it does not price bills as the model itself. */
export function planScale(plan: SubscriptionPlan, catalogueModelId: string, variant: string | null, peak: boolean): number | null {
  const listed = plan.models[catalogueModelId];
  if (!listed) return plan.fallback ? poolScale([plan.fallback], peak) : null;
  const priced = variant !== null && listed.variants?.[variant] ? variant : null;
  const values = EVERY_PLAN.flatMap((other) => {
    const value = other?.models[catalogueModelId];
    return (priced === null ? value : value?.variants?.[priced]) ?? [];
  });
  return poolScale(values, peak);
}
