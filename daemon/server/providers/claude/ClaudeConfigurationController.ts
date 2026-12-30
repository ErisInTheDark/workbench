/*
 * Exports:
 * - claudeAccountLimits: map Claude plan usage windows, per-model weekly allowances and the signed-in account into the
 *   shared account-limit contract.
 * - default ClaudeConfigurationController: read Claude Code model choices, context window bounds and native launch windows, and plan usage through idle control queries;
 *   choices and windows are read once per provider lifetime until a forced refresh or account change.
 */
import { type query, type AccountInfo, type ModelInfo, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import providerAccountFingerprint from "../provider-account-fingerprint";
import type { WorkbenchListModelsOptions, WorkbenchModelContextCapability } from "workbench-shared/types";
import type { WorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import type { WorkbenchAccountLimits, WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import { contextWindowFloor } from "workbench-shared/workbench/thread/thread-profile";
import { RATE_LIMIT_WINDOWS, rateLimitWindow } from "../rate-limit-windows";
import { claudeEnvironment } from "./claude-process-options";

type ClaudeUsage = Awaited<ReturnType<Query["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"]>>;
type ClaudeUsageWindow = { utilization: number | null; resets_at: string | null } | null | undefined;

/** Window probes spawn one Claude process each; bound how many run at once. */
const WINDOW_PROBE_CONCURRENCY = 4;

function modelOption(model: ModelInfo): WorkbenchModelOption {
  const efforts = model.supportedEffortLevels ?? [];
  return {
    id: model.resolvedModel ?? model.value,
    aliases: model.resolvedModel && model.resolvedModel !== model.value ? [model.value] : [],
    displayName: model.value === "default" ? model.resolvedModel ?? model.displayName : model.displayName,
    description: model.description,
    hidden: false,
    isDefault: false,
    supportsPersonality: false,
    supportsReasoningEffort: model.supportsEffort ?? efforts.length > 0,
    supportedReasoningEfforts: efforts,
    defaultReasoningEffort: null,
    supportsVision: true,
    supportsFastMode: model.supportsFastMode ?? false,
    inputModalities: ["text", "image"],
    maxContextWindowTokens: null,
    contextWindow: null,
    additionalSpeedTiers: [],
    policyState: null,
    billingMultiplier: null,
  };
}

/** The shared limits contract carries no more windows than this for one source. */
const MAX_WINDOWS = 8;

/** Extra usage is billed per month but reported without a reset, so it is named rather than timed. */
const EXTRA_USAGE = { key: "extra", label: "Extra usage", durationMins: 43_200 };

function usageWindow(value: ClaudeUsageWindow, kind: Parameters<typeof rateLimitWindow>[0]): WorkbenchRateLimitWindow | null {
  if (!value || value.utilization === null) return null;
  const resetsAt = value.resets_at ? Date.parse(value.resets_at) : Number.NaN;
  return rateLimitWindow(kind, { usedPercent: value.utilization, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null });
}

/**
 * Model allowances whose use also spends the week, by Claude's name for them in lower case, as the percent of the
 * week's allowance they may take. Claude reports no ratio, so an allowance not listed here stands alone.
 */
const WEEKLY_SHARE_PERCENT: Readonly<Record<string, number>> = { fable: 50 };

/** A model's own weekly allowance, keyed by Claude's name for it so its history follows it. */
function modelWindow(row: NonNullable<NonNullable<ClaudeUsage["rate_limits"]>["model_scoped"]>[number]): WorkbenchRateLimitWindow | null {
  const label = row.display_name.trim().slice(0, 40);
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
  const window = slug ? usageWindow(row, { ...RATE_LIMIT_WINDOWS.weekly, key: `weekly-${slug}`.slice(0, 40), label }) : null;
  if (!window) return null;
  const percent = WEEKLY_SHARE_PERCENT[label.toLowerCase()];
  return { ...window, models: label, ...(percent ? { within: { key: RATE_LIMIT_WINDOWS.weekly.key, percent } } : {}) };
}

/** A login is its email within its organization; API keys and cloud backends report no account. */
function claudeIdentity(account: AccountInfo | null) {
  const email = account?.email?.trim();
  if (!email) return null;
  const identifying = `${email.toLowerCase()}\0${account?.organization ?? ""}`;
  return { fingerprint: providerAccountFingerprint("claude", identifying), label: email };
}

export function claudeAccountLimits(
  usage: Pick<ClaudeUsage, "rate_limits">,
  account: AccountInfo | null = null,
): WorkbenchAccountLimits {
  const limits = usage.rate_limits;
  const extra = limits?.extra_usage?.is_enabled
    ? usageWindow({ utilization: limits.extra_usage.utilization, resets_at: null }, EXTRA_USAGE)
    : null;
  const windows = [
    usageWindow(limits?.five_hour, RATE_LIMIT_WINDOWS.fiveHour),
    usageWindow(limits?.seven_day, RATE_LIMIT_WINDOWS.weekly),
    ...(limits?.model_scoped ?? []).map(modelWindow),
    extra && { ...extra, extra: true },
  ].flatMap(window => window ? [window] : []).slice(0, MAX_WINDOWS);
  return {
    sources: [{
      rateLimits: {
        limitId: "claude", limitName: "Claude", windows, extraCredits: null,
        extraUsage: extra !== null && extra.usedPercent < 100, capped: false, stale: false,
      },
      identity: claudeIdentity(account),
    }],
    preferredLimitId: null,
    limitIdByModelProvider: null,
  };
}

export default class ClaudeConfigurationController {
  private readonly active = new Map<Query, AbortController>();
  /**
   * Model choices for this provider lifetime: compaction reads them at every model step, and each uncached read would launch
   * Claude. A failed read is dropped so a later read retries.
   */
  private catalogueRead: Promise<WorkbenchModelOption[]> | null = null;
  /** Native window bounds per model for this provider lifetime; failed probes are dropped so a later read retries. */
  private readonly windows = new Map<string, Promise<WorkbenchModelContextCapability>>();
  private limitsRead: Promise<WorkbenchAccountLimits> | null = null;
  private disposed = false;

  constructor(
    private readonly createQuery: typeof query,
    private readonly resolveExecutable: () => string,
    private readonly log: ProcessLogPort = logProcess,
  ) {}

  dispose() {
    this.disposed = true;
    for (const [sdkQuery, lifetime] of this.active) {
      lifetime.abort();
      sdkQuery.close();
    }
    this.active.clear();
    this.accountChanged();
  }

  /** Another account can offer other models and windows, so both are read again. */
  accountChanged() {
    this.catalogueRead = null;
    this.windows.clear();
  }

  async models({ forceRefresh = false }: WorkbenchListModelsOptions = {}): Promise<WorkbenchModelOption[]> {
    if (forceRefresh) this.catalogueRead = null;
    const models = await this.catalogue();
    const capabilities = await this.capabilities(models.map(model => model.id));
    return models.map(model => {
      const context = capabilities.find(capability => capability.model === model.id);
      if (!context) return model;
      return {
        ...model,
        maxContextWindowTokens: context.maximumTokens,
        contextWindow: context.maximumTokens > contextWindowFloor(context) ? {
          defaultTokens: context.defaultTokens, minimumTokens: context.minimumTokens, maximumTokens: context.maximumTokens,
        } : null,
      };
    });
  }

  /** Claude defaults to each model's native window; the floor is the window Claude uses with 1M context disabled. */
  async modelContext(): Promise<WorkbenchModelContextCapability[]> {
    return this.capabilities((await this.catalogue()).map(model => model.id));
  }

  /** The model's native window, which every launch runs at; null when the probe fails, so Claude keeps its own. */
  async nativeContextWindow(model: string): Promise<number | null> {
    try {
      return (await this.capability(model)).maximumTokens;
    } catch (error) {
      if (this.disposed) throw error;
      this.log({ source: "CLAUDE", subject: `${model} native context window`, status: "unavailable", detail: "launching without a window", error });
      return null;
    }
  }

  private async capabilities(models: string[]) {
    const found: WorkbenchModelContextCapability[] = [];
    let next = 0;
    const work = async () => {
      while (next < models.length) {
        const model = models[next++];
        try {
          found.push(await this.capability(model));
        } catch (error) {
          if (this.disposed) throw error;
          this.log({ source: "CLAUDE", subject: `${model} context window`, status: "unavailable", detail: "keeping Claude's native window", error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(WINDOW_PROBE_CONCURRENCY, models.length) }, work));
    return found;
  }

  private capability(model: string) {
    let read = this.windows.get(model);
    if (!read) {
      read = Promise.all([this.window(model, {}), this.window(model, { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" })])
        .then(([native, standard]) => ({
          model, defaultTokens: native, minimumTokens: Math.min(standard, native), maximumTokens: native,
        }));
      const cached = read;
      this.windows.set(model, cached);
      cached.catch(() => { if (this.windows.get(model) === cached) this.windows.delete(model); });
    }
    return read;
  }

  private async window(model: string, env: NodeJS.ProcessEnv) {
    const usage = await this.withControlQuery(`Claude ${model} context window`, sdkQuery => sdkQuery.getContextUsage(), { model, env });
    if (!Number.isInteger(usage.rawMaxTokens) || usage.rawMaxTokens <= 0) {
      throw new Error(`Claude reported no context window for ${model}.`);
    }
    return usage.rawMaxTokens;
  }

  private catalogue() {
    let read = this.catalogueRead;
    if (!read) {
      read = this.readCatalogue();
      const cached = read;
      this.catalogueRead = cached;
      cached.catch(() => { if (this.catalogueRead === cached) this.catalogueRead = null; });
    }
    return read;
  }

  private async readCatalogue(): Promise<WorkbenchModelOption[]> {
    const choices = await this.withControlQuery("Claude model catalogue", sdkQuery => sdkQuery.supportedModels());
    const models = new Map<string, { option: WorkbenchModelOption; rank: number }>();
    for (const choice of choices) {
      const option = modelOption(choice);
      const rank = choice.value === option.id ? 2 : choice.value === "default" ? 0 : 1;
      const existing = models.get(option.id);
      if (!existing) {
        models.set(option.id, { option, rank });
        continue;
      }
      const aliases = [...new Set([...(existing.option.aliases ?? []), ...(option.aliases ?? [])])];
      models.set(option.id, {
        option: {
          ...(rank > existing.rank ? option : existing.option),
          aliases,
          supportsFastMode: existing.option.supportsFastMode || option.supportsFastMode,
        },
        rank: Math.max(existing.rank, rank),
      });
    }
    const nativeDefault = choices.find(choice => choice.value === "default");
    const defaultId = nativeDefault?.resolvedModel ?? nativeDefault?.value ?? models.keys().next().value;
    return [...models.values()].map(({ option }) => ({ ...option, isDefault: option.id === defaultId }));
  }

  /** Concurrent reads share one control process. */
  accountLimits(): Promise<WorkbenchAccountLimits> {
    this.limitsRead ??= this.withControlQuery("Claude account limits", sdkQuery => Promise.all([
      sdkQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      sdkQuery.accountInfo(),
    ]))
      .then(([usage, account]) => claudeAccountLimits(usage, account))
      .finally(() => { this.limitsRead = null; });
    return this.limitsRead;
  }

  /** Run one control request against an idle Claude process that never receives a prompt. */
  private async withControlQuery<T>(
    name: string, operation: (sdkQuery: Query) => Promise<T>, launch: { model?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<T> {
    if (this.disposed) throw new Error(`${name} is closing.`);
    const lifetime = new AbortController();
    // dxlint-ignore es-require-yield -- generator waits for abort
    async function* idlePrompt(): AsyncGenerator<SDKUserMessage> {
      if (!lifetime.signal.aborted) {
        await new Promise<void>(resolve => lifetime.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
    }
    const env = { ...claudeEnvironment(process.env.WORKBENCH_CLAUDE_FAKE_ENDPOINT), ...launch.env };
    const sdkQuery = this.createQuery({
      prompt: idlePrompt(),
      options: {
        abortController: lifetime,
        pathToClaudeCodeExecutable: this.resolveExecutable(),
        ...(launch.model ? { model: launch.model } : {}),
        env,
        settingSources: ["user"],
        tools: [],
      },
    });
    this.active.set(sdkQuery, lifetime);
    try {
      return await operation(sdkQuery);
    } finally {
      const stillActive = this.active.delete(sdkQuery);
      lifetime.abort();
      if (stillActive) sdkQuery.close();
    }
  }
}
