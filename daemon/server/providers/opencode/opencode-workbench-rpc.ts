/*
 * Exports:
 * - OpenCodeGoQuotaSchema/OpenCodeGoQuota: normalised credential-free Go quota facts.
 * - OpenCodeGoQuotaResultSchema/OpenCodeGoQuotaResult: bounded quota success or failure facts.
 * - CommandCodeQuotaSchema/CommandCodeQuota: normalised credential-free Command Code included and extra credits.
 * - CommandCodeQuotaResultSchema/CommandCodeQuotaResult: bounded Command Code quota success or failure facts.
 * - SyntheticQuotaSchema/SyntheticQuota: normalised credential-free Synthetic weekly bucket and its refills.
 * - SyntheticQuotaResultSchema/SyntheticQuotaResult: bounded Synthetic quota success or failure facts.
 * - OpenDesignGoQuotaSchema/OpenDesignGoQuota: normalised credential-free OpenDesign Go plan windows and wallet.
 * - OpenDesignGoQuotaResultSchema/OpenDesignGoQuotaResult: bounded OpenDesign Go quota success or failure facts.
 * - openCodeWorkbenchRpc: typed private RPC between the companion and daemon adapter.
 * - OpenCodePatchObservationSchema/OpenCodePatchObservation: transient request-fenced file previews.
 * - OpenCodeToolContextSchema/OpenCodeToolContext: exact companion child and parent identities.
 * - OpenCodeFileClaimRequestSchema/OpenCodeFileClaimResultSchema: native mutation admission messages.
 * - OPENCODE_WORKBENCH_NAMESPACE/OPENCODE_WORKBENCH_DIRECT_NAMESPACE: companion tool namespaces for nested code-mode and direct wb tools.
 * - isOpenCodeWorkbenchToolName: whether a native OpenCode tool name belongs to a companion-registered wb tool.
 * - OPENCODE_COMMENTARY_TOOL_NAME: direct companion tool whose `text` input is the agent's exact user-visible commentary.
 * - OPENCODE_END_TURN_TOOL_NAME: direct companion tool that ends a managed turn; its `wbex_` name keeps it managed-only and unrecorded.
 * - isOpenCodeTaskStatusCall: whether a succeeded companion call set the task status, so the agent may end its turn.
 * - isOpenCodeEventSubscribeCall: whether a succeeded companion call subscribed to MCP events, so later turns may end without a status.
 */
import { z } from "workbench-shared/schema";
import { ToolPatchPreviewFileSchema } from "workbench-shared/workbench/thread/tool-patch-preview";
import { WORKBENCH_USER_MESSAGE_TOOL_NAME } from "../../agent/workbench-user-message-tool";

export const OPENCODE_WORKBENCH_NAMESPACE = "wb";
export const OPENCODE_WORKBENCH_DIRECT_NAMESPACE = "wbex";
/** Named like a direct wb tool, but the companion answers it locally; its input renders as commentary. */
export const OPENCODE_COMMENTARY_TOOL_NAME = `${OPENCODE_WORKBENCH_DIRECT_NAMESPACE}_${WORKBENCH_USER_MESSAGE_TOOL_NAME}`;
export const OPENCODE_END_TURN_TOOL_NAME = `${OPENCODE_WORKBENCH_DIRECT_NAMESPACE}_end_turn`;
/** Workbench resumes a turn that ends before a thread_state call setting a status succeeds. */
export function isOpenCodeTaskStatusCall(name: string, input: unknown) {
  return name === "thread_state" && !!input && typeof input === "object" && "status" in input && input.status !== undefined;
}

/** A thread that subscribed to MCP events may end turns without a status; deferred, so it usually runs through `mcp_call` on `wb`. */
export function isOpenCodeEventSubscribeCall(name: string, input: unknown) {
  if (name === "mcp_subscribe") return true;
  const call = input && typeof input === "object" ? input as Record<string, unknown> : null;
  return name === "mcp_call" && call?.server === "wb" && call.tool === "mcp_subscribe";
}

/** Direct tools surface as `<namespace>_<name>`; Workbench records every wb call itself. */
export function isOpenCodeWorkbenchToolName(name: string) {
  return name !== OPENCODE_COMMENTARY_TOOL_NAME && [OPENCODE_WORKBENCH_NAMESPACE, OPENCODE_WORKBENCH_DIRECT_NAMESPACE]
    .some(namespace => name === namespace || name.startsWith(`${namespace}_`));
}

export const OpenCodeFileClaimRequestSchema = z.object({
  sessionID: z.string().min(1),
  resources: z.array(z.string().min(1).refine(value => !value.includes("\0"))).min(1),
});
export const OpenCodeFileClaimResultSchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true) }),
  z.object({ allowed: z.literal(false), reason: z.string().min(1).max(1000) }),
]);

export const OpenCodeToolContextSchema = z.object({
  childID: z.uuid(),
  parentID: z.string().min(1),
  assistantMessageID: z.string().min(1),
});
export type OpenCodeToolContext = z.infer<typeof OpenCodeToolContextSchema>;

const patchRequest = { sessionID: z.string(), requestID: z.string() };
export const OpenCodePatchObservationSchema = z.discriminatedUnion("kind", [
  z.object({ ...patchRequest, kind: z.literal("request") }),
  z.object({
    ...patchRequest, kind: z.literal("preview"), callID: z.string(),
    tool: z.enum(["patch", "edit", "write"]), files: z.array(ToolPatchPreviewFileSchema),
  }),
  z.object({ ...patchRequest, kind: z.literal("withdraw") }),
]);
export type OpenCodePatchObservation = z.infer<typeof OpenCodePatchObservationSchema>;

