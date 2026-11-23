/*
 * Exports:
 * - WebSearchBackend: the provider-owned service agents' web searches run through: its providers, and one query, by a chosen
 *   provider or, without one, a provider it picks.
 */
import type { WebSearchProvider } from "workbench-shared/workbench/web/web-search-settings";
import type { WebSearchResult } from "workbench-shared/workbench/web/web-tool-results";

export interface WebSearchBackend {
  /** Throws with a user-facing reason when the backend cannot search at all. */
  providers(signal: AbortSignal): Promise<WebSearchProvider[]>;
  query(input: { query: string; providerID?: string }, signal: AbortSignal): Promise<{ providerID: string; results: WebSearchResult[] }>;
}
