/*
 * Exports:
 * - WorkbenchHtmlControllerOptions: thread file sources and the url pages a thread fetched.
 * - default WorkbenchHtmlController: outline, search and read html files or urls for agents; a url target uses the calling thread's
 *   copy, fetching it first when there is none, and that fetch's receipt leads the call's own output.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import type { HtmlToolResult } from "workbench-shared/workbench/html/html-tool-results";
import type { WebFetchResult } from "workbench-shared/workbench/web/web-tool-results";
import type ThreadToolFileStore from "../../../thread-files/ThreadToolFileStore";
import type { HtmlCommandRequest } from "../commands/html-command-definitions";
import type WorkbenchWebController from "../web/WorkbenchWebController";
import { formatWebFetchReceipt, type WebToolOutput } from "../web/WorkbenchWebController";
import HtmlDocument, { type HtmlRendering, type HtmlSection } from "./html-document";

export interface WorkbenchHtmlControllerOptions {
  files: Pick<ThreadToolFileStore, "sourceUrl">;
  pages: Pick<WorkbenchWebController, "page">;
}

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MATCHES_COUNTED = 10_000;
const DEFAULT_MATCH_LIMIT = 20;
const DEFAULT_READ_LIMIT = 20_000;
const EXCERPT_CHARS = 80;

type Outline = HtmlToolResult<"outline">;
type Find = HtmlToolResult<"find">;
type Read = HtmlToolResult<"read">;

interface LoadedDocument {
  document: HtmlDocument;
  source: { path: string; url?: string; title?: string; fetched?: WebFetchResult };
}

function compactChars(chars: number) {
  return chars < 1000 ? `${chars} chars` : `${(chars / 1000).toFixed(1)}k chars`;
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The section holding `index`: the latest-starting one whose range covers it. */
function sectionAt(sections: readonly HtmlSection[], index: number) {
  let found: HtmlSection | null = null;
  for (const section of sections) {
    if (section.start > index) break;
    if (index < section.end) found = section;
  }
  return found;
}

function excerpt(text: string, start: number, end: number) {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end);
  const from = Math.max(lineStart, start - EXCERPT_CHARS);
  const to = Math.min(lineEnd < 0 ? text.length : lineEnd, end + EXCERPT_CHARS);
  return `${from > lineStart ? "…" : ""}${text.slice(from, to).trim()}${to < (lineEnd < 0 ? text.length : lineEnd) ? "…" : ""}`;
}

function documentLine(source: LoadedDocument["source"]) {
  return `${source.title ? `${source.title} — ` : ""}${source.url ?? source.path}`;
}

export default class WorkbenchHtmlController {
  constructor(private readonly options: WorkbenchHtmlControllerOptions) {}

  async execute(request: HtmlCommandRequest, signal: AbortSignal): Promise<WebToolOutput<Outline | Find | Read>> {
    const loaded = await this.#load(request, signal);
    const receipt = loaded.source.fetched ? [formatWebFetchReceipt(loaded.source.fetched)] : [];
    const output = request.action === "outline" ? this.#outline(loaded)
      : request.action === "find" ? this.#find(loaded, request)
        : this.#read(loaded, request);
    return { text: [...receipt, output.text].join("\n"), structuredContent: output.structuredContent };
  }

