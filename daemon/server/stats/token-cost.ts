/*
 * Exports:
 * - estimateTokenCost: what one usage fact cost: the API estimate, scaled by plan value under subscription pricing when
 *   the model bills through a subscription; null when the model has no catalogue price or its plan holds no value.
 * - UsageCost/estimateUsageCost: one turn's token delta split into billed categories and priced.
 */
import type { StatsPricing } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { WorkbenchCumulativeTokenUsage } from "workbench-shared/workbench/stats/workbench-stats-usage";
import { estimateApiTokenCost, type ApiCostEstimate, type TokenCostInput } from "./api-pricing.ts";
import { modelVariant } from "./model-identity.ts";
import { planScale, subscriptionPlanFor } from "./pricing/subscription-plans.ts";

const rounded = (value: number) => Number(value.toFixed(8));

export function estimateTokenCost(input: TokenCostInput, pricing: StatsPricing): ApiCostEstimate | null {
  const api = estimateApiTokenCost(input);
  const plan = api && pricing === "subscription" ? subscriptionPlanFor(api.billing) : null;
  if (!api || !plan) return api;
  const scale = planScale(plan, api.model, input.model ? modelVariant(input.model) : null, api.peak);
  if (scale === null) return null;
  const byTokenType = {
    input: rounded(api.byTokenType.input * scale),
    cacheRead: rounded(api.byTokenType.cacheRead * scale),
    cacheWrite: rounded(api.byTokenType.cacheWrite * scale),
    output: rounded(api.byTokenType.output * scale),
  };
  return {
    ...api,
    byTokenType,
    totalUsd: rounded(byTokenType.input + byTokenType.cacheRead + byTokenType.cacheWrite + byTokenType.output),
  };
}

export interface UsageCost {
  cachedInput: number;
  cacheWriteInput: number;
  freshInput: number;
  /** Null when the model has no catalogue price, or no plan value under subscription pricing. */
  estimate: ApiCostEstimate | null;
}

/** Rate tiers read the whole delta, so callers price before narrowing to the categories they show. */
export function estimateUsageCost(
  usage: WorkbenchCumulativeTokenUsage,
  context: Pick<TokenCostInput, "model" | "modelSource" | "occurredAt" | "provider" | "serviceTier">,
  pricing: StatsPricing,
): UsageCost {
  const cachedInput = Math.min(usage.inputTokens, usage.cachedInputTokens);
  const cacheWriteInput = Math.min(Math.max(0, usage.inputTokens - cachedInput), usage.cacheWriteInputTokens);
  return {
    cachedInput,
    cacheWriteInput,
    freshInput: Math.max(0, usage.inputTokens - cachedInput - cacheWriteInput),
    estimate: estimateTokenCost({
      ...context, cacheWriteInputTokens: cacheWriteInput, cachedInputTokens: cachedInput,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    }, pricing),
  };
}
