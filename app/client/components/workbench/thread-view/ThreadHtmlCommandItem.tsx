/*
 * Exports:
 * - default ThreadHtmlCommandItem: one `wb html` call as a run step: an outline opens onto its section tree, a text search onto its
 *   matches, a read onto the markdown it returned; a call that fetched its url first notes it and leads its body with that fetch.
 */
"use client";

import type { ReactNode } from "react";

import { readHtmlToolResult, type HtmlToolResult } from "workbench-shared/workbench/html/html-tool-results";
import {
  isWorkbenchHtmlUrlTarget, type WorkbenchHtmlOperation,
} from "../../../workbench/thread/command-matchers/workbench-command-rendering";
import MarkdownRender from "../../ui/MarkdownRender";
import { FileTextIcon, ListIcon, SearchIcon } from "../workbench-icons";
import ThreadStepRow from "./ThreadStepRow";
import { isFailedStep, stepLabel, stepLabels, type StepLabels, type StepState } from "./thread-step";
import { formatByteSize } from "./thread-view-formatters";
import { formatWebUrlLabel, ThreadWebFetchDetails, threadWebPlainBody } from "./thread-web-parts";

type Action = WorkbenchHtmlOperation["action"];
type AnyResult = HtmlToolResult<Action>;

const LABELS: Record<Action, StepLabels> = {
  outline: stepLabels("Outlining", "Outlined", "Failed to outline"),
  find: stepLabels("Finding", "Found", "Failed to find"),
  read: stepLabels("Reading", "Read", "Failed to read"),
};

const ICONS: Record<Action, ReactNode> = {
  outline: <ListIcon size={16} />,
  find: <SearchIcon size={16} />,
  read: <FileTextIcon size={16} />,
};

function compactChars(chars: number) {
  return chars < 1000 ? `${chars} chars` : `${(chars / 1000).toFixed(1)}k chars`;
}

/** The page as its result titles it or, before that, as the call named it. */
function pageName(target: string, result: AnyResult | null) {
  if (result?.title?.trim()) return result.title.trim();
  if (isWorkbenchHtmlUrlTarget(target)) return formatWebUrlLabel(result?.url ?? target);
  return target.split(/[\\/]/u).pop() || target;
}

function highlight(text: string, pattern: string) {
  const at = pattern ? text.toLowerCase().indexOf(pattern.toLowerCase()) : -1;
  if (at < 0) return text;
  return <>
    {text.slice(0, at)}
    <mark className="rounded-sm bg-accent/20 px-0.5 text-text">{text.slice(at, at + pattern.length)}</mark>
    {text.slice(at + pattern.length)}
  </>;
}

function OutlineDetails({ result }: { result: HtmlToolResult<"outline"> }) {
  if (!result.sections.length) return <p className="m-0 text-[0.86em] text-fg/muted">No headings.</p>;
  const top = Math.min(...result.sections.map(section => section.depth));
  return (
    <ul className="m-0 list-none space-y-0.5 p-0 text-[0.84em] leading-[1.55]">
      {result.sections.map(section => (
        <li key={section.ref} className="flex min-w-0 items-baseline gap-2" style={{ paddingLeft: `${(section.depth - top) * 0.9}rem` }}>
          <code className="shrink-0 font-mono text-[0.86em] text-fg/muted">{section.ref}</code>
          <span className="min-w-0 truncate text-text">{section.heading}</span>
          <span className="ml-auto shrink-0 text-[0.86em] text-fg/muted">{compactChars(section.chars)}</span>
        </li>
      ))}
    </ul>
  );
}

function FindDetails({ pattern, result }: { pattern: string; result: HtmlToolResult<"find"> }) {
  if (!result.matches.length) return <p className="m-0 text-[0.86em] text-fg/muted">No matches.</p>;
  return (
    <ul className="m-0 list-none space-y-1.5 p-0">
      {result.matches.map((match, index) => (
        <li key={index} className="min-w-0 text-[0.84em] leading-[1.55]">
          {match.heading ? (
            <p className="m-0 flex min-w-0 items-baseline gap-2 text-[0.88em] text-fg/muted">
              {match.ref ? <code className="shrink-0 font-mono">{match.ref}</code> : null}
              <span className="min-w-0 truncate">{match.heading}</span>
            </p>
          ) : null}
          <p className="m-0 break-words text-text">{highlight(match.excerpt, pattern)}</p>
        </li>
      ))}
      {result.total > result.matches.length ? (
        <li className="text-[0.78em] text-fg/muted">{result.total - result.matches.length} more not shown</li>
      ) : null}
    </ul>
  );
}

function ReadDetails({ result }: { result: HtmlToolResult<"read"> }) {
  const end = result.offset + result.markdown.length;
  return (
    <div className="space-y-1">
      <div className="max-h-[28rem] overflow-auto">
        <MarkdownRender markdown={result.markdown} />
      </div>
      {result.offset > 0 || end < result.total ? (
        <p className="m-0 text-[0.74em] text-fg/muted">Characters {result.offset}–{end} of {result.total}</p>
      ) : null}
    </div>
  );
}

function readResult(operation: WorkbenchHtmlOperation, structured: unknown): AnyResult | null {
  return operation.action === "outline" ? readHtmlToolResult("outline", structured)
    : operation.action === "find" ? readHtmlToolResult("find", structured)
      : readHtmlToolResult("read", structured);
}

export default function ThreadHtmlCommandItem({ durationMs, operation, output, state, structured }: {
  durationMs: number | null;
  operation: WorkbenchHtmlOperation;
  output: string;
  state: StepState;
  structured: unknown;
}) {
  const failed = isFailedStep(state);
  const result = readResult(operation, structured);
  const page = pageName(operation.target, result);
  let subject = page;
  let meta: string[] = [];
  let details: ReactNode = null;
  if (operation.action === "outline") {
    const outline = readHtmlToolResult("outline", structured);
    meta = outline ? [`${outline.sections.length} ${outline.sections.length === 1 ? "section" : "sections"}`] : [];
    details = outline ? <OutlineDetails result={outline} /> : null;
  } else if (operation.action === "find") {
    const found = readHtmlToolResult("find", structured);
    subject = `“${operation.pattern}”`;
    meta = [...found ? [`${found.total} ${found.total === 1 ? "match" : "matches"}`] : [], `in ${page}`];
    details = found ? <FindDetails pattern={operation.pattern} result={found} /> : null;
  } else {
    const read = readHtmlToolResult("read", structured);
    const headings = read?.sections.map(section => section.heading) ?? [];
    subject = headings.length ? headings.join(", ") : operation.sections.length ? operation.sections.join(", ") : page;
    meta = [...read ? [compactChars(read.markdown.length)] : [], ...headings.length || operation.sections.length ? [`from ${page}`] : []];
    details = read ? <ReadDetails result={read} /> : null;
  }
  const fetched = result?.fetched ?? null;
  if (fetched) meta = [...meta, `fetched · ${formatByteSize(fetched.bytes)}`];
  const renderContent = details && !failed
    ? () => <div className="space-y-2">
      {fetched ? <ThreadWebFetchDetails fetched={fetched} /> : null}
      {details}
    </div>
    : threadWebPlainBody(state, output);
  return (
    <ThreadStepRow
      icon={ICONS[operation.action]}
      iconClassName={failed ? "text-danger" : undefined}
      label={stepLabel(LABELS[operation.action], state)}
      meta={meta}
      progress={{ durationMs, state }}
      renderContent={renderContent}
      subject={subject}
    />
  );
}
