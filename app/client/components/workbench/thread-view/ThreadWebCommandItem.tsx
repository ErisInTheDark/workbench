/*
 * Exports:
 * - default ThreadWebCommandItem: one `wb web` call as a run step: a search opens onto its results; a page fetch onto where it
 *   came from and where it was saved.
 */
"use client";

import { readWebToolResult } from "workbench-shared/workbench/web/web-tool-results";
import type { WorkbenchWebOperation } from "../../../workbench/thread/command-matchers/workbench-command-rendering";
import { BookSearchIcon, DownloadIcon } from "../workbench-icons";
import ThreadStepRow from "./ThreadStepRow";
import { isFailedStep, stepLabel, stepLabels, type StepState } from "./thread-step";
import {
  formatWebUrlLabel, shortContentType, ThreadWebFetchDetails, ThreadWebSource, ThreadWebSourceList, threadWebPlainBody,
} from "./thread-web-parts";
import { formatByteSize } from "./thread-view-formatters";

const SEARCH = stepLabels("Searching the web for", "Searched the web for", "Failed to search the web for");
const FETCH = stepLabels("Fetching", "Fetched", "Failed to fetch");

interface StepProps {
  durationMs: number | null;
  output: string;
  state: StepState;
  structured: unknown;
}

function SearchStep({ durationMs, operation, output, state, structured }: StepProps & {
  operation: Extract<WorkbenchWebOperation, { action: "search" }>;
}) {
  const result = readWebToolResult("search", structured);
  const failed = isFailedStep(state);
  const meta = result ? [`${result.results.length} ${result.results.length === 1 ? "result" : "results"}`, `via ${result.provider.name}`] : [];
  const renderContent = result && !failed
    ? () => result.results.length ? (
      <ThreadWebSourceList>
        {result.results.map((source, index) => (
          <ThreadWebSource key={`${source.url}:${index}`} published={source.published ?? null}
            snippet={source.content ?? null} title={source.title ?? null} url={source.url} />
        ))}
      </ThreadWebSourceList>
    ) : <p className="m-0 text-[0.86em] text-fg/muted">No results.</p>
    : threadWebPlainBody(state, output);
  return (
    <ThreadStepRow
      icon={<BookSearchIcon size={16} />}
      iconClassName={failed ? "text-danger" : undefined}
      label={stepLabel(SEARCH, state)}
      meta={meta}
      progress={{ durationMs, state }}
      renderContent={renderContent}
      subject={operation.query}
    />
  );
}

function FetchStep({ durationMs, operation, output, state, structured }: StepProps & {
  operation: Extract<WorkbenchWebOperation, { action: "fetch" }>;
}) {
  const result = readWebToolResult("fetch", structured);
  const failed = isFailedStep(state);
  return (
    <ThreadStepRow
      icon={<DownloadIcon size={16} />}
      iconClassName={failed ? "text-danger" : undefined}
      label={stepLabel(FETCH, state)}
      meta={result ? [shortContentType(result.contentType), formatByteSize(result.bytes)] : []}
      progress={{ durationMs, state }}
      renderContent={result && !failed ? () => <ThreadWebFetchDetails fetched={result} /> : threadWebPlainBody(state, output)}
      subject={formatWebUrlLabel(result?.url ?? operation.url)}
    />
  );
}

export default function ThreadWebCommandItem({ durationMs, operation, output, state, structured }: StepProps & {
  operation: WorkbenchWebOperation;
}) {
  return operation.action === "search"
    ? <SearchStep durationMs={durationMs} operation={operation} output={output} state={state} structured={structured} />
    : <FetchStep durationMs={durationMs} operation={operation} output={output} state={state} structured={structured} />;
}
