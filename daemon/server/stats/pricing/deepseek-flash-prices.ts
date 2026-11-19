/*
 * Exports:
 * - isDeepSeekPeak: DeepSeek peak hours (01-04 and 06-10 UTC, Monday to Friday); public holidays are not modelled.
 * - DeepSeekFlashSubscription: one plan's cost and the DeepSeek API spend it buys.
 * - combineSubscriptionRates: effective rates across subscriptions, at peak or off-peak.
 * - DEEPSEEK_FLASH_PRICE: DeepSeek v4.1 Flash at the effective rate of every listed subscription, assuming full monthly use.
 * - COMMANDCODE_PRICES/SYNTHETIC_PRICES: subscription routes priced by that combined estimate.
 */
import { createPriceCatalogue, rates, type ModelPrice, type TokenRates } from "./model-price.ts";

export interface DeepSeekFlashSubscription {
  name: string;
  planUsd: number;
  /** API spend the plan allows, at DeepSeek's list price. */
  apiUsd: number;
  /** Bills DeepSeek's off-peak discount, so the same spend buys more tokens outside peak hours. */
  peakBilled: boolean;
}

const DEEPSEEK_FLASH_API = rates(0.30, 0.006, 1.20);
const OFF_PEAK_RATE = 0.5;

const SUBSCRIPTIONS: readonly DeepSeekFlashSubscription[] = [
  { name: "OpenCode Go", planUsd: 40, apiUsd: 200, peakBilled: true },
  { name: "Command Code", planUsd: 10, apiUsd: 100, peakBilled: true },
  { name: "Synthetic", planUsd: 30, apiUsd: 251, peakBilled: false },
];

export function isDeepSeekPeak(occurredAt: number) {
  const date = new Date(occurredAt);
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

/** List price scaled by what every plan together costs per list-priced dollar of tokens it buys. */
export function combineSubscriptionRates(api: TokenRates, subscriptions: readonly DeepSeekFlashSubscription[], peak: boolean): TokenRates {
  const planUsd = subscriptions.reduce((sum, plan) => sum + plan.planUsd, 0);
  const listUsd = subscriptions.reduce((sum, plan) => sum + plan.apiUsd / (plan.peakBilled && !peak ? OFF_PEAK_RATE : 1), 0);
  const scale = planUsd / listUsd;
  return rates(api.input * scale, api.cachedInput * scale, api.output * scale, api.cacheWrite * scale);
}

export const DEEPSEEK_FLASH_PRICE: ModelPrice = {
  id: "deepseek-v4.1-flash",
  standard: combineSubscriptionRates(DEEPSEEK_FLASH_API, SUBSCRIPTIONS, false),
  peak: { rates: combineSubscriptionRates(DEEPSEEK_FLASH_API, SUBSCRIPTIONS, true), isPeak: isDeepSeekPeak },
};

export const COMMANDCODE_PRICES = createPriceCatalogue("Command Code (combined effective)", [DEEPSEEK_FLASH_PRICE]);
export const SYNTHETIC_PRICES = createPriceCatalogue("Synthetic (combined effective)", [DEEPSEEK_FLASH_PRICE]);
