/*
 * Exports:
 * - HtmlRenderFormat: markdown, or plain text without markdown syntax.
 * - HtmlHeadingAnchor: one top-level heading's depth, text and offset in the rendered output.
 * - HtmlRenderOptions: output format, base url for relative links, and whether page chrome (site header, footer, asides) drops.
 * - renderHtml: render parsed html nodes as markdown or text: headings, nested lists, links and images resolved against the base
 *   url, fenced code with its language, blockquotes, tables and emphasis; scripts, hidden nodes and navigation drop.
 * - htmlElementText: an element's text with whitespace collapsed.
 */
import type { DefaultTreeAdapterTypes } from "parse5";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

export type HtmlRenderFormat = "markdown" | "text";

export interface HtmlHeadingAnchor {
  depth: number;
  heading: string;
  offset: number;
}

export interface HtmlRenderOptions {
  format: HtmlRenderFormat;
  baseUrl: URL | null;
  dropPageChrome: boolean;
}

/** Never content: code, media, controls and document metadata. */
const SKIPPED = new Set([
  "script", "style", "noscript", "template", "svg", "math", "canvas", "iframe", "object", "embed", "video", "audio", "picture",
  "button", "select", "input", "textarea", "head", "link", "meta", "title", "nav", "dialog",
]);
const SKIPPED_ROLES = new Set(["navigation", "search"]);
/** Site chrome around a body-rooted page; kept inside main or article content. */
const CHROME = new Set(["aside", "footer"]);
const CHROME_ROLES = new Set(["banner", "complementary", "contentinfo"]);
const INLINE = new Set([
  "a", "abbr", "b", "bdi", "bdo", "br", "cite", "code", "data", "del", "dfn", "em", "font", "i", "img", "ins", "kbd", "label",
  "mark", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "sup", "time", "tt", "u", "var", "wbr",
]);
const HEADING = /^h([1-6])$/u;

function isElement(node: ChildNode): node is Element {
  return "tagName" in node;
}

function attribute(element: Element, name: string) {
  return element.attrs.find(entry => entry.name === name)?.value ?? null;
}

function isHidden(element: Element) {
  return attribute(element, "hidden") !== null || attribute(element, "aria-hidden") === "true"
    || /display\s*:\s*none/iu.test(attribute(element, "style") ?? "");
}

function containsTag(element: Element, tag: string): boolean {
  return element.childNodes.some(child => isElement(child) && (child.tagName === tag || containsTag(child, tag)));
}

function isChrome(element: Element) {
  const role = attribute(element, "role");
  if (CHROME.has(element.tagName) || (role !== null && CHROME_ROLES.has(role))) return true;
  return element.tagName === "header" && !containsTag(element, "h1");
}

function collapse(text: string) {
  return text.replace(/\s+/gu, " ");
}

/** Inline text with collapsed spaces, trimmed per line; `\n` only where a `<br>` put it. */
function tidy(text: string) {
  return text.split("\n").map(line => line.replace(/[ \t\r\f\v]+/gu, " ").trim()).join("\n").replace(/^\n+|\n+$/gu, "");
}

function wrap(marker: string, content: string) {
  const [, lead = "", body = "", trail = ""] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(content) ?? [];
  return body ? `${lead}${marker}${body}${marker}${trail}` : content;
}

function fence(text: string, minimum: number) {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map(run => run.length));
  return "`".repeat(Math.max(minimum, longest + 1));
}

function rawText(node: ChildNode): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  if (!isElement(node)) return "";
  if (node.tagName === "br") return "\n";
  return node.childNodes.map(rawText).join("");
}

export function htmlElementText(element: Element) {
  return collapse(rawText(element)).trim();
}

class BlockWriter {
  #out = "";
  #inline = "";

  constructor(private readonly separator: string, private readonly anchors: HtmlHeadingAnchor[] | null) {}

  text(text: string) {
    this.#inline += text;
  }

