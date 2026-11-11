/*
 * Exports:
 * - default CommandCodeQuotaController: own one account's Command Code billing cache: at most one refresh in flight,
 *   successful refreshes spaced five minutes apart, last good values served while a refresh runs, and nothing kept
 *   across a key or account change or after disposal, which waits for in-flight requests to abort.
 */
import providerAccountFingerprint from "../../../provider-account-fingerprint";
import type { CommandCodeQuota, CommandCodeQuotaResult } from "../../opencode-workbench-rpc";
import type { OpenCodeProviderCredential } from "./provider-credential";
import {
  commandCodeQuota,
  readCommandCodeAccount,
  readCommandCodeSubscription,
  readCommandCodeUsage,
  requestCommandCodeBilling,
  type CommandCodeAccount,
  type CommandCodeBillingRequest,
  type CommandCodeSubscription,
} from "./command-code-billing";

/** Billing moves slowly and its API is slow; the daemon may ask every 15s while a provider is active. */
const REFRESH_INTERVAL_MS = 5 * 60_000;
/** A failed refresh is retried sooner than a successful one, but never at the daemon's pace. */
const FAILED_REFRESH_INTERVAL_MS = 60_000;
/** Plans and billing periods change rarely; a passed period end rereads sooner. */
const SUBSCRIPTION_MAX_AGE_MS = 60 * 60_000;

interface Options {
  resolveCredential(): Promise<OpenCodeProviderCredential | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Everything cached for the key that read it; a different key starts over. */
interface AccountState {
  token: string;
  account: CommandCodeAccount | null;
  subscription: (CommandCodeSubscription & { readAt: number }) | null;
  quota: CommandCodeQuota | null;
  refreshedAt: number | null;
  failedAt: number | null;
  refreshing: Promise<CommandCodeQuotaResult> | null;
}

const failure = (kind: "credential" | "request" | "response", message: string): CommandCodeQuotaResult =>
  ({ ok: false, error: { kind, message } });

export default class CommandCodeQuotaController {
  private readonly lifetime = new AbortController();
  private state: AccountState | null = null;

  constructor(private readonly options: Options) {}

  /** The caller's signal abandons only its own wait; a shared refresh runs on for later readers. */
  async read(signal?: AbortSignal): Promise<CommandCodeQuotaResult> {
    if (this.lifetime.signal.aborted) return failure("request", "Command Code quota is reloading.");
    let credential: OpenCodeProviderCredential | undefined;
    try {
      credential = await this.options.resolveCredential();
    } catch {
      return failure("credential", "Command Code credential resolution failed.");
    }
    if (!credential) {
      this.state = null;
      return failure("credential", "Command Code has no available credential.");
    }
    if (this.state?.token !== credential.token) {
      this.state = {
        token: credential.token, account: null, subscription: null, quota: null,
        refreshedAt: null, failedAt: null, refreshing: null,
      };
    }
    const state = this.state;
    const now = this.now();
    const due = (state.refreshedAt === null || now - state.refreshedAt >= REFRESH_INTERVAL_MS)
      && (state.failedAt === null || now - state.failedAt >= FAILED_REFRESH_INTERVAL_MS);
    if (due && !state.refreshing) {
      state.refreshing = this.refresh(state).finally(() => { state.refreshing = null; });
    }
    if (state.quota) return { ok: true, quota: state.quota };
    if (!state.refreshing) return failure("request", "Command Code billing is temporarily unavailable.");
    return await abandonable(state.refreshing, signal);
  }

  /** Settles once no refresh is in flight. */
  async idle() {
    await this.state?.refreshing?.catch(() => undefined);
  }

  /** Aborts billing requests in flight and waits for their refresh to settle. */
  async dispose() {
    this.lifetime.abort();
    const settling = this.idle();
    this.state = null;
    await settling;
  }

  private now() { return (this.options.now ?? Date.now)(); }

