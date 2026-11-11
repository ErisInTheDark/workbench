/*
 * Exports:
 * - openCodeModelOption: expose native model metadata and selectable Workbench rollover context.
 * - openCodeAccountLimits: map credential-free Go and Command Code quota into separate named, model-selected snapshots.
 * - default OpenCodeProvider: bind graph-owned OpenCode capabilities, including integration sign-in, to the daemon provider contract.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import OpenCodeToolsController from "./OpenCodeToolsController";
import createWorkbenchSandboxShell, { WORKBENCH_SANDBOX_SHELL_REQUIRES } from "../../exec/WorkbenchSandboxShell";
import { logProcess } from "workbench-shared/process/process-log";
import type {
  WorkbenchAccountIdentity,
  WorkbenchAccountLimits,
  WorkbenchRateLimitSnapshot,
} from "workbench-shared/workbench/provider/provider-account";
import type { CommandCodeQuota, CommandCodeQuotaResult, OpenCodeGoQuota, OpenCodeGoQuotaResult } from "./opencode-workbench-rpc";
import { openCodeWorkbenchRpc } from "./opencode-workbench-rpc";
import type OpenCodeServiceController from "./OpenCodeServiceController";
import OpenCodeSignInController from "./OpenCodeSignInController";
import ProviderSignInSession from "../ProviderSignInSession";
import { contextWindowFloor } from "workbench-shared/workbench/thread/thread-profile";

const OPEN_CODE_CONTEXT_MINIMUM = 51_000;

export function openCodeModelOption(
  model: Pick<Awaited<ReturnType<OpenCodeServiceController["readModelCatalog"]>>["models"][number],
    "id" | "providerID" | "modelID" | "name" | "family" | "enabled" | "status" | "variants" | "capabilities" | "limit">,
  defaultModelId?: string,
) {
  const contextWindow = {
    defaultTokens: model.limit.context,
    minimumTokens: Math.min(OPEN_CODE_CONTEXT_MINIMUM, model.limit.context),
    maximumTokens: model.limit.context,
  };
  return {
    id: `${model.providerID}/${model.modelID}`, displayName: model.name, description: model.family ?? "",
    hidden: !model.enabled || model.status === "deprecated", isDefault: defaultModelId === model.id,
    supportsPersonality: false, supportsReasoningEffort: model.variants.length > 0,
    supportedReasoningEfforts: model.variants.map(variant => variant.id), defaultReasoningEffort: null,
    supportsVision: model.capabilities.input.includes("image"), supportsFastMode: false,
    inputModalities: [...model.capabilities.input], maxContextWindowTokens: model.limit.context,
    contextWindow: contextWindow.maximumTokens > contextWindowFloor(contextWindow) ? contextWindow : null,
    additionalSpeedTiers: [], policyState: null, billingMultiplier: null,
  };
}

/** Each quota source is named by the OpenCode provider whose models spend it. */
const GO_LIMIT_ID = "opencode-go";
const COMMAND_CODE_LIMIT_ID = "commandcode";
const FIVE_HOURS_MINS = 300;
const WEEK_MINS = 10_080;
const GO_MONTH_MINS = 43_200;

const seconds = (ms: number | null) => ms === null ? null : Math.floor(ms / 1_000);

function openCodeGoSnapshot(quota: OpenCodeGoQuota): WorkbenchRateLimitSnapshot {
  const window = (kind: "rolling" | "weekly" | "monthly", duration: number) => {
    const value = quota.windows[kind];
    return value ? { usedPercent: value.percent, windowDurationMins: duration, resetsAt: seconds(value.resetsAt) } : null;
  };
  return {
    limitId: GO_LIMIT_ID,
    limitName: "OpenCode Go",
    primary: window("rolling", FIVE_HOURS_MINS),
    secondary: window("weekly", WEEK_MINS),
    tertiary: window("monthly", GO_MONTH_MINS),
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: "go",
    rateLimitReachedType: Object.entries(quota.windows).find(([, value]) => value && value.percent >= 100)?.[0] ?? null,
  };
}

function commandCodeSnapshot(quota: CommandCodeQuota): WorkbenchRateLimitSnapshot {
  const rolling = (value: CommandCodeQuota["fiveHour"], duration: number) =>
    value ? { usedPercent: value.usedPercent, windowDurationMins: duration, resetsAt: seconds(value.resetsAt) } : null;
  return {
    limitId: COMMAND_CODE_LIMIT_ID,
    limitName: "Command Code",
    primary: rolling(quota.fiveHour, FIVE_HOURS_MINS),
    secondary: rolling(quota.weekly, WEEK_MINS),
    tertiary: quota.monthly
      ? {
        usedPercent: quota.monthly.usedPercent, windowDurationMins: quota.monthly.periodMins,
        resetsAt: seconds(quota.monthly.renewsAt), label: "Monthly",
      }
      : null,
    credits: quota.purchasedCredits === null ? null
      : { hasCredits: quota.purchasedCredits > 0, unlimited: false, balance: quota.purchasedCredits.toFixed(2) },
    individualLimit: null,
    spendControlReached: null,
    planType: quota.plan,
    // Included-credit windows can be bypassed by extra credits, so only upstream refusals say a turn is capped.
    rateLimitReachedType: null,
    ...quota.stale ? { stale: true } : {},
  };
}

