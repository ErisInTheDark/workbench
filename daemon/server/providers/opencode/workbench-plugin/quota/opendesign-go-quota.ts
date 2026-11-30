/*
 * Exports:
 * - readOpenDesignGoQuota: read the Design Plan windows and wallet of the account OpenCode binds OpenDesign Go models to,
 *   normalised without exposing its keys; only the account sign-in carries the control key the plan reads need.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import providerAccountFingerprint from "../../../provider-account-fingerprint";
import { OpenDesignGoQuotaSchema, type OpenDesignGoQuotaResult } from "../../opencode-workbench-rpc";
import { OPENDESIGN_CONTROL_URL } from "../opendesign/opendesign-device-sign-in";
import type { OpenCodeProviderCredential } from "./provider-credential";

const amount = z.union([z.string(), z.number()]);
const workspaceSchema = z.object({ activeWorkspaceId: z.string().optional(), workspaceId: z.string().optional() });
const snapshotSchema = z.object({
  owner: z.object({ displayName: z.string().optional() }).loose().optional(),
  wallet: z.object({ balanceUsd: amount.optional() }).loose().nullish(),
  designPlanWindows: z.array(z.object({
    windowStart: z.iso.datetime(),
    resetsAt: z.iso.datetime(),
    remainingCredits: amount,
    limitCredits: amount,
  }).loose()).nullish(),
});

const failure = (kind: "credential" | "request" | "response", message: string): OpenDesignGoQuotaResult =>
  ({ ok: false, error: { kind, message } });

export async function readOpenDesignGoQuota(options: {
  fetch?: typeof fetch;
  now?: () => number;
  resolveCredential(): Promise<OpenCodeProviderCredential | undefined>;
  signal?: AbortSignal;
}): Promise<OpenDesignGoQuotaResult> {
  const observedAt = (options.now ?? Date.now)();
  let credential: OpenCodeProviderCredential | undefined;
  try {
    credential = await options.resolveCredential();
  } catch {
    return failure("credential", "OpenDesign Go credential resolution failed.");
  }
  if (!credential) return failure("credential", "OpenDesign Go has no available credential.");
  const control = credential.metadata.control;
  if (!control) return failure("credential", "OpenDesign Go usage needs the Open Design account sign-in.");

  const read = async (path: string, headers: Record<string, string> = {}) => {
    const response = await (options.fetch ?? fetch)(`${OPENDESIGN_CONTROL_URL}${path}`, {
      headers: { accept: "application/json", authorization: `Bearer ${control}`, ...headers },
      signal: options.signal,
    });
    return { status: response.status, ok: response.ok, body: await response.json().catch(() => null) };
  };
  let workspaceRead: Awaited<ReturnType<typeof read>>;
  let snapshotRead: Awaited<ReturnType<typeof read>>;
  let workspaceId: string;
  try {
    workspaceRead = await read("/api/v1/workspaces/current");
    if (workspaceRead.status === 401 || workspaceRead.status === 403) {
      return failure("response", "Open Design rejected the account sign-in; sign in again.");
    }
    const workspace = conformToZodSchema(workspaceSchema, workspaceRead.body);
    const id = workspace.success ? workspace.data.activeWorkspaceId || workspace.data.workspaceId : undefined;
    if (!workspaceRead.ok || !id) return failure("response", `Open Design workspace read failed (${workspaceRead.status}).`);
    workspaceId = id;
    snapshotRead = await read(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/snapshot`, { "x-vela-workspace-id": workspaceId });
  } catch {
    return failure("request", "OpenDesign Go usage request failed.");
  }
  if (snapshotRead.status === 401 || snapshotRead.status === 403) {
    return failure("response", "Open Design rejected the account sign-in; sign in again.");
  }
  const snapshot = conformToZodSchema(snapshotSchema, snapshotRead.body);
  if (!snapshotRead.ok || !snapshot.success) return failure("response", `OpenDesign Go usage request failed (${snapshotRead.status}).`);
  const windows = (snapshot.data.designPlanWindows ?? []).flatMap(window => {
    const limit = Number(window.limitCredits);
    const remaining = Number(window.remainingCredits);
    const start = Date.parse(window.windowStart);
    const resetsAt = Date.parse(window.resetsAt);
    const durationMins = Math.round((resetsAt - start) / 60_000);
    if (!(limit > 0) || !Number.isFinite(remaining) || !(durationMins > 0)) return [];
    return [{ durationMins, usedPercent: Math.min(100, Math.max(0, (limit - remaining) / limit * 100)), resetsAt }];
  });
  const wallet = Number(snapshot.data.wallet?.balanceUsd);
  const walletUsd = Number.isFinite(wallet) && wallet >= 0 ? wallet : null;
  if (!windows.length && walletUsd === null) return failure("response", "OpenDesign Go returned no plan windows or wallet.");
  const quota = OpenDesignGoQuotaSchema.safeParse({
    accountFingerprint: providerAccountFingerprint("opendesign", credential.metadata.uid ?? control),
    accountLabel: credential.metadata.email ?? snapshot.data.owner?.displayName ?? null,
    observedAt,
    windows,
    walletUsd,
  });
  return quota.success ? { ok: true, quota: quota.data } : failure("response", "OpenDesign Go returned invalid quota data.");
}
