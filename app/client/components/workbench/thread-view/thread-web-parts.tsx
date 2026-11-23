/*
 * Exports:
 * - formatWebUrlLabel/webHost: a url as host plus path, or its bare host, for step lines and links.
 * - formatWebBytes: a byte count as B, KB or MB.
 * - ThreadExternalUrl: an external link labelled by host and path, opening in a new tab.
 * - ThreadWebSource/ThreadWebSourceList: one web source as a list item (title link, host and date, two-line snippet) and their list.
 * - ThreadWebDetailLine: one muted label and value line inside a web step's details.
 * - shortContentType: a content type's subtype, for step metadata.
 * - ThreadWebFetchDetails: a fetch's url, page title, saved path, type and size.
 * - threadWebPlainBody: a web or html step's body when it has no structured result: its failure, or its agent-facing text.
 */
"use client";

import type { ReactNode } from "react";
import type { WebFetchResult } from "workbench-shared/workbench/web/web-tool-results";

import MarkdownRender from "../../ui/MarkdownRender";
import { isFailedStep, type StepState } from "./thread-step";
import { truncateThreadText } from "./thread-view-formatters";

export function formatWebUrlLabel(url: string) {
  try {
    const parsedUrl = new URL(url);
    const path = `${parsedUrl.pathname}${parsedUrl.search}`.replace(/\/$/, "");
    return truncateThreadText(`${parsedUrl.host}${path || ""}`, 96);
  } catch {
    return truncateThreadText(url, 96);
  }
}

export function webHost(url: string) {
  try {
    return new URL(url).host.replace(/^www\./u, "");
  } catch {
    return null;
  }
}

export function formatWebBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ThreadExternalUrl({ children, url }: { children?: ReactNode; url: string }) {
  return (
    <a
      className="break-all text-accent underline-offset-3 hover:underline focus-visible:underline focus-visible:outline-none"
      href={url}
      rel="noreferrer"
      target="_blank"
    >
      {children ?? formatWebUrlLabel(url)}
    </a>
  );
}

export function ThreadWebSource({ published, snippet, title, url }: {
  published?: number | null;
  snippet?: string | null;
  title?: string | null;
  url?: string | null;
}) {
  const host = url ? webHost(url) : null;
  const heading = title?.trim() || (url ? formatWebUrlLabel(url) : null);
  return (
    <li className="min-w-0">
      <p className="m-0 text-[0.84em] leading-[1.5] text-text">
        {url ? <ThreadExternalUrl url={url}>{heading}</ThreadExternalUrl> : heading}
      </p>
      {host || published ? (
        <p className="m-0 text-[0.74em] leading-[1.5] text-fg/muted">
          {[host, published ? new Date(published).toLocaleDateString() : null].filter(Boolean).join(" · ")}
        </p>
      ) : null}
      {snippet?.trim() ? (
        <p className="m-0 line-clamp-2 text-[0.78em] leading-[1.55] text-fg/muted">{snippet.trim()}</p>
      ) : null}
    </li>
  );
}

export function ThreadWebSourceList({ children }: { children: ReactNode }) {
  return <ul className="m-0 list-none space-y-2 p-0">{children}</ul>;
}

export function ThreadWebDetailLine({ label, value }: { label: string; value: ReactNode }) {
  return (
    <p className="m-0 flex flex-wrap items-baseline gap-2 text-[0.78em] leading-[1.6] text-fg/muted">
      <span>{label}</span>
      <span className="min-w-0 text-text">{value}</span>
    </p>
  );
}

/** `text/html` as `html`. */
export function shortContentType(contentType: string) {
  return contentType.split(";")[0]!.split("/").pop()?.replace(/^x-/u, "") ?? contentType;
}

export function ThreadWebFetchDetails({ fetched }: { fetched: WebFetchResult }) {
  return (
    <div className="space-y-1">
      <ThreadWebDetailLine label="URL" value={<ThreadExternalUrl url={fetched.url} />} />
      {fetched.title ? <ThreadWebDetailLine label="Title" value={fetched.title} /> : null}
      <ThreadWebDetailLine label="Saved" value={<code className="break-all font-mono text-[0.92em]">{fetched.path}</code>} />
      <ThreadWebDetailLine label="Type" value={`${fetched.contentType} · ${formatWebBytes(fetched.bytes)}`} />
    </div>
  );
}

/** A failed call's text, or the agent-facing text of a call without a structured result (a CLI run). */
export function threadWebPlainBody(state: StepState, output: string) {
  const text = output.trim();
  if (!text || state === "inProgress") return undefined;
  return isFailedStep(state)
    ? () => <p className="m-0 whitespace-pre-wrap break-words text-[0.86em] text-fg/muted">{text.slice(0, 800)}</p>
    : () => <div className="max-h-[28rem] overflow-auto"><MarkdownRender markdown={text} /></div>;
}
