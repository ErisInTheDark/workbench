/*
 * Exports:
 * - isDeepSeekPeak: DeepSeek peak hours (01-04 and 06-10 UTC, Monday to Friday); public holidays are not modelled.
 * - DEEPSEEK_FLASH_PRICE: DeepSeek v4.1 Flash at DeepSeek's list price, halved outside peak hours.
 * - COMMANDCODE_PRICES/SYNTHETIC_PRICES/OPENDESIGN_GO_PRICES: subscription routes billing DeepSeek v4.1 Flash (and its tiers).
 */
import { createPriceCatalogue, rates, scaleRates, type ModelPrice } from "./model-price.ts";

const DEEPSEEK_FLASH_LIST = rates(0.30, 0.006, 1.20);
const OFF_PEAK_RATE = 0.5;

export function isDeepSeekPeak(occurredAt: number) {
  const date = new Date(occurredAt);
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

export const DEEPSEEK_FLASH_PRICE: ModelPrice = {
  id: "deepseek-v4.1-flash",
  standard: scaleRates(DEEPSEEK_FLASH_LIST, { input: OFF_PEAK_RATE, output: OFF_PEAK_RATE }),
  peak: { rates: DEEPSEEK_FLASH_LIST, isPeak: isDeepSeekPeak },
};

export const COMMANDCODE_PRICES = createPriceCatalogue("Command Code", [DEEPSEEK_FLASH_PRICE]);
export const SYNTHETIC_PRICES = createPriceCatalogue("Synthetic", [DEEPSEEK_FLASH_PRICE]);
export const OPENDESIGN_GO_PRICES = createPriceCatalogue("OpenDesign Go", [DEEPSEEK_FLASH_PRICE]);