  flush() {
    const text = tidy(this.#inline);
    this.#inline = "";
    if (text) this.push(text);
  }

  push(block: string) {
    if (!block.trim()) return;
    this.#out += (this.#out ? this.separator : "") + block;
  }

  heading(depth: number, text: string, line: string) {
    this.flush();
    if (!text) return;
    this.anchors?.push({ depth, heading: text, offset: this.#out ? this.#out.length + this.separator.length : 0 });
    this.push(line);
  }

  result() {
    this.flush();
    return this.#out;
  }
}

class HtmlRenderer {
  constructor(private readonly options: HtmlRenderOptions) {}

  get #markdown() {
    return this.options.format === "markdown";
  }

  render(nodes: readonly ChildNode[]) {
    const anchors: HtmlHeadingAnchor[] = [];
    const writer = new BlockWriter("\n\n", anchors);
    for (const node of nodes) this.#block(node, writer);
    return { output: writer.result(), anchors };
  }

  #skipped(element: Element) {
    const role = attribute(element, "role");
    return SKIPPED.has(element.tagName) || (role !== null && SKIPPED_ROLES.has(role)) || isHidden(element)
      || (this.options.dropPageChrome && isChrome(element));
  }

  #resolve(link: string) {
    if (!this.options.baseUrl) return link;
    try {
      return new URL(link, this.options.baseUrl).href;
    } catch {
      return link;
    }
  }

