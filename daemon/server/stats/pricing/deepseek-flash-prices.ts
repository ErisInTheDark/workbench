/*
 * Exports:
 * - DEEPSEEK_FLASH_PRICE: user-supplied combined effective rates, assuming full monthly use and off-peak billing.
 * - COMMANDCODE_PRICES: Command Code routes priced by the combined DeepSeek Flash estimate.
 */
import { createPriceCatalogue, rates, type ModelPrice } from "./model-price.ts";

export const DEEPSEEK_FLASH_PRICE: ModelPrice = {
  id: "deepseek-v4.1-flash",
  aliases: ["deepseek/deepseek-v4.1-flash"],
  standard: rates(0.025, 0.00050, 0.100),
};

export const COMMANDCODE_PRICES = createPriceCatalogue("Command Code (combined effective)", [DEEPSEEK_FLASH_PRICE]);