  async #load(request: HtmlCommandRequest, signal: AbortSignal): Promise<LoadedDocument> {
    let file: string;
    let url: string | null;
    let fetched: WebFetchResult | null = null;
    if (/^https?:\/\//iu.test(request.target)) {
      if (!request.threadId) throw new Error("Url targets save their page among a managed thread's files; pass a file path instead.");
      const page = await this.options.pages.page(request.threadId, request.target, signal);
      file = page.download.path;
      url = page.download.url;
      fetched = page.fetched;
    } else {
      file = path.resolve(request.cwd, request.target);
      url = await this.options.files.sourceUrl(file);
    }
    const info = await stat(file).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(code === "ENOENT" || code === "ENOTDIR" ? `${request.target} was not found.` : `${request.target} could not be read.`);
    });
    if (!info.isFile()) throw new Error(`${request.target} is not a file.`);
    if (info.size > MAX_FILE_BYTES) throw new Error(`${request.target} is larger than ${MAX_FILE_BYTES} bytes.`);
    const document = new HtmlDocument(await readFile(file, { encoding: "utf8", signal }), url);
    signal.throwIfAborted();
    return {
      document,
      source: {
        path: file, ...url ? { url } : {}, ...document.title ? { title: document.title } : {}, ...fetched ? { fetched } : {},
      },
    };
  }

  #outline({ document, source }: LoadedDocument): WebToolOutput<Outline> {
    const { output, sections } = document.render("markdown");
    const top = Math.min(...sections.map(section => section.depth));
    const lines = sections.map(section => (
      `${"  ".repeat(section.depth - top)}${section.ref} ${section.heading} (${compactChars(section.end - section.start)})`
    ));
    return {
      text: [
        documentLine(source),
        ...lines.length ? lines : [`No headings; the main content is ${compactChars(output.length)}. Read it without sections.`],
      ].join("\n"),
      structuredContent: {
        ...source,
        sections: sections.map(section => ({ ref: section.ref, depth: section.depth, heading: section.heading, chars: section.end - section.start })),
      },
    };
  }

  #find({ document, source }: LoadedDocument, request: Extract<HtmlCommandRequest, { action: "find" }>): WebToolOutput<Find> {
    let matcher: RegExp;
    try {
      matcher = new RegExp(request.regex ? request.pattern : escapeRegExp(request.pattern), "giu");
    } catch (error) {
      throw new Error(`Invalid regex: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const { output, sections } = document.render("text");
    const limit = request.limit ?? DEFAULT_MATCH_LIMIT;
    const matches: Find["matches"] = [];
    let total = 0;
    for (const match of output.matchAll(matcher)) {
      if (!match[0]) continue;
      total += 1;
      if (matches.length < limit) {
        const section = sectionAt(sections, match.index);
        matches.push({ ref: section?.ref ?? null, heading: section?.heading ?? null, excerpt: excerpt(output, match.index, match.index + match[0].length) });
      }
      if (total >= MAX_MATCHES_COUNTED) break;
    }
    const counted = total >= MAX_MATCHES_COUNTED ? `${MAX_MATCHES_COUNTED}+` : String(total);
    return {
      text: [
        documentLine(source),
        `${counted} ${total === 1 ? "match" : "matches"}${total > matches.length ? `, showing ${matches.length}` : ""}`,
        ...matches.map(match => `${match.ref ? `${match.ref} ${match.heading}: ` : ""}${match.excerpt}`),
      ].join("\n"),
      structuredContent: { ...source, total, matches },
    };
  }

  #read({ document, source }: LoadedDocument, request: Extract<HtmlCommandRequest, { action: "read" }>): WebToolOutput<Read> {
    const rendering = document.render(request.format ?? "markdown");
    const chosen = this.#chosenSections(rendering, request.sections ?? []);
    const content = chosen.length
      ? this.#mergedRanges(chosen).map(range => rendering.output.slice(range.start, range.end).trim()).join("\n\n")
      : rendering.output;
    const offset = Math.min(request.offset ?? 0, content.length);
    const page = content.slice(offset, offset + (request.limit ?? DEFAULT_READ_LIMIT));
    const end = offset + page.length;
    const footer = offset > 0 || end < content.length
      ? [`\n[characters ${offset}-${end} of ${content.length}${end < content.length ? `; continue at offset ${end}` : ""}]`]
      : [];
    return {
      text: [page || "(empty)", ...footer].join("\n"),
      structuredContent: {
        ...source,
        sections: chosen.map(section => ({ ref: section.ref, heading: section.heading })),
        markdown: page,
        offset,
        total: content.length,
      },
    };
  }

  #chosenSections(rendering: HtmlRendering, refs: readonly string[]) {
    return refs.map(ref => {
      const section = rendering.sections.find(candidate => candidate.ref === ref);
      if (!section) {
        throw new Error(`Section ${ref} does not exist; this page has ${rendering.sections.length ? `s1-s${rendering.sections.length}` : "no sections"}. Run outline for refs.`);
      }
      return section;
    });
  }

  /** Requested sections in page order, dropping any a requested ancestor already covers. */
  #mergedRanges(sections: readonly HtmlSection[]) {
    const ranges: { start: number; end: number }[] = [];
    for (const section of [...sections].sort((left, right) => left.start - right.start || right.end - left.end)) {
      const last = ranges.at(-1);
      if (last && section.start < last.end) {
        last.end = Math.max(last.end, section.end);
        continue;
      }
      ranges.push({ start: section.start, end: section.end });
    }
    return ranges;
  }
}