  #blocks(nodes: readonly ChildNode[], separator: string) {
    const writer = new BlockWriter(separator, null);
    for (const node of nodes) this.#block(node, writer);
    return writer.result();
  }

  #block(node: ChildNode, writer: BlockWriter) {
    if (node.nodeName === "#text" && "value" in node) {
      writer.text(collapse(node.value));
      return;
    }
    if (!isElement(node) || this.#skipped(node)) return;
    const tag = node.tagName;
    const heading = HEADING.exec(tag);
    if (heading) {
      const depth = Number(heading[1]);
      const text = tidy(this.#inlineChildren(node)).replace(/\n/gu, " ");
      writer.heading(depth, text, this.#markdown ? `${"#".repeat(depth)} ${text}` : text);
      return;
    }
    if (INLINE.has(tag)) {
      writer.text(this.#inline(node));
      return;
    }
    writer.flush();
    switch (tag) {
      case "pre":
        writer.push(this.#code(node));
        return;
      case "ul":
      case "ol":
        writer.push(this.#list(node));
        return;
      case "table":
        writer.push(this.#table(node));
        return;
      case "blockquote": {
        const inner = this.#blocks(node.childNodes, "\n\n");
        writer.push(this.#markdown ? inner.split("\n").map(line => (line ? `> ${line}` : ">")).join("\n") : inner);
        return;
      }
      case "hr":
        if (this.#markdown) writer.push("---");
        return;
      default:
        for (const child of node.childNodes) this.#block(child, writer);
        writer.flush();
    }
  }

  #inlineChildren(element: Element) {
    return element.childNodes.map(child => this.#inline(child)).join("");
  }

  #inline(node: ChildNode): string {
    if (node.nodeName === "#text" && "value" in node) return collapse(node.value);
    if (!isElement(node) || this.#skipped(node)) return "";
    const markdown = this.#markdown;
    switch (node.tagName) {
      case "br":
        return "\n";
      case "img": {
        const alt = collapse(attribute(node, "alt") ?? "").trim();
        const source = attribute(node, "src");
        return markdown && source && !source.startsWith("data:") ? `![${alt}](${this.#resolve(source)})` : alt;
      }
      case "a": {
        const content = this.#inlineChildren(node);
        const href = attribute(node, "href")?.trim();
        if (!markdown || !href || href.startsWith("#") || /^javascript:/iu.test(href) || !content.trim()) return content;
        const [, lead = "", body = "", trail = ""] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(content) ?? [];
        return `${lead}[${body.replace(/\n/gu, " ")}](${this.#resolve(href)})${trail}`;
      }
      case "strong":
      case "b":
        return markdown ? wrap("**", this.#inlineChildren(node)) : this.#inlineChildren(node);
      case "em":
      case "i":
        return markdown ? wrap("*", this.#inlineChildren(node)) : this.#inlineChildren(node);
      case "del":
      case "s":
      case "strike":
        return markdown ? wrap("~~", this.#inlineChildren(node)) : this.#inlineChildren(node);
      case "code":
      case "kbd":
      case "samp":
      case "tt": {
        const text = collapse(rawText(node));
        if (!markdown || !text.trim()) return text;
        const marker = fence(text, 1);
        const padded = text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text;
        return `${marker}${padded}${marker}`;
      }
      default:
        return INLINE.has(node.tagName) ? this.#inlineChildren(node) : ` ${this.#inlineChildren(node)} `;
    }
  }

  #code(pre: Element) {
    const text = rawText(pre).replace(/^\r?\n/u, "").trimEnd();
    if (!this.#markdown) return text;
    const code = pre.childNodes.find((child): child is Element => isElement(child) && child.tagName === "code");
    const language = [pre, ...code ? [code] : []].map(element => (
      attribute(element, "data-language") ?? attribute(element, "data-lang")
      ?? /(?:^|\s)(?:language|lang)-([\w+#.-]+)/u.exec(attribute(element, "class") ?? "")?.[1] ?? null
    )).find(Boolean) ?? "";
    const marker = fence(text, 3);
    return `${marker}${language}\n${text}\n${marker}`;
  }

  #list(list: Element) {
    const ordered = list.tagName === "ol";
    const start = Number.parseInt(attribute(list, "start") ?? "1", 10);
    let index = Number.isFinite(start) ? start : 1;
    const items: string[] = [];
    for (const child of list.childNodes) {
      if (!isElement(child) || this.#skipped(child)) continue;
      const content = child.tagName === "li"
        ? this.#blocks(child.childNodes, "\n")
        : this.#blocks([child], "\n");
      if (!content.trim()) continue;
      if (child.tagName !== "li") {
        items.push(content.split("\n").map(line => (line ? `  ${line}` : line)).join("\n"));
        continue;
      }
      const marker = ordered ? `${index}. ` : "- ";
      index += 1;
      const indent = " ".repeat(marker.length);
      items.push(content.split("\n").map((line, at) => (at === 0 ? `${marker}${line}` : line ? `${indent}${line}` : line)).join("\n"));
    }
    return items.join("\n");
  }

  #table(table: Element) {
    const rows: string[][] = [];
    const visit = (element: Element) => {
      for (const child of element.childNodes) {
        if (!isElement(child) || this.#skipped(child)) continue;
        if (child.tagName === "tr") {
          rows.push(child.childNodes.filter((cell): cell is Element => isElement(cell) && (cell.tagName === "td" || cell.tagName === "th"))
            .map(cell => tidy(this.#inlineChildren(cell)).replace(/\n/gu, " ").replace(/\|/gu, "\\|")));
        } else if (child.tagName === "thead" || child.tagName === "tbody" || child.tagName === "tfoot") {
          visit(child);
        }
      }
    };
    visit(table);
    const width = Math.max(0, ...rows.map(row => row.length));
    if (!width) return "";
    const padded = rows.map(row => [...row, ...Array<string>(width - row.length).fill("")]);
    if (!this.#markdown) return padded.map(row => row.join(" | ").trim()).join("\n");
    const line = (row: readonly string[]) => `| ${row.join(" | ")} |`;
    return [line(padded[0]!), line(Array<string>(width).fill("---")), ...padded.slice(1).map(line)].join("\n");
  }
}

export function renderHtml(nodes: readonly ChildNode[], options: HtmlRenderOptions) {
  return new HtmlRenderer(options).render(nodes);
}
