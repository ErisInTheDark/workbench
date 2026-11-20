/*
 * No production exports. Node tests protect which usage plan value scales, that scaling keeps API price ratios, and
 * that API pricing never scales.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { estimateApiTokenCost } from "./api-pricing.ts";
import { SUBSCRIPTION_PLANS } from "./pricing/subscription-plans.ts";
import { estimateTokenCost } from "./token-cost.ts";

const usage = { cacheWriteInputTokens: 100_000, cachedInputTokens: 400_000, inputTokens: 1_000_000, outputTokens: 1_000_000, serviceTier: null };
const close = (actual: number | undefined, expected: number) => assert.ok(
  actual !== undefined && Math.abs(actual - expected) <= 1e-6, `${actual} is not ${expected}`,
);

test("a subscription harness model costs its API estimate scaled by what the plan bought", () => {
  const input = { ...usage, model: "claude-opus-5-5", provider: "claude" as const };
  const api = estimateApiTokenCost(input)!;
  const plan = SUBSCRIPTION_PLANS.claude!.models["claude-opus-5-5"]!;
  const cost = estimateTokenCost(input, "subscription")!;
  close(cost.totalUsd, api.totalUsd * plan.planUsd / plan.apiUsd);
  for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) {
    close(cost.byTokenType[key], api.byTokenType[key] * plan.planUsd / plan.apiUsd);
  }
});

test("API pricing keeps a subscription harness model at its API estimate", () => {
  const input = { ...usage, model: "claude-opus-5-5", provider: "claude" as const };
  assert.deepEqual(estimateTokenCost(input, "api"), estimateApiTokenCost(input));
});

test("API-billed routes keep their API price, even for a model a plan also covers", () => {
  for (const input of [
    { ...usage, model: "anthropic/claude-opus-5-5", provider: "opencode" as const },
    { ...usage, model: "openai/gpt-6.1-sol", provider: "opencode" as const },
    { ...usage, model: "opencode-go/deepseek-v4-pro", provider: "opencode" as const },
  ]) {
    assert.deepEqual(estimateTokenCost(input, "subscription"), estimateApiTokenCost(input));
  }
});

test("an unmeasured model keeps its API price ratio to the measured model it borrows from", () => {
  const cost = (model: string) => estimateTokenCost({ ...usage, model, provider: "codex" }, "subscription")!.totalUsd;
  const api = (model: string) => estimateApiTokenCost({ ...usage, model, provider: "codex" })!.totalUsd;
  close(cost("gpt-5.4") / cost("gpt-6.1-sol"), api("gpt-5.4") / api("gpt-6.1-sol"));
});

test("unpriced models stay unpriced", () => {
  assert.equal(estimateTokenCost({ ...usage, model: "mystery", provider: "claude" }, "subscription"), null);
});
