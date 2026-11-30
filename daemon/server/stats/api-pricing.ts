/*
 * Exports:
 * - API_PRICING_CATALOG_DATE/API_PRICING_POLICY_VERSION: dated estimate policy identity.
 * - ApiPricingModelSource: estimate attribution confidence.
 * - ApiBillingSource: whether a model bills through its harness account or a named source, and which.
 * - ApiCostEstimate: priced categories for one usage fact.
 * - TokenCostInput: one usage fact to price.
 * - estimateApiTokenCost: estimate API-equivalent token cost, or null when the model has no catalogue price.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import { ANTHROPIC_PRICES } from "./pricing/anthropic-prices.ts";
import { COMMANDCODE_PRICES, OPENDESIGN_GO_PRICES, SYNTHETIC_PRICES } from "./pricing/deepseek-flash-prices.ts";
import { scaleRates, type ModelPrice, type PriceCatalogue, type TokenRates } from "./pricing/model-price.ts";
import { OPENAI_PRICES } from "./pricing/openai-prices.ts";
import { OPENCODE_GO_PRICES } from "./pricing/opencode-go-prices.ts";
import { OPENCODE_ZEN_PRICES } from "./pricing/opencode-zen-prices.ts";

export const API_PRICING_CATALOG_DATE = "2026-12-01";
export const API_PRICING_POLICY_VERSION = 3;
export type ApiPricingModelSource = "exact" | "inferred";
/** A bare id bills through the harness's own account; a `namespace/model` id bills through that named source. */
export type ApiBillingSource = { route: "harness"; harness: WorkbenchHarness } | { route: "namespace"; namespace: string };

export interface ApiCostEstimate {
  billing: ApiBillingSource;
  byTokenType: { input: number; cacheRead: number; cacheWrite: number; output: number };
  catalogue: string;
  model: string;
  /** Priced at the model's peak-hour rates. */
  peak: boolean;
  source: ApiPricingModelSource;
  totalUsd: number;
}

export interface TokenCostInput {
  cacheWriteInputTokens: number;
  cachedInputTokens: number;
  inputTokens: number;
  model: string | null;
  modelSource?: ApiPricingModelSource;
  occurredAt?: number;
  outputTokens: number;
  provider: WorkbenchHarness;
  serviceTier: string | null;
}

/** Namespaced ids (`provider/model`) name their billing source; bare ids bill through the harness's own API. */
const NAMESPACE_CATALOGUES: Readonly<Record<string, PriceCatalogue>> = {
  anthropic: ANTHROPIC_PRICES,
  commandcode: COMMANDCODE_PRICES,
  openai: OPENAI_PRICES,
  opencode: OPENCODE_ZEN_PRICES,
  "opencode-go": OPENCODE_GO_PRICES,
  "opendesign-go": OPENDESIGN_GO_PRICES,
  synthetic: SYNTHETIC_PRICES,
};
const HARNESS_CATALOGUES: Partial<Record<WorkbenchHarness, PriceCatalogue>> = {
  claude: ANTHROPIC_PRICES,
  codex: OPENAI_PRICES,
};

function resolveModelPrice(
  provider: WorkbenchHarness, model: string | null,
): { billing: ApiBillingSource; catalogue: PriceCatalogue; price: ModelPrice } | null {
  const requested = model?.trim();
  if (!requested) return null;
  const slash = requested.indexOf("/");
  const namespace = slash > 0 ? requested.slice(0, slash).toLowerCase() : null;
  const catalogue = namespace === null ? HARNESS_CATALOGUES[provider] : NAMESPACE_CATALOGUES[namespace];
  // The whole id, so the catalogue's identity lookup resolves variants its namespace declares.
  const price = catalogue?.find(requested) ?? null;
  if (!catalogue || !price) return null;
  const billing: ApiBillingSource = namespace === null ? { route: "harness", harness: provider } : { route: "namespace", namespace };
  return { billing, catalogue, price };
}

function safeTokens(value: number) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function applicableRates(
  price: ModelPrice, billing: ApiBillingSource, inputTokens: number, serviceTier: string | null, occurredAt: number | undefined,
): { peak: boolean; rates: TokenRates } {
  const peak = Boolean(price.peak && occurredAt !== undefined && price.peak.isPeak(occurredAt));
  let selected = price.long && inputTokens > price.long.aboveInputTokens ? price.long.rates : price.standard;
  if (peak && price.peak) selected = price.peak.rates;
  if (billing.route === "harness" && price.harnessCacheWriteMultiplier) {
    selected = { ...selected, cacheWrite: selected.input * price.harnessCacheWriteMultiplier };
  }
  const fast = serviceTier === "fast" || serviceTier === "priority";
  return {
    peak,
    rates: fast && price.fastMultiplier
      ? scaleRates(selected, { input: price.fastMultiplier, output: price.fastMultiplier })
      : selected,
  };
}

const usd = (tokens: number, ratePerMillion: number) => tokens * ratePerMillion / 1_000_000;
const rounded = (value: number) => Number(value.toFixed(8));

export function estimateApiTokenCost(input: TokenCostInput): ApiCostEstimate | null {
  const resolved = resolveModelPrice(input.provider, input.model);
  if (!resolved) return null;
  const counts = {
    cacheWrite: safeTokens(input.cacheWriteInputTokens),
    cached: safeTokens(input.cachedInputTokens),
    input: safeTokens(input.inputTokens),
    output: safeTokens(input.outputTokens),
  };
  const { peak, rates: selected } = applicableRates(resolved.price, resolved.billing, counts.input, input.serviceTier, input.occurredAt);
  const uncachedInput = Math.max(0, counts.input - counts.cached - counts.cacheWrite);
  const byTokenType = {
    input: rounded(usd(uncachedInput, selected.input)),
    cacheRead: rounded(usd(counts.cached, selected.cachedInput)),
    cacheWrite: rounded(usd(counts.cacheWrite, selected.cacheWrite)),
    output: rounded(usd(counts.output, selected.output)),
  };
  return {
    billing: resolved.billing,
    byTokenType,
    catalogue: resolved.catalogue.name,
    model: resolved.price.id,
    peak,
    source: input.modelSource ?? "exact",
    totalUsd: rounded(byTokenType.input + byTokenType.cacheRead + byTokenType.cacheWrite + byTokenType.output),
  };
}
