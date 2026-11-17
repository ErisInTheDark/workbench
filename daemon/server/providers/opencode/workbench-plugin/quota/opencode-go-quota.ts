/*
 * Exports:
 * - OpenCodeGoCredential: the token, org header and private account identity a Go quota read uses.
 * - resolveOpenCodeGoCredential: the credential of the integration OpenCode binds Go models to (Go key or Console login).
 * - readOpenCodeGoQuota: resolve and normalise Go quota without exposing its credential.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import providerAccountFingerprint from "../../../provider-account-fingerprint";
import { OpenCodeGoQuotaSchema, type OpenCodeGoQuotaResult } from "../../opencode-workbench-rpc";
import { resolveOpenCodeProviderCredential, type OpenCodeCredentialContext } from "./provider-credential";

const goWindowSchema = z.object({ status: z.string(), percent: z.number(), resetsAt: z.iso.datetime() });
const goQuotaResponseSchema = z.object({
  usage: z.object({
    rolling: goWindowSchema.optional(),
    weekly: goWindowSchema.optional(),
    monthly: goWindowSchema.optional(),
  }),
});

const goErrorSchema = z.object({ error: z.object({ code: z.string() }) });

/** What a Go quota read sends, plus a private account identity that survives token refreshes. */
export interface OpenCodeGoCredential {
  token: string;
  orgID: string | null;
  identity: string;
  label: string | null;
}

export async function resolveOpenCodeGoCredential(context: OpenCodeCredentialContext): Promise<OpenCodeGoCredential | undefined> {
  const credential = await resolveOpenCodeProviderCredential(context, "opencode-go");
  if (!credential) return undefined;
  const orgID = credential.metadata.orgID ?? null;
  const accountID = credential.type === "oauth" ? credential.metadata.accountID ?? null : null;
  return {
    token: credential.token, orgID,
    identity: accountID ? `${accountID}\0${orgID ?? ""}` : credential.token,
    label: credential.type === "oauth" ? credential.metadata.email ?? null : null,
  };
}

const failure = (kind: "credential" | "request" | "response", message: string): OpenCodeGoQuotaResult =>
  ({ ok: false, error: { kind, message } });

export async function readOpenCodeGoQuota(options: {
  fetch?: typeof fetch;
  now?: () => number;
  resolveCredential(): Promise<OpenCodeGoCredential | undefined>;
  signal?: AbortSignal;
}): Promise<OpenCodeGoQuotaResult> {
  const observedAt = (options.now ?? Date.now)();
  let credential: OpenCodeGoCredential | undefined;
  try {
    credential = await options.resolveCredential();
  } catch {
    return failure("credential", "OpenCode Go credential resolution failed.");
  }
  if (!credential) return failure("credential", "OpenCode Go has no available credential.");
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)("https://opencode.ai/zen/go/v1/usage", {
      headers: {
        authorization: `Bearer ${credential.token}`,
        ...credential.orgID ? { "x-org-id": credential.orgID } : {},
      },
      signal: options.signal,
    });
  } catch {
    return failure("request", "OpenCode Go usage request failed.");
  }
  if (response.status === 401) {
    const body = conformToZodSchema(goErrorSchema, await response.json().catch(() => null));
    return failure("response", body.success && body.data.error.code === "api_key_expired"
      ? "OpenCode Go's API key has expired; sign in to OpenCode Console or replace the key."
      : "OpenCode Go rejected its active credential.");
  }
  if (response.status === 403) return failure("response", "OpenCode Go quota is unavailable for the active account.");
  if (!response.ok) return failure("response", `OpenCode Go usage request failed (${response.status}).`);
  const body = conformToZodSchema(goQuotaResponseSchema, await response.json().catch(() => null));
  const usage = body.success ? body.data.usage : {};
  const window = (value: z.infer<typeof goWindowSchema> | undefined) => value ? {
    percent: Math.min(100, Math.max(0, value.percent)),
    resetsAt: Date.parse(value.resetsAt),
    status: value.status.slice(0, 80),
  } : undefined;
  const windows = { rolling: window(usage.rolling), weekly: window(usage.weekly), monthly: window(usage.monthly) };
  if (!windows.rolling && !windows.weekly && !windows.monthly) return failure("response", "OpenCode Go returned invalid quota data.");
  const quota = OpenCodeGoQuotaSchema.safeParse({
    accountFingerprint: providerAccountFingerprint("opencode", credential.identity),
    accountLabel: credential.label,
    observedAt,
    windows,
  });
  return quota.success ? { ok: true, quota: quota.data } : failure("response", "OpenCode Go returned invalid quota data.");
}
