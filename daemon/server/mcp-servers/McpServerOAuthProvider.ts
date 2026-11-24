/*
 * Exports:
 * - McpServerSignInRequiredError: the server needs an interactive OAuth sign-in from settings.
 * - McpServerOAuthStore: one server's persisted client registration and tokens, each kept with the issuer stamp the SDK gave it.
 * - McpServerOAuthMode: background use, starting a sign-in, or finishing one from its callback.
 * - default McpServerOAuthProvider: the MCP SDK OAuth client provider for one server; only a started sign-in may produce an
 *   authorization URL, and its discovery is handed to the callback so the code is exchanged at the server the browser was sent to.
 */
import type {
  OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens,
} from "@modelcontextprotocol/client";

export class McpServerSignInRequiredError extends Error {
  constructor() {
    super("This MCP server needs sign-in. Sign in from Settings > Agents > MCP servers.");
    this.name = "McpServerSignInRequiredError";
  }
}

export interface McpServerOAuthStore {
  readClient(): Promise<{ redirectUri: string; client: StoredOAuthClientInformation } | null>;
  saveClient(redirectUri: string, client: StoredOAuthClientInformation): Promise<void>;
  readTokens(): Promise<StoredOAuthTokens | null>;
  saveTokens(tokens: StoredOAuthTokens): Promise<void>;
  clearTokens(): Promise<void>;
  clearClient(): Promise<void>;
}

export type McpServerOAuthMode =
  /** Agent calls and catalogue reads: refresh silently, never start a browser sign-in. */
  | { kind: "background"; redirectUri: string | undefined }
  | { kind: "start"; redirectUri: string; state: string }
  | { kind: "finish"; redirectUri: string; verifier: string; discovery: OAuthDiscoveryState | null };

export default class McpServerOAuthProvider implements OAuthClientProvider {
  #authorizationUrl: URL | null = null;
  #verifier: string | null = null;
  #discovery: OAuthDiscoveryState | null = null;
  #tokens: Promise<StoredOAuthTokens | null> | null = null;

  constructor(private readonly store: McpServerOAuthStore, private readonly mode: McpServerOAuthMode) {}

  get redirectUrl() { return this.mode.redirectUri; }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Workbench",
      redirect_uris: this.mode.redirectUri ? [this.mode.redirectUri] : [],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  /** The URL, PKCE verifier and discovery a started sign-in produced, once the SDK has "redirected". */
  authorization() {
    return this.#authorizationUrl && this.#verifier
      ? { url: this.#authorizationUrl, verifier: this.#verifier, discovery: this.#discovery }
      : null;
  }

  state() {
    if (this.mode.kind !== "start") throw new McpServerSignInRequiredError();
    return this.mode.state;
  }

  async clientInformation() {
    const stored = await this.store.readClient();
    if (this.mode.kind === "background") {
      // Registering a client belongs to an interactive sign-in only.
      if (!stored) throw new McpServerSignInRequiredError();
      return stored.client;
    }
    return stored?.redirectUri === this.mode.redirectUri ? stored.client : undefined;
  }

  async saveClientInformation(client: StoredOAuthClientInformation) {
    if (this.mode.kind !== "background") return this.store.saveClient(this.mode.redirectUri, client);
    // Background reads may restamp the stored registration (the SDK's issuer stamp), never register a new client.
    const stored = await this.store.readClient();
    if (stored?.client.client_id !== client.client_id) throw new McpServerSignInRequiredError();
    await this.store.saveClient(stored.redirectUri, client);
  }

  tokens() {
    // A started sign-in always reaches the provider's login rather than silently refreshing old tokens.
    if (this.mode.kind === "start") return Promise.resolve(undefined);
    const tokens = this.#tokens ??= this.store.readTokens();
    tokens.catch(() => { if (this.#tokens === tokens) this.#tokens = null; });
    return tokens.then(value => value ?? undefined);
  }

  async saveTokens(tokens: StoredOAuthTokens) {
    // Providers may omit an unchanged refresh token from a refresh response.
    const previous = await this.tokens();
    const next = { ...tokens, refresh_token: tokens.refresh_token ?? previous?.refresh_token };
    await this.store.saveTokens(next);
    this.#tokens = Promise.resolve(next);
  }

  redirectToAuthorization(url: URL) {
    if (this.mode.kind !== "start") throw new McpServerSignInRequiredError();
    this.#authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string) {
    if (this.mode.kind === "start") this.#verifier = verifier;
  }

  codeVerifier() {
    if (this.mode.kind === "finish") return this.mode.verifier;
    if (this.mode.kind === "start" && this.#verifier) return this.#verifier;
    throw new McpServerSignInRequiredError();
  }

  saveDiscoveryState(state: OAuthDiscoveryState) {
    if (this.mode.kind === "start") this.#discovery = state;
  }

  discoveryState() {
    return this.mode.kind === "finish" ? this.mode.discovery ?? undefined : undefined;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "tokens") {
      this.#tokens = Promise.resolve(null);
      await this.store.clearTokens();
    }
    if (scope === "all" || scope === "client") await this.store.clearClient();
  }
}