/**
 * Go and Command Code are separate accounts read independently: whichever answered is shown, each with its own
 * account, and Go stays the default for callers that cannot name a model.
 */
export function openCodeAccountLimits(sources: {
  go: OpenCodeGoQuotaResult;
  commandCode: CommandCodeQuotaResult;
}): WorkbenchAccountLimits {
  const snapshots: [string, WorkbenchRateLimitSnapshot, WorkbenchAccountIdentity | null][] = [];
  if (sources.go.ok) {
    const { accountFingerprint, accountLabel } = sources.go.quota;
    snapshots.push([GO_LIMIT_ID, openCodeGoSnapshot(sources.go.quota),
      accountFingerprint ? { fingerprint: accountFingerprint, label: accountLabel ?? null } : null]);
  }
  if (sources.commandCode.ok) {
    const { accountFingerprint, accountLabel } = sources.commandCode.quota;
    snapshots.push([COMMAND_CODE_LIMIT_ID, commandCodeSnapshot(sources.commandCode.quota),
      { fingerprint: accountFingerprint, label: accountLabel }]);
  }
  const preferred = snapshots[0];
  if (!preferred) {
    throw new Error([sources.go, sources.commandCode].flatMap(result => result.ok ? [] : [result.error.message]).join(" "));
  }
  return {
    preferredLimitId: preferred[0],
    rateLimits: preferred[1],
    rateLimitsByLimitId: Object.fromEntries(snapshots.map(([limitId, snapshot]) => [limitId, snapshot])),
    identity: preferred[2],
    identitiesByLimitId: Object.fromEntries(snapshots.flatMap(([limitId, , identity]) => identity ? [[limitId, identity]] : [])),
    limitIdByModelProvider: { [GO_LIMIT_ID]: GO_LIMIT_ID, [COMMAND_CODE_LIMIT_ID]: COMMAND_CODE_LIMIT_ID },
  };
}

/** A companion that predates a method, or a failed call, is one source's failure, never the other's. */
async function settledQuota<T extends OpenCodeGoQuotaResult | CommandCodeQuotaResult>(
  name: string,
  read: () => Promise<T>,
): Promise<T | Extract<T, { ok: false }>> {
  let result: T | Extract<T, { ok: false }>;
  try {
    result = await read();
  } catch (error) {
    logProcess({ source: "OPENCODE", subject: `${name} quota read`, status: "failed", error });
    return { ok: false, error: { kind: "request", message: `${name} quota read failed.` } } as Extract<T, { ok: false }>;
  }
  // A missing credential is a disconnected source, not a failure worth logging.
  if (!result.ok && result.error.kind !== "credential") {
    logProcess({ source: "OPENCODE", subject: `${name} quota read`, status: "failed", error: new Error(result.error.message) });
  }
  return result;
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (context, { get }) => {
    const service = get("openCodeService");
    const modelCatalog = get("openCodeModelCatalog");
    const threads = get("openCodeThreadOperations");
    const tools = new OpenCodeToolsController({
      contextRollover: threads.contextRolloverTool,
      currentTurn: nativeThreadId => threads.currentTurn(nativeThreadId),
      transcript: {
        start: (input, context, caller) => threads.startToolTranscript(input, context, caller),
        finish: (reference, result) => threads.finishToolTranscript(reference, result),
      },
      resolveCaller: (nativeThreadId, signal) => threads.resolveToolCaller(nativeThreadId, signal),
      prepareExecution: createWorkbenchSandboxShell(context, { get }),
    });
    const signIn = new ProviderSignInSession({
      provider: "opencode",
      adapter: new OpenCodeSignInController(() => service.acquire()),
    });
    return {
      registrations: {
        openCodeProvider: {
          threads,
          context: threads.context,
          interactions: threads.interactions,
          browse: threads.browse,
          tools,
          account: {
            limits: {
              read: async () => {
                const rpc = (await service.acquire()).rpc(openCodeWorkbenchRpc);
                const [go, commandCode] = await Promise.all([
                  settledQuota("OpenCode Go", () => rpc.goQuota({})),
                  settledQuota("Command Code", () => rpc.commandCodeQuota({})),
                ]);
                return openCodeAccountLimits({ go, commandCode });
              },
            },
            signIn,
          },
          configuration: {
            modelContext: {
              read: async () => {
                const catalog = await modelCatalog.read();
                return catalog.models.flatMap(model => {
                  const option = openCodeModelOption(model, catalog.defaultModel?.id);
                  return option.contextWindow ? [{ model: option.id, ...option.contextWindow }] : [];
                });
              },
            },
            models: {
              read: async () => {
                const catalog = await modelCatalog.read();
                return catalog.models.map(model => openCodeModelOption(model, catalog.defaultModel?.id));
              },
            },
            guidance: { contains: async sections => sections.map(() => false) },
          },
        },
      },
      start: () => undefined,
      dispose: () => signIn.dispose(),
    };
  },
  description: "Reload the OpenCode provider definition.",
  lifecycle: "atomic",
  provides: ["openCodeProvider"],
  requires: ["openCodeService", "openCodeModelCatalog", "openCodeThreadOperations", ...WORKBENCH_SANDBOX_SHELL_REQUIRES],
  safeAll: true,
  scope: "server:opencode/def",
});