const quotaWindow = z.object({
  percent: z.number().finite().min(0).max(100),
  resetsAt: z.number().int().nonnegative(),
  status: z.string().max(80),
});

export const OpenCodeGoQuotaSchema = z.object({
  /** One-way fingerprint of the credential that read the quota; older companions omit it. */
  accountFingerprint: z.string().regex(/^[0-9a-f]{16,64}$/u).nullish(),
  /** Private display label (the Console login's email); key credentials and older companions have none. */
  accountLabel: z.string().min(1).max(320).nullish(),
  observedAt: z.number().int().nonnegative(),
  /** A window Go's response omitted or garbled is absent; the others still show. */
  windows: z.object({
    rolling: quotaWindow.optional(),
    weekly: quotaWindow.optional(),
    monthly: quotaWindow.optional(),
  }),
});
export type OpenCodeGoQuota = z.infer<typeof OpenCodeGoQuotaSchema>;

const quotaFailure = z.object({
  ok: z.literal(false),
  error: z.object({
    kind: z.enum(["credential", "request", "response"]),
    message: z.string().min(1).max(500),
  }),
});

export const OpenCodeGoQuotaResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    quota: OpenCodeGoQuotaSchema,
  }),
  quotaFailure,
]);
export type OpenCodeGoQuotaResult = z.infer<typeof OpenCodeGoQuotaResultSchema>;

const commandCodeWindow = z.object({
  usedPercent: z.number().finite().min(0).max(100),
  /** Epoch ms; null while the window has not opened. */
  resetsAt: z.number().int().nonnegative().nullable(),
});

/** Command Code's included-credit usage; absent windows are unknown, never zero. */
export const CommandCodeQuotaSchema = z.object({
  accountFingerprint: z.string().regex(/^[0-9a-f]{16,64}$/u),
  accountLabel: z.string().min(1).max(320).nullable(),
  observedAt: z.number().int().nonnegative(),
  /** The last good read, kept after a later refresh failed. */
  stale: z.boolean(),
  plan: z.string().min(1).max(80).nullable(),
  /** False on pay-as-you-go accounts, which have no rolling windows. */
  limited: z.boolean().nullable(),
  fiveHour: commandCodeWindow.nullable(),
  weekly: commandCodeWindow.nullable(),
  monthly: z.object({
    usedPercent: z.number().finite().min(0).max(100),
    /** Epoch ms of the billing period's end. */
    renewsAt: z.number().int().nonnegative().nullable(),
    /** The billing period's real length, which varies by month; null when the subscription does not say. */
    periodMins: z.number().int().positive().nullable(),
  }).nullable(),
  /** Purchased extra-credit balance in credit dollars, separate from included credits. */
  purchasedCredits: z.number().finite().nonnegative().nullable(),
});
export type CommandCodeQuota = z.infer<typeof CommandCodeQuotaSchema>;

export const CommandCodeQuotaResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), quota: CommandCodeQuotaSchema }),
  quotaFailure,
]);
export type CommandCodeQuotaResult = z.infer<typeof CommandCodeQuotaResultSchema>;

/** Synthetic's single weekly credit bucket, which refills in steps rather than resetting. */
export const SyntheticQuotaSchema = z.object({
  accountFingerprint: z.string().regex(/^[0-9a-f]{16,64}$/u),
  observedAt: z.number().int().nonnegative(),
  weekly: z.object({
    usedPercent: z.number().finite().min(0).max(100),
    /** Epoch ms of the next refill. */
    nextRefillAt: z.number().int().nonnegative(),
    /** Share of the weekly limit each refill returns. */
    refillPercent: z.number().finite().positive().max(100),
  }),
});
export type SyntheticQuota = z.infer<typeof SyntheticQuotaSchema>;

export const SyntheticQuotaResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), quota: SyntheticQuotaSchema }),
  quotaFailure,
]);
export type SyntheticQuotaResult = z.infer<typeof SyntheticQuotaResultSchema>;

/** OpenDesign Go's Design Plan windows (5h and 7d today) and the wallet turns draw on once they run out. */
export const OpenDesignGoQuotaSchema = z.object({
  accountFingerprint: z.string().regex(/^[0-9a-f]{16,64}$/u),
  accountLabel: z.string().min(1).max(320).nullable(),
  observedAt: z.number().int().nonnegative(),
  windows: z.array(z.object({
    durationMins: z.number().int().positive(),
    usedPercent: z.number().finite().min(0).max(100),
    /** Epoch ms. */
    resetsAt: z.number().int().nonnegative(),
  })).max(8),
  walletUsd: z.number().finite().nonnegative().nullable(),
});
export type OpenDesignGoQuota = z.infer<typeof OpenDesignGoQuotaSchema>;

export const OpenDesignGoQuotaResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), quota: OpenDesignGoQuotaSchema }),
  quotaFailure,
]);
export type OpenDesignGoQuotaResult = z.infer<typeof OpenDesignGoQuotaResultSchema>;

export const openCodeWorkbenchRpc = {
  id: "workbench",
  methods: {
    goQuota: {
      input: z.object({}),
      output: OpenCodeGoQuotaResultSchema,
    },
    commandCodeQuota: {
      input: z.object({}),
      output: CommandCodeQuotaResultSchema,
    },
    syntheticQuota: {
      input: z.object({}),
      output: SyntheticQuotaResultSchema,
    },
    openDesignGoQuota: {
      input: z.object({}),
      output: OpenDesignGoQuotaResultSchema,
    },
  },
  events: { patchPreview: { schema: OpenCodePatchObservationSchema } },
} as const;
