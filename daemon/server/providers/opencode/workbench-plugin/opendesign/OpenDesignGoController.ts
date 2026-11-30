/*
 * Exports:
 * - OPENDESIGN_GO_PROVIDER_ID: the OpenCode provider, integration and quota id OpenDesign Go is known by.
 * - default OpenDesignGoController: own OpenDesign Go inside OpenCode: its integration's key and account sign-ins, the provider
 *   entry, and the model inventory listed live for whichever connection is active, bound to that connection, kept through
 *   transient failures with one pending retry, and cleared when amr-link rejects the key.
 */
import type { ConnectionInfo } from "@opencode/client";
import type { IntegrationEditor, IntegrationOAuthAuthorization } from "@opencode/plugin/promise/integration";
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import type { OpenCodeProviderCredential } from "../quota/provider-credential";
import { readOpenDesignCatalogue, type OpenDesignModel } from "./opendesign-catalogue";
import { startOpenDesignSignIn } from "./opendesign-device-sign-in";

export const OPENDESIGN_GO_PROVIDER_ID = "opendesign-go";
const NAME = "OpenDesign Go";
const LINK_URL = "https://amr-link.open-design.ai/v1";
const PACKAGE = "@opencode/ai/providers/openai-compatible";
const ACCOUNT_METHOD_ID = "account";
/** Measured against amr-link: the levels its models take and think at. */
const EFFORTS = ["low", "high", "max"] as const;
const RETRY_MS = 60_000;

type ProviderInfo = Parameters<ProviderEditor["add"]>[0]["info"];
type OAuthCredential = Awaited<Extract<IntegrationOAuthAuthorization, { mode: "auto" }>["callback"]>;
type ModelVariant = Parameters<Parameters<ProviderEditor["models"]["update"]>[2]>[0]["variants"][number];
type Inventory = { connection: ConnectionInfo; models: readonly OpenDesignModel[] };

interface Options {
  resolveCredential(): Promise<OpenCodeProviderCredential | undefined>;
  reloadProviders(): Promise<void>;
  fetch?: typeof fetch;
  /** Runs `run` after `ms` unless the returned cancel is called first. */
  schedule?: (run: () => void, ms: number) => () => void;
  startSignIn?: typeof startOpenDesignSignIn;
  warn?: (message: string) => void;
}

/** OpenCode brands its ids; plain strings become them only here, at the plugin edge. */
const branded = <Branded>(value: string) => value as unknown as Branded;

const timer = (run: () => void, ms: number) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

export default class OpenDesignGoController {
  private readonly lifetime = new AbortController();
  private inventory: Inventory | null = null;
  private cancelRetry: (() => void) | null = null;
  private reading: Promise<void> = Promise.resolve();
  private queued: Promise<void> | null = null;

  constructor(private readonly options: Options) {}

  /** The provider entry, with the active connection's models once listed; a user config defining it keeps theirs. */
  providers(editor: ProviderEditor) {
    if (editor.get(OPENDESIGN_GO_PROVIDER_ID)) return;
    const info: ProviderInfo = {
      id: branded<ProviderInfo["id"]>(OPENDESIGN_GO_PROVIDER_ID),
      integrationID: branded<NonNullable<ProviderInfo["integrationID"]>>(OPENDESIGN_GO_PROVIDER_ID),
      name: NAME, activation: "auto", package: PACKAGE, settings: { baseURL: LINK_URL },
    };
    const inventory = this.inventory;
    editor.add({ info, models: [], ...inventory ? { sourceConnection: inventory.connection } : {} });
    for (const model of inventory?.models ?? []) {
      editor.models.update(OPENDESIGN_GO_PROVIDER_ID, model.id, entry => {
        entry.name = model.name;
        entry.limit = { context: model.context, output: model.output };
        entry.capabilities.tools = true;
        entry.capabilities.input = [...model.input];
        entry.capabilities.output = ["text"];
        entry.variants = EFFORTS.map((effort): ModelVariant => ({ id: branded<ModelVariant["id"]>(effort), settings: { reasoningEffort: effort } }));
      });
    }
  }

