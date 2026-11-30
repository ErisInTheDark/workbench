/*
 * Exports:
 * - MODEL_VARIANTS: per provider (the id's namespace), model ids that run another model on other terms, mapped to that model.
 */

/** A variant is the same model, so stats merge it; plans may still charge it apart (SubscriptionPlanValue.variants). */
export const MODEL_VARIANTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Low-priority schedule with a larger allowance.
  "opendesign-go": { "deepseek-v4.1-flash-eco": "deepseek-v4.1-flash" },
};