  private request(state: AccountState, path: string, query?: Record<string, string | null>) {
    return requestCommandCodeBilling({
      token: state.token, path, query, fetch: this.options.fetch, signal: this.lifetime.signal,
    });
  }

  private async refresh(state: AccountState): Promise<CommandCodeQuotaResult> {
    const settle = (result: CommandCodeQuotaResult) => {
      if (this.state !== state) return result;
      if (result.ok) state.quota = result.quota;
      else if (state.quota) state.quota = { ...state.quota, stale: true };
      // A read that kept stale facts is retried at the failure pace.
      if (result.ok && !result.quota.stale) {
        state.refreshedAt = this.now();
        state.failedAt = null;
      } else state.failedAt = this.now();
      return result;
    };
    const rejection = (outcome: CommandCodeBillingRequest | null) =>
      outcome && !outcome.ok && outcome.kind === "rejected" ? outcome : null;

    // Team keys bill their org, so the org is known before any usage is read.
    if (!state.account) {
      const whoami = await this.request(state, "/alpha/whoami", { limits: "1" });
      if (!whoami.ok) {
        if (whoami.kind === "rejected") this.forget(state);
        return settle(failure(whoami.kind === "rejected" ? "response" : "request", whoami.message));
      }
      const account = readCommandCodeAccount(whoami.body);
      if (!account) return settle(failure("response", "Command Code returned an unreadable account."));
      state.account = account;
    }
    const scope = { orgId: state.account.orgId };
    const now = this.now();
    const subscriptionFresh = state.subscription !== null && now - state.subscription.readAt < SUBSCRIPTION_MAX_AGE_MS
      && (state.subscription.periodEnd === null || state.subscription.periodEnd > now);
    const subscriptionRead = subscriptionFresh ? null : await this.request(state, "/alpha/billing/subscriptions", scope);
    const subscriptionRejected = rejection(subscriptionRead);
    if (subscriptionRejected) {
      this.forget(state);
      return settle(failure("response", subscriptionRejected.message));
    }
    let periodChanged = false;
    if (subscriptionRead?.ok) {
      const subscription = readCommandCodeSubscription(subscriptionRead.body);
      periodChanged = state.subscription?.periodEnd !== (subscription?.periodEnd ?? null)
        || state.subscription?.plan !== (subscription?.plan ?? null);
      state.subscription = subscription ? { ...subscription, readAt: now } : null;
    }
    const [credits, summary] = await Promise.all([
      this.request(state, "/alpha/billing/credits", scope),
      this.request(state, "/alpha/usage/summary", { ...scope, since: state.subscription?.since ?? null }),
    ]);
    if (this.state !== state) return failure("request", "Command Code account changed during the read.");
    const refused = rejection(credits) ?? rejection(summary);
    if (refused) {
      this.forget(state);
      return settle(failure("response", refused.message));
    }
    const usage = readCommandCodeUsage(credits.ok ? credits.body : undefined, summary.ok ? summary.body : undefined);
    const accountFingerprint = providerAccountFingerprint("commandcode", state.account.identity ?? state.token);
    // Another account, plan or billing period invalidates every kept fact.
    const previous = state.quota?.accountFingerprint === accountFingerprint && !periodChanged ? state.quota : null;
    const quota = commandCodeQuota({
      accountFingerprint,
      accountLabel: state.account.label,
      observedAt: now,
      subscription: state.subscription,
      usage,
      stale: !credits.ok || !summary.ok,
      previous,
    });
    if (!credits.ok && !summary.ok && !previous) return settle(failure("request", credits.message));
    return settle({ ok: true, quota });
  }

  /** A rejected key keeps nothing it read, so an old account's numbers can never show again. */
  private forget(state: AccountState) {
    state.account = null;
    state.subscription = null;
    state.quota = null;
  }
}

function abandonable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abandon = () => reject(signal.reason);
    signal.addEventListener("abort", abandon, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abandon));
  });
}
