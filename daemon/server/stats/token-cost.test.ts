/*
 * No production exports. Node tests protect which usage plan value scales, that scaling keeps API price ratios,
 * that models shared by plans pool them, that declared variants cost their own plan value, that plan routes without a value go
 * unpriced, and that API pricing never scales.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { estimateApiTokenCost } from "./api-pricing.ts";
import { poolScale, SUBSCRIPTION_PLANS } from "./pricing/subscription-plans.ts";
import { estimateTokenCost } from "./token-cost.ts";

const usage = { cacheWriteInputTokens: 100_000, cachedInputTokens: 400_000, inputTokens: 1_000_000, outputTokens: 1_000_000, serviceTier: null };
const close = (actual: number | undefined, expected: number) => assert.ok(
  actual !== undefined && Math.abs(actual - expected) <= 1e-6, `${actual} is not ${expected}`,
);

test("a subscription harness model costs its API estimate scaled by what the plan bought", () => {
  const input = { ...usage, model: "claude-opus-5-5", provider: "claude" as const };
  const api = estimateApiTokenCost(input)!;
  const plan = SUBSCRIPTION_PLANS.harness.claude!.models["claude-opus-5-5"]!;
  const cost = estimateTokenCost(input, "subscription")!;
  close(cost.totalUsd, api.totalUsd * plan.planUsd / plan.apiUsd);
  for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) {
    close(cost.byTokenType[key], api.byTokenType[key] * plan.planUsd / plan.apiUsd);
  }
});

test("API pricing keeps every model at its API estimate", () => {
  for (const input of [
    { ...usage, model: "claude-opus-5-5", provider: "claude" as const },
    { ...usage, model: "opencode-go/deepseek-v4.1-flash", provider: "opencode" as const },
    { ...usage, model: "opencode-go/deepseek-v4-pro", provider: "opencode" as const },
  ]) {
    assert.deepEqual(estimateTokenCost(input, "api"), estimateApiTokenCost(input));
  }
});

test("pay-as-you-go routes keep their API price, even for a model a plan also covers", () => {
  for (const input of [
    { ...usage, model: "anthropic/claude-opus-5-5", provider: "opencode" as const },
    { ...usage, model: "openai/gpt-6.1-sol", provider: "opencode" as const },
    { ...usage, model: "opencode/deepseek-v4.1-flash", provider: "opencode" as const },
  ]) {
    assert.deepEqual(estimateTokenCost(input, "subscription"), estimateApiTokenCost(input));
  }
});

test("DeepSeek Flash costs one price pooled over every plan listing it, at peak and off peak", () => {
  const routes = ["opencode-go/deepseek-v4.1-flash", "commandcode/deepseek/deepseek-v4.1-flash", "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017"];
  const plans = Object.values(SUBSCRIPTION_PLANS.namespace).flatMap(({ models }) => models["deepseek-v4.1-flash"] ?? []);
  for (const [hour, peak] of [[7, true], [12, false]] as const) {
    const at = { ...usage, provider: "opencode" as const, occurredAt: Date.UTC(2026, 10, 10, hour) };
    const api = estimateApiTokenCost({ ...at, model: routes[0]! })!;
    for (const model of routes) {
      close(estimateTokenCost({ ...at, model }, "subscription")?.totalUsd, api.totalUsd * poolScale(plans, peak));
    }
  }
});

test("a declared variant shares its model's API price but costs what its own plan value buys", () => {
  const at = { ...usage, provider: "opencode" as const, occurredAt: Date.UTC(2026, 10, 10, 7) };
  const flash = estimateApiTokenCost({ ...at, model: "opendesign-go/deepseek-v4.1-flash" })!;
  const eco = estimateApiTokenCost({ ...at, model: "opendesign-go/deepseek-v4.1-flash-eco" })!;
  assert.equal(eco.totalUsd, flash.totalUsd);
  const variant = SUBSCRIPTION_PLANS.namespace["opendesign-go"]!.models["deepseek-v4.1-flash"]!.variants!["deepseek-v4.1-flash-eco"]!;
  close(estimateTokenCost({ ...at, model: "opendesign-go/deepseek-v4.1-flash-eco" }, "subscription")?.totalUsd,
    eco.totalUsd * variant.planUsd / variant.apiUsd);
  // The model itself still pools with every plan listing it.
  const plans = Object.values(SUBSCRIPTION_PLANS.namespace).flatMap(({ models }) => models["deepseek-v4.1-flash"] ?? []);
  close(estimateTokenCost({ ...at, model: "opendesign-go/deepseek-v4.1-flash" }, "subscription")?.totalUsd,
    flash.totalUsd * poolScale(plans, true));
});

test("a model on a subscription route its plan holds no value for is unpriced under subscription pricing", () => {
  assert.equal(estimateTokenCost({ ...usage, model: "opencode-go/deepseek-v4-pro", provider: "opencode" }, "subscription"), null);
});

test("an unmeasured model keeps its API price ratio to the measured model it borrows from", () => {
  const cost = (model: string) => estimateTokenCost({ ...usage, model, provider: "codex" }, "subscription")!.totalUsd;
  const api = (model: string) => estimateApiTokenCost({ ...usage, model, provider: "codex" })!.totalUsd;
  close(cost("gpt-5.4") / cost("gpt-6.1-sol"), api("gpt-5.4") / api("gpt-6.1-sol"));
});

test("unpriced models stay unpriced", () => {
  assert.equal(estimateTokenCost({ ...usage, model: "mystery", provider: "claude" }, "subscription"), null);
});
