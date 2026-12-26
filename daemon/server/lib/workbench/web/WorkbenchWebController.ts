/*
 * Exports:
 * - WebToolOutput: a web or html tool's agent-facing text and the structured result its transcript row reads.
 * - WebPage: a thread's saved copy of a url, and the fetch receipt when this call made it.
 * - WorkbenchWebControllerOptions: storage for providers turned off, thread files, and the search backend resolved per call.
 * - formatWebFetchReceipt: one line naming a fetch's url, saved path, type, size and title.
 * - default WorkbenchWebController: run agents' web searches through a sticky provider that is on, failing over past ones that
 *   error or find nothing, fetch pages raw into thread files, hand html tools a thread's copy of a url, and read or change which
 *   providers are on for settings.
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
  settings: Pick<WorkbenchServerSettings, "readWebSearchExcluded" | "replaceWebSearchExcluded">;
  files: Pick<ThreadToolFileStore, "download" | "findDownload">;
  backend<Result>(use: (backend: WebSearchBackend) => Promise<Result>): Promise<Result>;
}

const SNIPPET_CHARS = 600;
const TITLE_SCAN_BYTES = 256 * 1024;
const SETTINGS_PATH = "Settings › Agents › Capabilities";
/** Matches OpenCode's own quota cooldown. */
const FAILED_PROVIDER_BENCH_MS = 15 * 60_000;

function snippet(text: string | undefined) {
  const collapsed = text?.replace(/\s+/gu, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > SNIPPET_CHARS ? `${collapsed.slice(0, SNIPPET_CHARS - 1)}…` : collapsed;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Items in random draw order. */
function drawn<Item>(items: readonly Item[]) {
  const remaining = [...items];
  const order: Item[] = [];
  while (remaining.length) order.push(...remaining.splice(Math.floor(Math.random() * remaining.length), 1));
  return order;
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
  #sticky: string | null = null;
  readonly #benchedUntil = new Map<string, number>();

  constructor(private readonly options: WorkbenchWebControllerOptions) {}

  /**
   * Sticks with the last provider that found something; one that errors or finds nothing is benched for a while and the next
   * is tried. Finding nothing benches only when another provider then finds something: otherwise the query found nothing.
   */
  async search(query: string, signal: AbortSignal): Promise<WebToolOutput<WebToolResult<"search">>> {
    const excluded = new Set(await this.options.settings.readWebSearchExcluded());
    return await this.options.backend(async backend => {
      const on = (await backend.providers(signal)).filter(provider => !excluded.has(provider.id));
      if (!on.length) throw new Error(`Every web search provider is turned off. The user can turn one on in ${SETTINGS_PATH}.`);
      const empty: WebSearchProvider[] = [];
      const failures: string[] = [];
      for (const provider of this.#tryOrder(on)) {
        let found: WebSearchResult[];
        try {
          found = (await backend.query({ query, providerID: provider.id }, signal)).results;
        } catch (error) {
          if (signal.aborted) throw error;
          this.#bench(provider);
          failures.push(`${provider.name}: ${reason(error)}`);
          continue;
        }
        if (!found.length) {
          empty.push(provider);
          continue;
        }
        empty.forEach(nothing => this.#bench(nothing));
        this.#sticky = provider.id;
        const results = found.map(result => {
          const content = snippet(result.content);
          return { ...result, ...content ? { content } : {} };
        });
        return { text: formatResults(provider, query, results), structuredContent: { provider, results } };
      }
      const [first] = empty;
      if (first) {
        return { text: `${empty.map(provider => provider.name).join(", ")} found nothing for "${query}".`, structuredContent: { provider: first, results: [] } };
      }
      throw new Error([
        "Every web search provider that is on failed:", ...failures.map(failure => `- ${failure}`),
        `The user can turn providers off in ${SETTINGS_PATH}.`,
      ].join("\n"));
    });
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
    const excluded = await this.options.settings.readWebSearchExcluded();
    try {
      const providers = await this.options.backend(async backend => await backend.providers(signal));
      return { state: "ready", providers, excluded };
    } catch (error) {
      if (signal.aborted) throw error;
      return { state: "unavailable", reason: reason(error) };
    }
  }

  async updateSettings(update: unknown, signal: AbortSignal): Promise<WebSearchSettings> {
    const { excluded } = WebSearchSettingsUpdateSchema.parse(update);
    const providers = await this.options.backend(async backend => await backend.providers(signal));
    if (providers.every(provider => excluded.includes(provider.id))) throw new Error("Keep at least one web search provider on.");
    await this.options.settings.replaceWebSearchExcluded(excluded);
    return await this.readSettings(signal);
  }

  /** The sticky provider first, then the rest at random, benched ones last. */
  #tryOrder(on: readonly WebSearchProvider[]) {
    const now = Date.now();
    const benched = (provider: WebSearchProvider) => (this.#benchedUntil.get(provider.id) ?? 0) > now;
    const sticky = on.find(provider => provider.id === this.#sticky && !benched(provider));
    const rest = on.filter(provider => provider !== sticky);
    return [...sticky ? [sticky] : [], ...drawn(rest.filter(provider => !benched(provider))), ...drawn(rest.filter(benched))];
  }

  #bench(provider: WebSearchProvider) {
    this.#benchedUntil.set(provider.id, Date.now() + FAILED_PROVIDER_BENCH_MS);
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
