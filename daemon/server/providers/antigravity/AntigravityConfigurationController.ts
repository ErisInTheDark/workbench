/*
 * Exports:
 * - antigravityModelOptions: the models and thinking levels a session's config options offer, as Workbench model choices.
 * - default AntigravityConfigurationController: read Antigravity's model choices from one probe session per provider lifetime
 *   (until a forced refresh or account change) and the account's quota through `agy usage --json`, at most once per 5 minutes.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { WorkbenchListModelsOptions } from "workbench-shared/types";
import type { WorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import type { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import AcpClient, { configValues, readConfigOptions, type AcpConfigOption } from "./acp-protocol";
import {
  ANTIGRAVITY_SIGNED_OUT, antigravityAcpArgs, antigravityEnvironment, authenticateAntigravity, runAntigravityCommand,
} from "./antigravity-process";
import { antigravityAccountLimits, readAntigravityUsage, type AntigravityUsage } from "./antigravity-usage";
import type AntigravitySessionHost from "./AntigravitySessionHost";

export function antigravityModelOptions(options: readonly AcpConfigOption[]): WorkbenchModelOption[] {
  const model = options.find(option => option.id === "model");
  const thought = options.find(option => option.id === "thought_level" || option.category === "thought_level");
  const efforts = configValues(thought).map(entry => entry.value);
  const current = model?.type === "select" ? model.currentValue : null;
  return configValues(model).map(entry => ({
    id: entry.value, aliases: [], displayName: entry.name, description: entry.description ?? "", hidden: false,
    isDefault: entry.value === current, supportsPersonality: false, supportsReasoningEffort: efforts.length > 0,
    supportedReasoningEfforts: efforts, defaultReasoningEffort: thought?.type === "select" ? thought.currentValue : null,
    supportsVision: true, supportsFastMode: false, inputModalities: ["text", "image"], maxContextWindowTokens: null,
    contextWindow: null, additionalSpeedTiers: [], policyState: null, billingMultiplier: null,
  }));
}

const NO_LIMITS: WorkbenchAccountLimits = { sources: [], preferredLimitId: null, limitIdByModelProvider: null };
/**
 * Every `agy usage` launches agy, so its answer serves every reader for t3code's interval
 * (apps/server/src/provider/AntigravityProvider.ts `USAGE_REFRESH_INTERVAL_MS`), whatever their own cadence.
 */
const USAGE_READ_INTERVAL_MS = 5 * 60_000;

export default class AntigravityConfigurationController {
  /**
   * One probe session per provider lifetime: every uncached read would start agy. A signed-out probe stays too, so a signed-out
   * daemon does not keep asking Google until a recheck or account change; other failures are dropped so a later read retries.
   */
  private catalogue: Promise<WorkbenchModelOption[]> | null = null;
  private usage: { at: number; read: Promise<AntigravityUsage> } | null = null;
  private readonly lifetime = new AbortController();

  constructor(private readonly options: {
    sessions: AntigravitySessionHost;
    resolveExecutable: () => string;
    prepareHome: () => Promise<string>;
    logRoot: string;
    runCommand?: typeof runAntigravityCommand;
    now?: () => number;
  }) {}

  dispose() {
    this.lifetime.abort(new Error("Antigravity configuration is reloading."));
    this.catalogue = null;
    this.usage = null;
  }

  accountChanged() {
    this.catalogue = null;
    this.usage = null;
  }

  async models({ forceRefresh = false }: WorkbenchListModelsOptions = {}) {
    if (forceRefresh) this.catalogue = null;
    if (!this.catalogue) {
      const read = this.probe();
      this.catalogue = read;
      read.catch((error: unknown) => {
        if (this.catalogue === read && !(error instanceof Error && error.message === ANTIGRAVITY_SIGNED_OUT)) this.catalogue = null;
      });
    }
    return await this.catalogue;
  }

  /** A probe `session/new`, as t3code's health check opens one, read for its model and thinking options. */
  private async probe() {
    const scope = `probe:${randomUUID()}`;
    const env = antigravityEnvironment({ geminiHome: await this.options.prepareHome() });
    const process = this.options.sessions.launch({
      scope, executable: this.options.resolveExecutable(),
      args: antigravityAcpArgs(path.join(this.options.logRoot, "probe.log")), cwd: os.homedir(), env,
    });
    try {
      const client = new AcpClient(process);
      const signal = this.lifetime.signal;
      await authenticateAntigravity(client, process, env, await client.initialize("1", signal), signal);
      const setup = await client.newSession({ cwd: os.homedir(), mcpServers: [] }, signal);
      return antigravityModelOptions(readConfigOptions(setup.configOptions ?? []));
    } finally {
      await process.close();
    }
  }

  /** The signed-in account and its quota; signed out, there is none. */
  async accountLimits(): Promise<WorkbenchAccountLimits> {
    const usage = await this.readUsage();
    return usage.kind === "usage" ? antigravityAccountLimits(usage) : NO_LIMITS;
  }

  /**
   * The account's usage, read at most once per interval; every run's outcome, a failure included, serves until it ends. With no
   * runtime installed nothing runs, so nothing is kept.
   */
  async readUsage() {
    const executable = this.options.resolveExecutable();
    const now = (this.options.now ?? Date.now)();
    if (!this.usage || now - this.usage.at >= USAGE_READ_INTERVAL_MS) this.usage = { at: now, read: this.runUsage(executable) };
    return await this.usage.read;
  }

  private async runUsage(executable: string) {
    const scratch = await mkdtemp(path.join(os.tmpdir(), "workbench-agy-usage-"));
    try {
      const log = path.join(scratch, "usage.log");
      const run = await (this.options.runCommand ?? runAntigravityCommand)(
        executable, "usage", ["--log-file", log],
        antigravityEnvironment({ geminiHome: await this.options.prepareHome() }), this.lifetime.signal,
      );
      return readAntigravityUsage(run, await readFile(log, "utf8").catch(() => ""));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
