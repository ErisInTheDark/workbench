/*
 * Exports:
 * - readSyntheticQuota: read Synthetic's weekly credit bucket with the credential OpenCode binds Synthetic models to,
 *   normalised without exposing that credential.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import providerAccountFingerprint from "../../../provider-account-fingerprint";
import { SyntheticQuotaSchema, type SyntheticQuotaResult } from "../../opencode-workbench-rpc";
import type { OpenCodeProviderCredential } from "./provider-credential";

/** Only the weekly plan bucket limits turns; the legacy request counter and search quota do not. */
const quotaResponseSchema = z.object({
  planWeeklyLimit: z.object({
    nextRegenAt: z.iso.datetime(),
    percentRemaining: z.number().finite(),
    nextRegenPercent: z.number().finite().positive(),
  }),
});

const failure = (kind: "credential" | "request" | "response", message: string): SyntheticQuotaResult =>
  ({ ok: false, error: { kind, message } });

export async function readSyntheticQuota(options: {
  fetch?: typeof fetch;
  now?: () => number;
  resolveCredential(): Promise<OpenCodeProviderCredential | undefined>;
  signal?: AbortSignal;
}): Promise<SyntheticQuotaResult> {
  const observedAt = (options.now ?? Date.now)();
  let credential: OpenCodeProviderCredential | undefined;
  try {
    credential = await options.resolveCredential();
  } catch {
    return failure("credential", "Synthetic credential resolution failed.");
  }
  if (!credential) return failure("credential", "Synthetic has no available credential.");
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)("https://api.synthetic.new/v2/quotas", {
      headers: { authorization: `Bearer ${credential.token}` },
      signal: options.signal,
    });
  } catch {
    return failure("request", "Synthetic quota request failed.");
  }
  if (response.status === 401 || response.status === 403) return failure("response", "Synthetic rejected its API key.");
  if (!response.ok) return failure("response", `Synthetic quota request failed (${response.status}).`);
  const body = conformToZodSchema(quotaResponseSchema, await response.json().catch(() => null));
  if (!body.success) return failure("response", "Synthetic returned invalid quota data.");
  const weekly = body.data.planWeeklyLimit;
  const quota = SyntheticQuotaSchema.safeParse({
    accountFingerprint: providerAccountFingerprint("synthetic", credential.token),
    observedAt,
    weekly: {
      usedPercent: Math.min(100, Math.max(0, 100 - weekly.percentRemaining)),
      nextRefillAt: Date.parse(weekly.nextRegenAt),
      refillPercent: Math.min(100, weekly.nextRegenPercent),
    },
  });
  return quota.success ? { ok: true, quota: quota.data } : failure("response", "Synthetic returned invalid quota data.");
}
