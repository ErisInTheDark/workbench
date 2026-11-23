/*
 * Exports:
 * - ThreadWebSearchSequence: adjacent web search actions, one step row each.
 * - ThreadWebSearchOutput: optional enriched search result data.
 * - ThreadWebSearchActionRow: render one search action summary.
 * - default ThreadWebSearchItem: one web search action as a step row opening onto its details.
 */
"use client";

import type { ReactNode } from "react";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { BookSearchIcon } from "../workbench-icons";
import ThreadStepRow from "./ThreadStepRow";
import ThreadSummaryText from "./ThreadSummaryText";
import { truncateThreadText } from "./thread-view-formatters";
import { isNonEmptyString, isThreadWebSearchPlaceholder } from "./thread-web-search-state";
import { formatWebUrlLabel, ThreadExternalUrl, ThreadWebDetailLine, ThreadWebSource, ThreadWebSourceList } from "./thread-web-parts";

type WebSearchItem = Extract<ThreadItem, { type: "webSearch" }>;

export interface ThreadWebSearchOutput {
  sources: Array<{
    snippet?: string | null;
    title?: string | null;
    url?: string | null;
  }>;
  status: string | null;
  text: string;
}

const JSON_BLOCK_CLASS = "m-0 max-w-full overflow-x-auto whitespace-pre rounded-[0.9rem] bg-[color-mix(in_srgb,var(--text)_4%,transparent)] px-4 py-3 font-mono text-[0.78em] leading-[1.6] text-text";
const INLINE_CODE_CLASS = "rounded-[0.35rem] bg-[color-mix(in_srgb,var(--text)_7%,transparent)] px-[0.34em] py-[0.08em] font-mono text-[0.78em] leading-[1.6] text-text";
const ROW_LABEL_CLASS = "shrink-0 text-fg/muted";
const ROW_VALUE_CLASS = "min-w-0 break-words font-medium text-text";

function uniqueNonEmptyStrings(values: Array<string | null | undefined>) {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    const normalized = value?.trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }

  return result;
}

function getSearchQueries(item: WebSearchItem) {
  if (item.action?.type === "search") {
    return uniqueNonEmptyStrings([
      item.action.query,
      ...(item.action.queries ?? []),
      item.query,
    ]);
  }

  return uniqueNonEmptyStrings([item.query]);
}

interface ParsedSearchQuery {
  scope: string | null;
  terms: string;
}