  /** An API key serves models only; the account sign-in also carries the control key that plan reads need. */
  integrations(editor: IntegrationEditor) {
    editor.update(OPENDESIGN_GO_PROVIDER_ID, integration => { integration.name = NAME; });
    editor.method.update({ integrationID: OPENDESIGN_GO_PROVIDER_ID, method: { type: "key", label: "API key" } });
    editor.method.update({
      integrationID: OPENDESIGN_GO_PROVIDER_ID,
      method: { id: ACCOUNT_METHOD_ID, type: "oauth", label: "Open Design account" },
      authorize: () => this.authorize(),
      label: credential => typeof credential.metadata?.email === "string" ? credential.metadata.email : undefined,
    });
  }

  /** Coalesces bursts: at most one read runs and one waits behind it. */
  refresh(): Promise<void> {
    if (!this.queued) {
      this.queued = this.reading.then(() => {
        this.queued = null;
        return this.read();
      });
      this.reading = this.queued.catch(() => undefined);
    }
    return this.queued;
  }

  async dispose() {
    this.lifetime.abort(new Error("OpenDesign Go is reloading."));
    this.cancelRetry?.();
    this.cancelRetry = null;
    await this.reading;
  }

  private async authorize(): Promise<IntegrationOAuthAuthorization> {
    const signIn = await (this.options.startSignIn ?? startOpenDesignSignIn)({ signal: this.lifetime.signal, fetch: this.options.fetch });
    const callback = signIn.approval.then((account): OAuthCredential => ({
      type: "oauth", methodID: branded<OAuthCredential["methodID"]>(ACCOUNT_METHOD_ID), refresh: "", access: account.runtimeKey,
      // The keys never lapse, so nothing renews them.
      expires: 0,
      metadata: {
        control: account.controlKey, ...account.email ? { email: account.email } : {}, ...account.uid ? { uid: account.uid } : {},
      },
    }));
    // OpenCode stops awaiting a cancelled attempt; its later rejection must not go unhandled.
    callback.catch(() => undefined);
    return {
      url: signIn.url,
      instructions: signIn.userCode ? `Approve the sign-in on the page that opens (code ${signIn.userCode}).` : "Approve the sign-in on the page that opens.",
      expiresAt: signIn.expiresAt,
      mode: "auto",
      callback,
    };
  }

  private async read() {
    if (this.lifetime.signal.aborted) return;
    this.cancelRetry?.();
    this.cancelRetry = null;
    let credential: OpenCodeProviderCredential | undefined;
    try {
      credential = await this.options.resolveCredential();
    } catch {
      return this.retryLater("credential resolution failed");
    }
    if (!credential) return await this.publish(null);
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(`${LINK_URL}/models`, {
        headers: { authorization: `Bearer ${credential.token}` }, signal: this.lifetime.signal,
      });
    } catch {
      return this.retryLater("model listing request failed");
    }
    if (response.status === 401 || response.status === 403) return await this.publish(null);
    const models = response.ok ? readOpenDesignCatalogue(await response.json().catch(() => null)) : null;
    if (!models) return this.retryLater(`model listing failed (${response.status})`);
    await this.publish({ connection: credential.connection, models });
  }

  private async publish(inventory: Inventory | null) {
    if (this.lifetime.signal.aborted || JSON.stringify(inventory) === JSON.stringify(this.inventory)) return;
    this.inventory = inventory;
    try {
      await this.options.reloadProviders();
    } catch {
      this.warn("provider reload failed");
    }
  }

  /** The last listing stays served meanwhile; OpenCode hides it anyway if its connection is no longer active. */
  private retryLater(reason: string) {
    if (this.lifetime.signal.aborted) return;
    this.warn(`${reason}; retrying in a minute`);
    this.cancelRetry = (this.options.schedule ?? timer)(() => {
      this.cancelRetry = null;
      void this.refresh();
    }, RETRY_MS);
  }

  private warn(message: string) {
    (this.options.warn ?? (text => console.warn(text)))(`[workbench-opendesign] ${message}`);
  }
}
