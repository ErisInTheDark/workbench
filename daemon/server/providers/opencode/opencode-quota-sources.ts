/*
 * Exports:
 * - OpenCodeQuotaRpc: the companion quota methods the sources read.
 * - OpenCodeQuotaOutcome: one source's read: its snapshot and account, or why it has none.
 * - readOpenCodeQuotaSources: read every quota source independently; a failing or missing method fails only its source.
 * - openCodeAccountLimits: combine source outcomes into separate, model-selected sources, failing only when none answered, as
 *   disconnected when none has a credential.
 */
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import { WorkbenchAccountDisconnectedError } from "../WorkbenchAccountLimitsController";
import type {
  WorkbenchAccountIdentity, WorkbenchAccountLimits, WorkbenchRateLimitSnapshot,
} from "workbench-shared/workbench/provider/provider-account";
import { RATE_LIMIT_WINDOWS, rateLimitWindow, rateLimitWindowKind } from "../rate-limit-windows";
import type {
  CommandCodeQuota, CommandCodeQuotaResult, OpenCodeGoQuota, OpenCodeGoQuotaResult, OpenDesignGoQuota, OpenDesignGoQuotaResult,
  SyntheticQuota, SyntheticQuotaResult,
} from "./opencode-workbench-rpc";

export interface OpenCodeQuotaRpc {
  goQuota(input: Record<string, never>): Promise<OpenCodeGoQuotaResult>;
  commandCodeQuota(input: Record<string, never>): Promise<CommandCodeQuotaResult>;
  syntheticQuota(input: Record<string, never>): Promise<SyntheticQuotaResult>;
  openDesignGoQuota(input: Record<string, never>): Promise<OpenDesignGoQuotaResult>;
}

type Failure = { ok: false; error: { kind: "credential" | "request" | "response"; message: string } };
type Read = { rateLimits: WorkbenchRateLimitSnapshot; identity: WorkbenchAccountIdentity | null };
export type OpenCodeQuotaOutcome = ({ ok: true } & Read) | Failure;

interface Source {
  /** The OpenCode provider whose models spend this quota, which also names the quota. */
  limitId: string;
  name: string;
  read: (rpc: OpenCodeQuotaRpc) => Promise<Failure | { ok: true; read: Read }>;
}

function source<Quota>(limitId: string, name: string, call: (rpc: OpenCodeQuotaRpc) => Promise<{ ok: true; quota: Quota } | Failure>,
  map: (quota: Quota, base: Pick<WorkbenchRateLimitSnapshot, "limitId" | "limitName">) => Read): Source {
  return {
    limitId, name,
    read: async rpc => {
      const result = await call(rpc);
      return result.ok ? { ok: true, read: map(result.quota, { limitId, limitName: name }) } : result;
    },
  };
}

const goSnapshot = (quota: OpenCodeGoQuota, base: Pick<WorkbenchRateLimitSnapshot, "limitId" | "limitName">): Read => {
  const window = (kind: Parameters<typeof rateLimitWindow>[0], value: OpenCodeGoQuota["windows"]["weekly"]) =>
    value ? [rateLimitWindow(kind, { usedPercent: value.percent, resetsAt: value.resetsAt })] : [];
  return {
    rateLimits: {
      ...base, extraCredits: null, capped: false, stale: false,
      windows: [
        ...window(RATE_LIMIT_WINDOWS.fiveHour, quota.windows.rolling),
        ...window(RATE_LIMIT_WINDOWS.weekly, quota.windows.weekly),
        ...window(RATE_LIMIT_WINDOWS.monthly, quota.windows.monthly),
      ],
    },
    identity: quota.accountFingerprint ? { fingerprint: quota.accountFingerprint, label: quota.accountLabel ?? null } : null,
  };
};