function formatSearchScope(value: string) {
  const trimmedValue = value.trim();
  if (!trimmedValue) {
    return "";
  }

  try {
    return formatWebUrlLabel(trimmedValue.match(/^https?:\/\//iu) ? trimmedValue : `https://${trimmedValue}`);
  } catch {
    return truncateThreadText(trimmedValue.replace(/^https?:\/\//iu, ""), 96);
  }
}

function parseSearchQuery(query: string): ParsedSearchQuery {
  const trimmedQuery = query.trim();
  const siteMatch = /^site:(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]*))?$/iu.exec(trimmedQuery);
  if (!siteMatch) {
    return {
      scope: null,
      terms: trimmedQuery,
    };
  }

  const rawScope = siteMatch[1] ?? siteMatch[2] ?? siteMatch[3] ?? "";
  const terms = (siteMatch[4] ?? "").trim();
  if (!rawScope.trim() || !terms) {
    return {
      scope: null,
      terms: trimmedQuery,
    };
  }

  return {
    scope: formatSearchScope(rawScope),
    terms,
  };
}

function getParsedSearchQueries(item: WebSearchItem) {
  return getSearchQueries(item).map((query) => ({
    query,
    ...parseSearchQuery(query),
  }));
}

function formatSearchQueryLabel(query: string) {
  const parsedQuery = parseSearchQuery(query);
  return parsedQuery.scope
    ? (
      <>
        <span>{parsedQuery.scope}</span>
        <span> for </span>
        <span>{truncateThreadText(parsedQuery.terms, 96)}</span>
      </>
    )
    : truncateThreadText(parsedQuery.terms, 96);
}

function getWebSearchSummary(item: WebSearchItem): ReactNode {
  const action = item.action;

  if (action?.type === "search") {
    const queries = getSearchQueries(item);
    if (queries.length > 1) {
      const parsedQueries = queries.map(parseSearchQuery);
      const sharedScope = parsedQueries[0]?.scope && parsedQueries.every((query) => query.scope === parsedQueries[0]?.scope)
        ? parsedQueries[0].scope
        : null;

      return (
        <>
          <span>{sharedScope ? "Searched " : "Searched web: "}</span>
          {sharedScope ? <span className="font-medium text-text">{sharedScope}</span> : null}
          {sharedScope ? <span>: </span> : null}
          <span className="font-medium text-text">{queries.length} queries</span>
        </>
      );
    }

    return (
      <>
        <span>Searched </span>
        <span className="font-medium text-text">{formatSearchQueryLabel(queries[0] ?? "search")}</span>
      </>
    );
  }

  if (action?.type === "openPage" && isNonEmptyString(action.url)) {
    return (
      <>
        <span>Opened page: </span>
        <span className="font-medium text-text">{formatWebUrlLabel(action.url)}</span>
      </>
    );
  }

  if (action?.type === "findInPage") {
    return (
      <>
        <span>Searched page: </span>
        <span className="font-medium text-text">{truncateThreadText(action.pattern?.trim() || item.query || "page", 96)}</span>
      </>
    );
  }

  if (isNonEmptyString(item.query)) {
    return (
      <>
        <span>Used web search: </span>
        <span className="font-medium text-text">{truncateThreadText(item.query, 96)}</span>
      </>
    );
  }

  return <ThreadSummaryText text="Used web search" />;
}

function ThreadQueriesList ({
  queries,
}: {
  queries: string[];
}) {
  if (!queries.length) {
    return null;
  }

  return (
    <div className="space-y-2">
      <p className="m-0 text-[0.67em] uppercase tracking-[0.18em] text-fg/muted">
        {queries.length === 1 ? "Query" : "Queries"}
      </p>
      <ul className="m-0 space-y-1 pl-4 text-[0.84em] leading-[1.6] text-text">
        {queries.map((query) => (
          <li key={query} className="break-words">
            {query}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ThreadWebSearchActionRow ({
  item,
}: {
  item: WebSearchItem;
}) {
  const action = item.action;
  const queries = getSearchQueries(item);

  if (action?.type === "search" && queries.length) {
    const parsedQueries = getParsedSearchQueries(item);
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 align-bottom">
        <span className={ROW_LABEL_CLASS}>Searched</span>
        <span className="min-w-0 break-words text-text">
          {parsedQueries.map((query, index) => (
            <span key={query.query}>
              {index ? <span>, </span> : null}
              {query.scope ? (
                <>
                  <span className="font-medium">{query.scope}</span>
                  <span className="text-fg/muted"> for </span>
                  <span className="font-medium">{query.terms}</span>
                </>
              ) : (
                <span className="font-medium">{query.terms}</span>
              )}
            </span>
          ))}
        </span>
      </span>
    );
  }

  if (action?.type === "openPage" && isNonEmptyString(action.url)) {
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 align-bottom">
        <span className={ROW_LABEL_CLASS}>Opened</span>
        <span className="min-w-0"><ThreadExternalUrl url={action.url} /></span>
      </span>
    );
  }

  if (action?.type === "findInPage") {
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 align-bottom">
        <span className={ROW_LABEL_CLASS}>Searched page</span>
        <span className="min-w-0 break-words text-text">{action.pattern?.trim() || item.query || "page"}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 align-bottom">
      <span className={ROW_LABEL_CLASS}>Web</span>
      <span className="min-w-0 break-words text-text">{item.query || "Used web"}</span>
    </span>
  );
}

function ThreadWebSearchOutputDetails ({
  output,
}: {
  output: ThreadWebSearchOutput;
}) {
  const sources = output.sources.filter((source) => isNonEmptyString(source.url) || isNonEmptyString(source.title) || isNonEmptyString(source.snippet));

  return (
    <div className="space-y-3">
      {isNonEmptyString(output.status) ? (
        <ThreadWebDetailLine
          label="Status:"
          value={<span>{output.status}</span>}
        />
      ) : null}
      {isNonEmptyString(output.text) ? (
        <div className="space-y-2">
          <p className="m-0 text-[0.67em] uppercase tracking-[0.18em] text-fg/muted">Output</p>
          <pre className={JSON_BLOCK_CLASS}>{output.text.trim()}</pre>
        </div>
      ) : null}
      {sources.length ? (
        <div className="space-y-2">
          <p className="m-0 text-[0.67em] uppercase tracking-[0.18em] text-fg/muted">Sources</p>
          <ThreadWebSourceList>
            {sources.map((source, index) => (
              <ThreadWebSource key={`${source.url ?? ""}:${source.title ?? ""}:${index}`}
                snippet={source.snippet} title={source.title} url={source.url} />
            ))}
          </ThreadWebSourceList>
        </div>
      ) : null}
    </div>
  );
}

function ThreadWebSearchDetails ({
  item,
  output,
}: {
  item: WebSearchItem;
  output?: ThreadWebSearchOutput | null;
}) {
  const action = item.action;
  const queries = getSearchQueries(item);
  const hasOutput = Boolean(output);

  return (
    <>
      {action?.type === "search" && !hasOutput ? (
        <ThreadWebSearchActionRow item={item} />
      ) : action?.type === "search" || queries.length ? (
        <ThreadQueriesList queries={queries} />
      ) : null}
      {action?.type === "openPage" && isNonEmptyString(action.url) && !hasOutput ? (
        <ThreadWebSearchActionRow item={item} />
      ) : action?.type === "openPage" && isNonEmptyString(action.url) ? (
        <ThreadWebDetailLine
          label="URL:"
          value={<ThreadExternalUrl url={action.url} />}
        />
      ) : null}
      {action?.type === "findInPage" ? (
        <>
          {isNonEmptyString(action.url) ? (
            <ThreadWebDetailLine
              label="URL:"
              value={<ThreadExternalUrl url={action.url} />}
            />
          ) : null}
          {isNonEmptyString(action.pattern) ? (
            <ThreadWebDetailLine
              label="Pattern:"
              value={<code className={INLINE_CODE_CLASS}>{action.pattern.trim()}</code>}
            />
          ) : null}
        </>
      ) : null}
      {output ? <ThreadWebSearchOutputDetails output={output} /> : null}
      {action?.type === "other" ? (
        <div className="space-y-2">
          <p className="m-0 text-[0.67em] uppercase tracking-[0.18em] text-fg/muted">Action</p>
          <pre className={JSON_BLOCK_CLASS}>{JSON.stringify(action, null, 2)}</pre>
        </div>
      ) : null}
    </>
  );
}

export function ThreadWebSearchSequence ({
  items,
}: {
  items: WebSearchItem[];
}) {
  const visibleItems = items.filter((item) => !isThreadWebSearchPlaceholder(item));
  if (!visibleItems.length) {
    return null;
  }

  return <>{visibleItems.map((item) => <ThreadWebSearchItem item={item} key={item.id} />)}</>;
}

export default function ThreadWebSearchItem ({
  item,
  output = null,
}: {
  item: WebSearchItem;
  output?: ThreadWebSearchOutput | null;
}) {
  if (isThreadWebSearchPlaceholder(item)) {
    return null;
  }

  const shouldOpen = !item.action || item.action.type === "other";

  return (
    <ThreadStepRow defaultOpen={shouldOpen} icon={<BookSearchIcon size={16} />} summary={<span className="truncate">{getWebSearchSummary(item)}</span>}>
      <ThreadWebSearchDetails item={item} output={output} />
    </ThreadStepRow>
  );
}
