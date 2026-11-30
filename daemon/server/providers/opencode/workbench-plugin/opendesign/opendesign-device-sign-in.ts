/*
 * Exports:
 * - OPENDESIGN_CONTROL_URL: the Vela control plane that signs accounts in and reads their plan.
 * - OpenDesignAccount: what an approved sign-in yields: the runtime key models take, the control key the plan reads take, and who.
 * - OpenDesignDeviceSignIn: one started sign-in: the page that approves it, its code, expiry and the pending approval.
 * - startOpenDesignSignIn: open a device authorization the way Open Design's own CLI does, then poll until it is decided.
 */
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";

export const OPENDESIGN_CONTROL_URL = "https://amr-api.open-design.ai";
/** What the sign-in reports itself as, matching the CLI the control plane expects. */
const CLI_VERSION = "0.1.4";
const DEFAULT_EXPIRY_MS = 10 * 60_000;

export interface OpenDesignAccount {
  runtimeKey: string;
  controlKey: string;
  email: string | null;
  uid: string | null;
}

export interface OpenDesignDeviceSignIn {
  url: string;
  userCode: string | null;
  expiresAt: number;
  approval: Promise<OpenDesignAccount>;
}

const text = z.string().trim().min(1);
const deviceSchema = z.object({
  deviceId: text,
  deviceSecret: text,
  userCode: z.string().optional(),
  activationUrl: text,
  pollIntervalSeconds: z.number().positive().optional(),
  expiresAt: z.string().optional(),
});
const tokenSchema = z.object({
  status: z.string().optional(),
  error: z.string().optional(),
  controlKey: z.string().optional(),
  runtimeKey: z.string().optional(),
  user: z.object({
    email: z.string().optional(),
    id: z.string().optional(),
    appUserId: z.string().optional(),
    controlKey: z.string().optional(),
    runtimeKey: z.string().optional(),
  }).loose().optional(),
}).loose();
const REFUSED = new Set(["expired", "canceled", "cancelled", "denied", "rejected"]);

const filled = (...values: (string | undefined)[]) => values.map(value => value?.trim()).find(Boolean) ?? null;

async function post(fetcher: typeof fetch, path: string, body: object, signal: AbortSignal) {
  const response = await fetcher(`${OPENDESIGN_CONTROL_URL}${path}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return { status: response.status, ok: response.ok, body: await response.json().catch(() => null) };
}

export async function startOpenDesignSignIn(options: {
  signal: AbortSignal;
  fetch?: typeof fetch;
  now?: () => number;
  host?: () => string;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<OpenDesignDeviceSignIn> {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const host = (options.host ?? hostname)().trim();
  // The CLI refuses to sign in without the machine's name, so this does too rather than invent one.
  if (!host) throw new Error("Open Design sign-in needs this computer's name, which couldn't be read.");
  const started = await post(fetcher, "/api/v1/cli/device-authorizations",
    { cliVersion: CLI_VERSION, host, profile: "prod" }, options.signal);
  const device = conformToZodSchema(deviceSchema, started.body);
  if (!started.ok || !device.success) throw new Error(`Open Design couldn't start a sign-in (${started.status}).`);
  const { deviceId, deviceSecret, activationUrl, pollIntervalSeconds, expiresAt: expiry } = device.data;
  const expiresAt = (expiry ? Date.parse(expiry) : NaN) || now() + DEFAULT_EXPIRY_MS;
  const intervalMs = (pollIntervalSeconds ?? 2) * 1000;

  const approval = (async (): Promise<OpenDesignAccount> => {
    for (;;) {
      if (now() >= expiresAt) throw new Error("The Open Design sign-in code expired before it was approved.");
      await sleep(intervalMs, options.signal);
      let polled: Awaited<ReturnType<typeof post>>;
      try {
        polled = await post(fetcher, `/api/v1/cli/device-authorizations/${encodeURIComponent(deviceId)}/token`,
          { deviceSecret }, options.signal);
      } catch (error) {
        if (options.signal.aborted) throw error;
        // A network hiccup while waiting is not the sign-in failing.
        continue;
      }
      const token = conformToZodSchema(tokenSchema, polled.body);
      const body: z.infer<typeof tokenSchema> = token.success ? token.data : {};
      const runtimeKey = filled(body.runtimeKey, body.user?.runtimeKey);
      const controlKey = filled(body.controlKey, body.user?.controlKey);
      if (polled.ok && runtimeKey && controlKey) {
        return { runtimeKey, controlKey, email: filled(body.user?.email), uid: filled(body.user?.id, body.user?.appUserId) };
      }
      const status = body.status?.toLowerCase() ?? "";
      if (polled.status === 404 || REFUSED.has(status)) throw new Error(`The Open Design sign-in was ${status || "not found"}; start again.`);
      if (polled.status === 401) throw new Error("The Open Design sign-in is no longer valid; start again.");
    }
  })();
  return { url: activationUrl, userCode: filled(device.data.userCode), expiresAt, approval };
}
