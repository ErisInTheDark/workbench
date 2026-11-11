/*
 * Exports:
 * - OpenCodeProviderCredential: the token, metadata and private account identity a quota read sends.
 * - OpenCodeCredentialContext: the companion context calls credential resolution needs.
 * - resolveOpenCodeProviderCredential: the credential of the integration OpenCode binds a provider's models to.
 */
import type { ConnectionInfo } from "@opencode/client";

/** What a quota read sends, plus a private account identity that survives token refreshes. */
export interface OpenCodeProviderCredential {
  token: string;
  type: "key" | "oauth";
  /** OAuth metadata strings, such as the Console login's org, account and email. */
  metadata: Record<string, string>;
}

type ResolvedCredential = { type: string; key?: string; access?: string; metadata?: Record<string, unknown> };

export interface OpenCodeCredentialContext {
  provider: { get(input: { providerID: string }): Promise<{ data: { integrationID?: string } }> };
  integration: {
    connection: {
      active(integrationID: string): Promise<ConnectionInfo | undefined>;
      resolve(connection: ConnectionInfo): Promise<ResolvedCredential | undefined>;
    };
    get(input: { integrationID: string }): Promise<{ data: { connections: ConnectionInfo[] } }>;
  };
}

/**
 * Models authenticate through whichever integration OpenCode binds their provider to (for Go: its own key, or the
 * Console login once connected), so quota reads use exactly that credential and never guess another source.
 */
export async function resolveOpenCodeProviderCredential(
  context: OpenCodeCredentialContext,
  providerID: string,
): Promise<OpenCodeProviderCredential | undefined> {
  const integrationID = (await context.provider.get({ providerID })).data.integrationID ?? providerID;
  const { integration } = context;
  let connection = await integration.connection.active(integrationID);
  if (!connection) {
    const credentials = (await integration.get({ integrationID })).data.connections
      .filter(candidate => candidate.type === "credential");
    connection = credentials.length === 1 ? credentials[0] : undefined;
  }
  const credential = connection ? await integration.connection.resolve(connection) : undefined;
  if (credential?.type === "key" && credential.key) return { token: credential.key, type: "key", metadata: {} };
  if (credential?.type !== "oauth" || !credential.access) return undefined;
  const metadata = Object.fromEntries(Object.entries(credential.metadata ?? {})
    .flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : []));
  return { token: credential.access, type: "oauth", metadata };
}