const commandCodeSnapshot = (quota: CommandCodeQuota, base: Pick<WorkbenchRateLimitSnapshot, "limitId" | "limitName">): Read => {
  const rolling = (kind: Parameters<typeof rateLimitWindow>[0], value: CommandCodeQuota["fiveHour"]) =>
    value ? [rateLimitWindow(kind, value)] : [];
  return {
    rateLimits: {
      ...base,
      windows: [
        ...rolling(RATE_LIMIT_WINDOWS.fiveHour, quota.fiveHour),
        ...rolling(RATE_LIMIT_WINDOWS.weekly, quota.weekly),
        ...quota.monthly ? [rateLimitWindow(RATE_LIMIT_WINDOWS.monthly, {
          usedPercent: quota.monthly.usedPercent, resetsAt: quota.monthly.renewsAt, durationMins: quota.monthly.periodMins,
        })] : [],
      ],
      extraCredits: quota.purchasedCredits,
      // Included-credit windows can be bypassed by extra credits, so only upstream refusals say a turn is capped.
      capped: false,
      stale: quota.stale,
    },
    identity: { fingerprint: quota.accountFingerprint, label: quota.accountLabel },
  };
};

/** The whole weekly limit regenerates over one week, so each step's interval follows from its share. */
const syntheticSnapshot = (quota: SyntheticQuota, base: Pick<WorkbenchRateLimitSnapshot, "limitId" | "limitName">): Read => ({
  rateLimits: {
    ...base, extraCredits: null, capped: false, stale: false,
    windows: [rateLimitWindow(RATE_LIMIT_WINDOWS.weekly, {
      usedPercent: quota.weekly.usedPercent,
      resetsAt: quota.weekly.nextRefillAt,
      refill: {
        percent: quota.weekly.refillPercent,
        everyMins: RATE_LIMIT_WINDOWS.weekly.durationMins * quota.weekly.refillPercent / 100,
      },
    })],
  },
  identity: { fingerprint: quota.accountFingerprint, label: null },
});

const openDesignGoSnapshot = (quota: OpenDesignGoQuota, base: Pick<WorkbenchRateLimitSnapshot, "limitId" | "limitName">): Read => ({
  rateLimits: {
    ...base, capped: false, stale: false,
    windows: quota.windows.map(window => rateLimitWindow(rateLimitWindowKind(window.durationMins, "allowance"), window)),
    extraCredits: quota.walletUsd,
  },
  identity: { fingerprint: quota.accountFingerprint, label: quota.accountLabel },
});

/** Go first, so callers that cannot name a model keep it as before. */
const SOURCES: readonly Source[] = [
  source("opencode-go", "OpenCode Go", rpc => rpc.goQuota({}), goSnapshot),
  source("commandcode", "Command Code", rpc => rpc.commandCodeQuota({}), commandCodeSnapshot),
  source("synthetic", "Synthetic", rpc => rpc.syntheticQuota({}), syntheticSnapshot),
  source("opendesign-go", "OpenDesign Go", rpc => rpc.openDesignGoQuota({}), openDesignGoSnapshot),
];

/** A companion that predates a method, or a failed call, is one source's failure, never another's. */
export async function readOpenCodeQuotaSources(rpc: OpenCodeQuotaRpc, log: ProcessLogPort = logProcess): Promise<OpenCodeQuotaOutcome[]> {
  return Promise.all(SOURCES.map(async ({ name, read }): Promise<OpenCodeQuotaOutcome> => {
    let result: Awaited<ReturnType<Source["read"]>>;
    try {
      result = await read(rpc);
    } catch (error) {
      log({ source: "OPENCODE", subject: `${name} quota read`, status: "failed", error });
      return { ok: false, error: { kind: "request", message: `${name} quota read failed.` } };
    }
    if (result.ok) return { ok: true, ...result.read };
    // A missing credential is a disconnected source, not a failure worth logging.
    if (result.error.kind !== "credential") {
      log({ source: "OPENCODE", subject: `${name} quota read`, status: "failed", error: new Error(result.error.message) });
    }
    return result;
  }));
}

export function openCodeAccountLimits(outcomes: readonly OpenCodeQuotaOutcome[]): WorkbenchAccountLimits {
  const sources = outcomes.flatMap(outcome => outcome.ok ? [{ rateLimits: outcome.rateLimits, identity: outcome.identity }] : []);
  if (!sources.length) {
    const message = outcomes.flatMap(outcome => outcome.ok ? [] : [outcome.error.message]).join(" ");
    throw outcomes.every(outcome => !outcome.ok && outcome.error.kind === "credential")
      ? new WorkbenchAccountDisconnectedError(message) : new Error(message);
  }
  return {
    sources,
    preferredLimitId: sources[0]!.rateLimits.limitId,
    limitIdByModelProvider: Object.fromEntries(SOURCES.map(({ limitId }) => [limitId, limitId])),
  };
}
