/*
 * Exports:
 * - default AntigravitySignInController: sign agy in through ACP `authenticate` and out through `logout`, each in a short-lived
 *   `agy acp` process on the Workbench view of the user's agy home; agy runs Google's sign-in itself.
 */
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ProviderAccountIntegration } from "workbench-shared/workbench/provider/provider-account-sign-in";
import type { ProviderSignInAdapter, ProviderSignInFlow } from "../ProviderSignInSession";
import AcpClient from "./acp-protocol";
import { antigravityAcpArgs, antigravityEnvironment } from "./antigravity-process";
import type { AntigravityUsage } from "./antigravity-usage";
import type AntigravitySessionHost from "./AntigravitySessionHost";

const INTEGRATION_ID = "google";
/** t3code's default sign-in method (AntigravityAcpSupport.ts `antigravityAuthMethodId`). */
const METHOD = { id: "oauth-personal", label: "Google account", kind: "browser" } as const;
/** agy opens the browser itself and prints the link only when it cannot. */
const LINK_WAIT_MS = 5_000;
const FALLBACK_URL = "https://antigravity.google/";

export default class AntigravitySignInController implements ProviderSignInAdapter {
  constructor(private readonly options: {
    sessions: AntigravitySessionHost;
    resolveExecutable: () => string;
    prepareHome: () => Promise<string>;
    logRoot: string;
    readUsage: () => Promise<AntigravityUsage>;
  }) {}

  async read(): Promise<ProviderAccountIntegration[]> {
    const usage = await this.options.readUsage();
    if (usage.kind === "unreadable") throw new Error(usage.detail);
    return [{
      id: INTEGRATION_ID, label: "Google", primary: true, signedIn: usage.kind === "usage",
      accountLabel: usage.kind === "usage" ? usage.email : null, methods: [{ ...METHOD }],
    }];
  }

  private async launch(kind: string) {
    const process = this.options.sessions.launch({
      scope: `${kind}:${randomUUID()}`, executable: this.options.resolveExecutable(),
      args: antigravityAcpArgs(path.join(this.options.logRoot, `${kind}.log`)), cwd: os.homedir(),
      env: antigravityEnvironment({ geminiHome: await this.options.prepareHome() }),
    });
    return { process, client: new AcpClient(process) };
  }

  async begin(integrationId: string, methodId: string, signal: AbortSignal): Promise<ProviderSignInFlow> {
    if (integrationId !== INTEGRATION_ID || methodId !== METHOD.id) throw new Error("Unknown Antigravity sign-in method.");
    const { process, client } = await this.launch("signin");
    const stop = () => { void process.close(); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      await client.initialize("1", signal);
      const link = Promise.withResolvers<string | null>();
      const removeListener = process.onAuthorizationUrl(link.resolve);
      const timer = setTimeout(() => link.resolve(null), LINK_WAIT_MS);
      const settled = client.authenticate(METHOD.id, signal).then(() => undefined).finally(() => {
        removeListener();
        signal.removeEventListener("abort", stop);
        void process.close();
      });
      settled.catch(() => undefined);
      const url = await Promise.race([link.promise, settled.then(() => null)]);
      clearTimeout(timer);
      return {
        url: url ?? FALLBACK_URL, userCode: null, acceptsCode: false, expiresAt: null, settled,
        ...(url ? {} : { instructions: "Finish signing in in the browser window Antigravity opened." }),
        cancel: async () => { await process.close(); },
      };
    } catch (error) {
      stop();
      throw error;
    }
  }

  async connectKey(): Promise<void> {
    throw new Error("Antigravity has no key sign-in here.");
  }

  async signOut(integrationId: string) {
    if (integrationId !== INTEGRATION_ID) throw new Error("Unknown Antigravity account.");
    const { process, client } = await this.launch("signout");
    try {
      const signal = AbortSignal.timeout(30_000);
      const initialized = await client.initialize("1", signal);
      if (!initialized.agentCapabilities?.auth?.logout) throw new Error("This Antigravity build cannot sign out over ACP.");
      await client.logout(signal);
    } finally {
      await process.close();
    }
  }
}
