/*
 * Exports:
 * - default OpenCodeWebSearchBackend: run agents' web searches through the OpenCode service's websearch providers, reusing the
 *   user's OpenCode search integrations; with no provider named, the companion plugin's default makes OpenCode pick one at random.
 */
import type { WebSearchBackend } from "../../lib/workbench/web/web-search-backend";
import type OpenCodeServiceController from "./OpenCodeServiceController";

/** Recognised by name: the class lives in a module other reload nodes keep their own copy of. */
const RUNTIME_MISSING = "ProviderRuntimeMissingError";

export default class OpenCodeWebSearchBackend implements WebSearchBackend {
  constructor(private readonly service: Pick<OpenCodeServiceController, "acquire">) {}

  async providers(signal: AbortSignal) {
    const client = await this.#client(signal);
    return (await client.websearch.providers(undefined, { signal })).data.map(provider => ({ id: provider.id, name: provider.name }));
  }

  async query(input: { query: string; providerID?: string }, signal: AbortSignal) {
    const client = await this.#client(signal);
    const { data } = await client.websearch.query(input, { signal });
    return {
      providerID: data.providerID,
      results: data.results.map(result => ({
        url: result.url,
        ...result.title ? { title: result.title } : {},
        ...result.content ? { content: result.content } : {},
        ...result.time.published ? { published: result.time.published } : {},
      })),
    };
  }

  async #client(signal: AbortSignal) {
    try {
      return await this.service.acquire(signal);
    } catch (error) {
      if (error instanceof Error && error.name === RUNTIME_MISSING) {
        throw new Error("Web search needs the OpenCode runtime. The user can install it in Settings › Agents › Capabilities.", { cause: error });
      }
      throw error;
    }
  }
}
