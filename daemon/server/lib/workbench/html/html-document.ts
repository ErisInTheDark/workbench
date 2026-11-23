/*
 * Exports:
 * - HtmlSection: one heading's section: ref, depth, heading and its character range in a rendering.
 * - HtmlRendering: the main content rendered in one format, with the sections it holds.
 * - default HtmlDocument: a parsed html page: its title, base url and main content (main, else one article, else the body without
 *   site chrome), rendered on demand; a section runs from its heading to the next heading at the same or a higher level.
 */
import { parse, type DefaultTreeAdapterTypes } from "parse5";

import { htmlElementText, renderHtml, type HtmlRenderFormat } from "./html-markdown";

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

export interface HtmlSection {
  ref: string;
  depth: number;
  heading: string;
  start: number;
  end: number;
}

export interface HtmlRendering {
  output: string;
  sections: readonly HtmlSection[];
}

function isElement(node: DefaultTreeAdapterTypes.ChildNode): node is Element {
  return "tagName" in node;
}

function* elements(parent: ParentNode): Generator<Element> {
  for (const child of parent.childNodes) {
    if (!isElement(child)) continue;
    yield child;
    yield* elements(child);
  }
}

function attribute(element: Element, name: string) {
  return element.attrs.find(entry => entry.name === name)?.value ?? null;
}

export default class HtmlDocument {
  readonly title: string | undefined;
  readonly #root: Element | null;
  readonly #rootIsBody: boolean;
  readonly #baseUrl: URL | null;
  readonly #renderings = new Map<HtmlRenderFormat, HtmlRendering>();

  /** `url` is where the page came from, so relative links resolve; null for local files. */
  constructor(html: string, url: string | null) {
    const document = parse(html);
    const all = [...elements(document)];
    const first = (tag: string) => all.find(element => element.tagName === tag);
    const titleText = first("title") ? htmlElementText(first("title")!) : "";
    const heading = first("h1");
    this.title = titleText || (heading ? htmlElementText(heading) || undefined : undefined);
    const articles = all.filter(element => element.tagName === "article");
    const main = first("main") ?? all.find(element => attribute(element, "role") === "main") ?? (articles.length === 1 ? articles[0] : undefined);
    const body = first("body") ?? null;
    this.#root = main ?? body;
    this.#rootIsBody = !main;
    this.#baseUrl = HtmlDocument.#base(url, first("base"));
  }

  static #base(url: string | null, base: Element | undefined) {
    let resolved: URL | null = null;
    try {
      resolved = url ? new URL(url) : null;
    } catch {
      resolved = null;
    }
    const href = base ? attribute(base, "href") : null;
    if (!href) return resolved;
    try {
      return new URL(href, resolved ?? undefined);
    } catch {
      return resolved;
    }
  }

  render(format: HtmlRenderFormat): HtmlRendering {
    const cached = this.#renderings.get(format);
    if (cached) return cached;
    const { output, anchors } = renderHtml(this.#root?.childNodes ?? [], {
      format, baseUrl: this.#baseUrl, dropPageChrome: this.#rootIsBody,
    });
    const sections = anchors.map((anchor, index) => {
      const next = anchors.slice(index + 1).find(candidate => candidate.depth <= anchor.depth);
      return { ref: `s${index + 1}`, depth: anchor.depth, heading: anchor.heading, start: anchor.offset, end: next?.offset ?? output.length };
    });
    const rendering = { output, sections };
    this.#renderings.set(format, rendering);
    return rendering;
  }
}
