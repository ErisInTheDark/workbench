/*
 * Exports:
 * - SubscriptionPlanValue: what one plan period cost and the API-priced usage it bought.
 * - SUBSCRIPTION_PLANS: per subscription harness, each model's plan value and the value every other model borrows.
 * - subscriptionScale: the factor turning a harness-billed model's API estimate into plan cost, or null off-plan.
 */
import type { WorkbenchHarness } from "workbench-shared/types";

export interface SubscriptionPlanValue {
  planUsd: number;
  /** API-priced usage the plan bought, measured from real use. */
  apiUsd: number;
}

interface HarnessPlans {
  /** Keyed by catalogue model id. */
  models: Readonly<Record<string, SubscriptionPlanValue>>;
  fallback: SubscriptionPlanValue;
}

// Fable can only draw on half of the plan; the other half goes to other models.
const FABLE_5_2: SubscriptionPlanValue = { planUsd: 100, apiUsd: 3027 };
const OPUS_5_5: SubscriptionPlanValue = { planUsd: 200, apiUsd: 14662 };
const GPT_6_1_SOL: SubscriptionPlanValue = { planUsd: 200, apiUsd: 5210 };

/**
 * Cost = API estimate x planUsd / apiUsd. Only three models are measured; a "relative" line borrows a measured
 * model's value, so that model keeps its API price ratio to the measured one. Treat relative lines as guesses.
 */
export const SUBSCRIPTION_PLANS: Partial<Record<WorkbenchHarness, HarnessPlans>> = {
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
};

export function subscriptionScale(provider: WorkbenchHarness, catalogueModelId: string) {
  const plans = SUBSCRIPTION_PLANS[provider];
  if (!plans) return null;
  const { planUsd, apiUsd } = plans.models[catalogueModelId] ?? plans.fallback;
  return planUsd / apiUsd;
}
