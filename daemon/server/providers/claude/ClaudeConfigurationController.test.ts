/* No production exports. Tests protect native Claude model discovery and its per-lifetime catalogue, context window bounds, plan usage and account mapping, and query disposal. */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import { test } from "node:test";
import type { ModelInfo, Query } from "@anthropic-ai/claude-agent-sdk";
import { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import ClaudeConfigurationController, { claudeAccountLimits } from "./ClaudeConfigurationController";

type WindowProbe = (model: string, standard: boolean) => number | Error;

/** Catalogue queries list `rows`; window probes launch with a model and answer through `window`. */
function fixture(
  rows: ModelInfo[] | Error | (() => ModelInfo[] | Error),
  window: WindowProbe = (_model, standard) => standard ? 200_000 : 1_000_000,
) {
  let closed = 0;
  let catalogues = 0;
  const probes: string[] = [];
  const warnings: string[] = [];
  const owner = new ClaudeConfigurationController(({ options }) => ({
    supportedModels: async () => {
      catalogues++;
      const listed = typeof rows === "function" ? rows() : rows;
      if (listed instanceof Error) throw listed;
      return listed;
    },
    getContextUsage: async () => {
      const standard = options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT === "1";
      probes.push(`${options?.model}:${standard ? "standard" : "native"}`);
      const tokens = window(options?.model ?? "", standard);
      if (tokens instanceof Error) throw tokens;
      return { rawMaxTokens: tokens };
    },
    close: () => { if (!options?.model) closed++; },
  }) as unknown as Query, () => "fake-claude", entry => { warnings.push(plainProcessLog(entry)); });
  return { owner, closed: () => closed, catalogues: () => catalogues, probes, warnings };
}

const OPUS: ModelInfo = { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "deep" };

test("each model step reads the catalogue the provider lifetime already listed instead of launching Claude again", async () => {
  const { owner, catalogues, probes } = fixture([OPUS]);
  await Promise.all([owner.models(), owner.models(), owner.modelContext()]);
  await owner.models();
  assert.equal(catalogues(), 1);
  await owner.models({ forceRefresh: true });
  assert.equal(catalogues(), 2);
  assert.equal(probes.length, 2, "a forced catalogue reread keeps probed windows");
  owner.accountChanged();
  await owner.models();
  assert.equal(catalogues(), 3);
  assert.equal(probes.length, 4, "another account can see other windows");
});

test("a failed catalogue read is not kept, so the next read retries", async () => {
  let failing = true;
  const { owner, catalogues } = fixture(() => failing ? new Error("catalogue unavailable") : [OPUS]);
  await assert.rejects(owner.models(), /catalogue unavailable/u);
  failing = false;
  assert.deepEqual((await owner.models()).map(model => model.id), ["claude-opus-5-5"]);
  assert.equal(catalogues(), 2);
});

test("Claude models default to their native window, floored at the window Claude uses without 1M context", async () => {
  const { owner, probes } = fixture([
    { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "deep" },
    { value: "claude-sonnet-4-6", displayName: "Sonnet 4.6", description: "balanced" },
  ], (model, standard) => model === "claude-opus-5-5" && !standard ? 1_000_000 : 200_000);
  const models = await owner.models();
  assert.deepEqual(models.map(model => [model.id, model.contextWindow, model.maxContextWindowTokens]), [
    ["claude-opus-5-5", { defaultTokens: 1_000_000, minimumTokens: 200_000, maximumTokens: 1_000_000 }, 1_000_000],
    ["claude-sonnet-4-6", null, 200_000],
  ]);
  assert.deepEqual(await owner.modelContext(), [
    { model: "claude-opus-5-5", defaultTokens: 1_000_000, minimumTokens: 200_000, maximumTokens: 1_000_000 },
    { model: "claude-sonnet-4-6", defaultTokens: 200_000, minimumTokens: 200_000, maximumTokens: 200_000 },
  ]);
  assert.equal(probes.length, 4, "window bounds are probed once per provider lifetime");
});

test("a failed window probe keeps the model choice without a window and retries on the next read", async () => {
  let failing = true;
  const { owner, warnings } = fixture(
    [{ value: "claude-opus-5-5", displayName: "Opus 5.5", description: "deep" }],
    (_model, standard) => failing ? new Error("probe crashed") : standard ? 200_000 : 1_000_000,
  );
  const [unprobed] = await owner.models();
  assert.equal(unprobed?.id, "claude-opus-5-5");
  assert.equal(unprobed?.contextWindow, null);
  assert.equal(warnings.length, 1);
  failing = false;
  const [probed] = await owner.models();
  assert.equal(probed?.contextWindow?.defaultTokens, 1_000_000);
});

test("a launch resolves the model's native window, and a failed probe reports none then retries", async () => {
  let failing = true;
  const { owner, warnings } = fixture([], (model, standard) =>
    failing ? new Error("probe crashed") : model === "claude-opus-5-5" && !standard ? 1_000_000 : 200_000);
  assert.equal(await owner.nativeContextWindow("claude-opus-5-5"), null);
  assert.equal(warnings.length, 1);
  failing = false;
  assert.equal(await owner.nativeContextWindow("claude-opus-5-5"), 1_000_000);
  assert.equal(await owner.nativeContextWindow("claude-sonnet-4-6"), 200_000);
});

test("Claude model choices use canonical versioned IDs and native capabilities", async () => {
  const { owner, closed } = fixture([
    {
      value: "sonnet", resolvedModel: "claude-sonnet-4-6",
      displayName: "Claude Sonnet 4.6", description: "balanced",
      supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsFastMode: true,
    },
    {
      value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6",
      description: "balanced", supportsEffort: true, supportedEffortLevels: ["low", "high"],
    },
    { value: "claude-opus-4-6", displayName: "Claude Opus 4.6", description: "deep" },
  ]);
  const models = await owner.models();
  assert.deepEqual(models.map(model => model.id), ["claude-sonnet-4-6", "claude-opus-4-6"]);
  assert.deepEqual(models[0]?.aliases, ["sonnet"]);
  assert.deepEqual(models[1]?.aliases, []);
  assert.deepEqual(models[0]?.supportedReasoningEfforts, ["low", "high"]);
  assert.equal(models[0]?.supportsFastMode, true);
  assert.equal(models[0]?.isDefault, true);
  assert.equal(closed(), 1);
});

test("Claude model discovery propagates native failure and closes its query", async () => {
  const { owner, closed } = fixture(new Error("native catalogue unavailable"));
  await assert.rejects(owner.models(), /native catalogue unavailable/u);
  assert.equal(closed(), 1);
});

test("Claude's native default alias selects its resolved version, not catalogue order", async () => {
  const { owner } = fixture([
    { value: "claude-opus-4-6", displayName: "Claude Opus 4.6", description: "deep" },
    { value: "default", resolvedModel: "claude-sonnet-4-6", displayName: "Default", description: "account default" },
    { value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", description: "balanced" },
  ]);
  const models = await owner.models();
  assert.deepEqual(models.map(model => [model.id, model.isDefault]), [
    ["claude-opus-4-6", false], ["claude-sonnet-4-6", true],
  ]);
  assert.deepEqual(models[1]?.aliases, ["default"]);
  assert.equal(models[1]?.displayName, "Claude Sonnet 4.6");
});

test("a named Claude alias labels the default model when no full-ID row exists", async () => {
  const { owner } = fixture([
    { value: "default", resolvedModel: "claude-opus-5-5",
      displayName: "Default (recommended)", description: "account default" },
    { value: "opus", resolvedModel: "claude-opus-5-5",
      displayName: "Opus 5.5", description: "deep" },
  ]);
  const [model] = await owner.models();
  assert.equal(model?.id, "claude-opus-5-5");
  assert.equal(model?.displayName, "Opus 5.5");
  assert.deepEqual(model?.aliases, ["default", "opus"]);
  assert.equal(model?.isDefault, true);
});

test("a lone default alias shows its canonical ID instead of a placeholder name", async () => {
  const { owner } = fixture([
    { value: "default", resolvedModel: "claude-opus-5-5",
      displayName: "Default (recommended)", description: "account default" },
  ]);
  const [model] = await owner.models();
  assert.equal(model?.displayName, "claude-opus-5-5");
  assert.deepEqual(model?.aliases, ["default"]);
});

test("Claude plan usage maps 5h, weekly and extra-usage windows; extra usage left keeps an exhausted window from capping", () => {
  const fiveHourReset = Date.parse("2026-10-01T05:00:00.000Z");
  const limits = (extra: { is_enabled: boolean; utilization: number }) => claudeAccountLimits({
    rate_limits: {
      five_hour: { utilization: 100, resets_at: "2026-10-01T05:00:00.000Z" },
      seven_day: { utilization: 42.5, resets_at: null },
      extra_usage: { monthly_limit: 50, used_credits: 10, ...extra },
    },
  });
  const selected = WorkbenchAccountLimits.select(limits({ is_enabled: true, utilization: 20 }))!;
  assert.deepEqual(selected.rateLimits.windows.map(({ key, label, usedPercent, resetsAt, extra }) => ({ key, label, usedPercent, resetsAt, extra })), [
    { key: "5h", label: "5h", usedPercent: 100, resetsAt: fiveHourReset, extra: undefined },
    { key: "weekly", label: "Weekly", usedPercent: 42.5, resetsAt: null, extra: undefined },
    { key: "extra", label: "Extra usage", usedPercent: 20, resetsAt: null, extra: true },
  ]);
  assert.equal(WorkbenchAccountLimits.usageCap(selected), null);
  for (const extra of [{ is_enabled: true, utilization: 100 }, { is_enabled: false, utilization: 0 }]) {
    assert.deepEqual(WorkbenchAccountLimits.usageCap(WorkbenchAccountLimits.select(limits(extra))!), { resumeAt: fiveHourReset });
  }
});

test("model allowances map to weekly windows only their models spend, inside the week where their share is known", () => {
  const resets_at = "2026-10-05T00:00:00.000Z";
  const selected = WorkbenchAccountLimits.select(claudeAccountLimits({
    rate_limits: {
      seven_day: { utilization: 60, resets_at },
      model_scoped: [
        { display_name: "Fable", utilization: 100, resets_at },
        { display_name: "Some New Model", utilization: 5, resets_at: null },
        { display_name: "Unread", utilization: null, resets_at: null },
      ],
    },
  }))!;
  assert.deepEqual(selected.rateLimits.windows.slice(1), [
    {
      key: "weekly-fable", label: "Fable", usedPercent: 100, durationMins: 10_080, resetsAt: Date.parse(resets_at), refill: null,
      models: "Fable", within: { key: "weekly", percent: 50 },
    },
    { key: "weekly-some-new-model", label: "Some New Model", usedPercent: 5, durationMins: 10_080, resetsAt: null, refill: null, models: "Some New Model" },
  ]);
  assert.equal(WorkbenchAccountLimits.usageCap(selected, { model: "claude-sonnet-5" }), null);
  assert.deepEqual(WorkbenchAccountLimits.usageCap(selected, { model: "claude-fable-5-2" }), { resumeAt: Date.parse(resets_at) });
});

test("sessions without plan limits report no windows instead of failing", () => {
  const selected = WorkbenchAccountLimits.select(claudeAccountLimits({ rate_limits: null }))!;
  assert.deepEqual(selected.rateLimits.windows, []);
  assert.equal(WorkbenchAccountLimits.usageCap(selected), null);
});

test("limits name their account by a fingerprint that separates logins and organizations without exposing the email", () => {
  const usage = { rate_limits: null };
  const identity = (account: Parameters<typeof claudeAccountLimits>[1]) => claudeAccountLimits(usage, account).sources[0]?.identity ?? null;
  const personal = identity({ email: "Me@Example.com", organization: "personal" });
  assert.equal(personal?.label, "Me@Example.com");
  assert.doesNotMatch(personal?.fingerprint ?? "", /example/iu);
  assert.equal(identity({ email: "me@example.com", organization: "personal" })?.fingerprint, personal?.fingerprint);
  assert.notEqual(identity({ email: "me@example.com", organization: "work" })?.fingerprint, personal?.fingerprint);
  assert.equal(identity({ apiKeySource: "user" }), null);
});

test("concurrent account-limit reads share one control process", async () => {
  const pending = Promise.withResolvers<{ rate_limits: null; subscription_type: null }>();
  let created = 0;
  const owner = new ClaudeConfigurationController(() => {
    created++;
    return {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => pending.promise,
      accountInfo: async () => ({}),
      close: () => undefined,
    } as unknown as Query;
  }, () => "fake-claude");
  const reads = [owner.accountLimits(), owner.accountLimits()];
  pending.resolve({ rate_limits: null, subscription_type: null });
  await Promise.all(reads);
  assert.equal(created, 1);
});

test("Claude provider disposal cancels an in-flight catalogue query", async () => {
  const pending = Promise.withResolvers<ModelInfo[]>();
  let closed = 0;
  let signal: AbortSignal | undefined;
  let prompt: AsyncIterable<unknown> | undefined;
  const owner = new ClaudeConfigurationController(({ options, prompt: input }) => {
    signal = options?.abortController?.signal;
    prompt = input as AsyncIterable<unknown>;
    return {
      supportedModels: () => pending.promise,
      close: () => { closed++; },
    } as Query;
  }, () => "fake-claude");
  const listing = owner.models();
  owner.dispose();
  assert.equal(signal?.aborted, true);
  assert.equal(closed, 1);
  assert.equal((await prompt![Symbol.asyncIterator]().next()).done, true);
  pending.reject(new Error("catalogue cancelled"));
  await assert.rejects(listing, /catalogue cancelled/u);
  assert.equal(closed, 1);
  await assert.rejects(owner.models(), /closing/u);
});
