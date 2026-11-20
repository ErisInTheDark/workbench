/*
 * Exports:
 * - estimateTokenCost: what one usage fact cost: the API estimate, scaled by measured plan value under subscription
 *   pricing when the model bills through a subscription harness; null when the model has no catalogue price.
 * - UsageCost/estimateUsageCost: one turn's token delta split into billed categories and priced.
 */
import type { StatsPricing } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { WorkbenchCumulativeTokenUsage } from "workbench-shared/workbench/stats/workbench-stats-usage";
import { estimateApiTokenCost, type ApiCostEstimate, type TokenCostInput } from "./api-pricing.ts";
import { subscriptionScale } from "./pricing/subscription-plans.ts";

const rounded = (value: number) => Number(value.toFixed(8));

export function estimateTokenCost(input: TokenCostInput, pricing: StatsPricing): ApiCostEstimate | null {
  const api = estimateApiTokenCost(input);
  // Namespaced ids name an API-billed source, so no plan covers them.
  const scale = pricing === "subscription" && api?.route === "harness" ? subscriptionScale(input.provider, api.model) : null;
  if (!api || scale === null) return api;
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
  /** Null when the model has no catalogue price. */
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
