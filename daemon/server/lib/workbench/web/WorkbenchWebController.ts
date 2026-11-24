/*
 * Exports:
 * - WebToolOutput: a web or html tool's agent-facing text and the structured result its transcript row reads.
 * - WebPage: a thread's saved copy of a url, and the fetch receipt when this call made it.
 * - WorkbenchWebControllerOptions: provider choice storage, thread files, and the search backend resolved per call.
 * - formatWebFetchReceipt: one line naming a fetch's url, saved path, type, size and title.
 * - default WorkbenchWebController: run agents' web searches through the chosen provider (else a random one), fetch pages raw
 *   into thread files, hand html tools a thread's copy of a url, and read or change the provider choice for settings.
 */
import { open } from "node:fs/promises";
import path from "node:path";

import type { WebFetchResult, WebSearchResult, WebToolResult } from "workbench-shared/workbench/web/web-tool-results";
import {
  WebSearchSettingsUpdateSchema, type WebSearchProvider, type WebSearchSettings,
} from "workbench-shared/workbench/web/web-search-settings";
import type ThreadToolFileStore from "../../../thread-files/ThreadToolFileStore";
import type { ThreadDownload } from "../../../thread-files/ThreadToolFileStore";
import type WorkbenchServerSettings from "../settings/WorkbenchServerSettings";
import HtmlDocument from "../html/html-document";
import type { WebSearchBackend } from "./web-search-backend";

export interface WebToolOutput<Structured extends object> {
  text: string;
  structuredContent: Structured;
}

export interface WebPage {
  download: ThreadDownload;
  fetched: WebFetchResult | null;
}

export interface WorkbenchWebControllerOptions {
  settings: Pick<WorkbenchServerSettings, "readWebSearchProvider" | "writeWebSearchProvider">;
  files: Pick<ThreadToolFileStore, "download" | "findDownload">;
  backend<Result>(use: (backend: WebSearchBackend) => Promise<Result>): Promise<Result>;
}

const SNIPPET_CHARS = 600;
const TITLE_SCAN_BYTES = 256 * 1024;
const SETTINGS_PATH = "Settings › Agents › Capabilities";

function snippet(text: string | undefined) {
  const collapsed = text?.replace(/\s+/gu, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > SNIPPET_CHARS ? `${collapsed.slice(0, SNIPPET_CHARS - 1)}…` : collapsed;
}

function isHtmlContentType(contentType: string) {
  return contentType.includes("html");
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatWebFetchReceipt(fetched: WebFetchResult) {
  return `Fetched ${fetched.url} to ${fetched.path} (${fetched.contentType}, ${formatBytes(fetched.bytes)})${fetched.title ? `: ${fetched.title}` : ""}`;
}

function formatResults(provider: WebSearchProvider, query: string, results: readonly WebSearchResult[]) {
  if (!results.length) return `${provider.name} found nothing for "${query}".`;
  return [
    `${provider.name} results for "${query}":`,
    ...results.map((result, index) => [
      "",
      `${index + 1}. ${result.title ?? result.url}`,
      `   ${result.url}`,
      ...result.published ? [`   Published ${new Date(result.published).toISOString().slice(0, 10)}`] : [],
      ...result.content ? [`   ${result.content}`] : [],
    ].join("\n")),
  ].join("\n");
}

export default class WorkbenchWebController {
  constructor(private readonly options: WorkbenchWebControllerOptions) {}

  async search(query: string, signal: AbortSignal): Promise<WebToolOutput<WebToolResult<"search">>> {
    const chosen = await this.options.settings.readWebSearchProvider();
    const { providers, found } = await this.options.backend(async backend => {
      const [providers, found] = await Promise.all([
        backend.providers(signal),
        backend.query({ query, ...chosen ? { providerID: chosen } : {} }, signal).catch((error: unknown) => {
          if (!chosen || signal.aborted) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`Web search provider ${chosen} failed: ${reason}\nThe user can pick another in ${SETTINGS_PATH}.`);
        }),
      ]);
      return { providers, found };
    });
    const provider = providers.find(candidate => candidate.id === found.providerID) ?? { id: found.providerID, name: found.providerID };
    const results = found.results.map(result => {
      const content = snippet(result.content);
      return { ...result, ...content ? { content } : {} };
    });
    return { text: formatResults(provider, query, results), structuredContent: { provider, results } };
  }

  async fetch(threadId: string, url: string, name: string | undefined, signal: AbortSignal): Promise<WebToolOutput<WebFetchResult>> {
    const fetched = await this.#fetch(threadId, url, name, signal);
    const hint = isHtmlContentType(fetched.contentType) ? "\nRead html with the html tools: outline, find, read." : "";
    return { text: `${formatWebFetchReceipt(fetched)}${hint}`, structuredContent: fetched };
  }

  /** The thread's copy of `url`, fetching it only when the thread has none. */
  async page(threadId: string, url: string, signal: AbortSignal): Promise<WebPage> {
    const saved = await this.options.files.findDownload(threadId, url);
    if (saved) return { download: saved, fetched: null };
    const fetched = await this.#fetch(threadId, url, undefined, signal);
    return {
      download: { name: path.basename(fetched.path), path: fetched.path, url: fetched.url, contentType: fetched.contentType, bytes: fetched.bytes },
      fetched,
    };
  }

  async readSettings(signal: AbortSignal): Promise<WebSearchSettings> {
    const selection = await this.options.settings.readWebSearchProvider();
    try {
      const providers = await this.options.backend(async backend => await backend.providers(signal));
      return { state: "ready", providers, selection };
    } catch (error) {
      if (signal.aborted) throw error;
      return { state: "unavailable", reason: error instanceof Error ? error.message : String(error), selection };
    }
  }

  async updateSettings(update: unknown, signal: AbortSignal): Promise<WebSearchSettings> {
    const { provider } = WebSearchSettingsUpdateSchema.parse(update);
    if (provider !== null) {
      const providers = await this.options.backend(async backend => await backend.providers(signal));
      if (!providers.some(candidate => candidate.id === provider)) throw new Error(`Web search provider ${provider} is not available.`);
    }
    await this.options.settings.writeWebSearchProvider(provider);
    return await this.readSettings(signal);
  }

  async #fetch(threadId: string, url: string, name: string | undefined, signal: AbortSignal): Promise<WebFetchResult> {
    const download = await this.options.files.download(threadId, url, name, signal, { replace: true });
    const title = isHtmlContentType(download.contentType) ? await this.#title(download.path) : undefined;
    return {
      path: download.path, url: download.url, contentType: download.contentType, bytes: download.bytes, ...title ? { title } : {},
    };
  }

  async #title(file: string) {
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(TITLE_SCAN_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, TITLE_SCAN_BYTES, 0);
      return new HtmlDocument(buffer.subarray(0, bytesRead).toString("utf8"), null).title;
    } finally {
      await handle.close();
    }
  }
}
