"use client";

/*
 * Exports:
 * - default WorkbenchStatsFeedback: agent friction reports for the selected projects, open or recently resolved or archived, defaulting to open
 *   unowned reports, searchable with painted matches, filterable by ownership and category, ordered by importance or recency, and selectable
 *   for archiving, resolving, reopening, or addressing in a new thread; open reports drag onto sidebar threads or create-new-thread.
 */
import { useContext, useDeferredValue, useEffect, useMemo, useState } from "react";
import {
  WORKBENCH_FEEDBACK_CATEGORIES,
  type WorkbenchFeedbackCategory,
  type WorkbenchFeedbackItem,
  type WorkbenchFeedbackSort,
  type WorkbenchFeedbackState,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import WorkbenchRelativeTime from "../../WorkbenchRelativeTime";
import RadioRow from "../../../ui/RadioRow";
import SearchField from "../../../ui/SearchField";
import { TextSearch } from "../../../../workbench/search/text-search";
import useSearchHighlight from "../../../../workbench/search/use-search-highlight";
import WorkbenchWorkspaceContext from "../../WorkbenchWorkspaceContext";
import useStats from "../use-stats";
import Skeleton, { statsReloadingClassName, statsRevealClassName } from "../../../ui/Skeleton";
import WorkbenchStatsFeedbackReport, { WorkbenchFeedbackReportSkeleton } from "./WorkbenchStatsFeedbackReport";
import WorkbenchStatsFeedbackSelectionBar from "./WorkbenchStatsFeedbackSelectionBar";
import { setFeedbackReportsState } from "./feedback-report-mutations";
import Draggable from "../../drag/Draggable";
import { tooltip } from "../../../ui/tooltip-attributes";
import { WORKBENCH_REFERENCE_DROP_TARGET_IDS } from "../../../../workbench/layout/workbench-drag";
import {
  FEEDBACK_CATEGORY_PRESENTATION,
  feedbackAddressProjectId,
  feedbackAuthorProjectId,
  feedbackReference,
  feedbackSearchText,
  countFeedbackCategories,
  selectFeedbackItems,
  type FeedbackOwnershipFilter,
} from "./stats-feedback-presentation";

/** Each closed list's time and wording; both keep reports for the same retention window. */
const CLOSED_PRESENTATION = {
  resolved: { at: (item: WorkbenchFeedbackItem) => item.resolvedAt, latest: "latest resolved", empty: "Nothing resolved in the last 7 days." },
  archived: { at: (item: WorkbenchFeedbackItem) => item.archivedAt, latest: "latest archived", empty: "Nothing archived in the last 7 days." },
} as const;

export default function WorkbenchStatsFeedback() {
  const { addressFeedback: onAddress, localProject, projectName, scope } = useStats();
  const { data: stats, loading } = useStats.feedback();
  const workspace = useContext(WorkbenchWorkspaceContext);
  const [status, setStatus] = useState<WorkbenchFeedbackState>("open");
  const [sort, setSort] = useState<WorkbenchFeedbackSort>("importance");
  const [categories, setCategories] = useState<ReadonlySet<WorkbenchFeedbackCategory>>(new Set());
  const [ownership, setOwnership] = useState<FeedbackOwnershipFilter>("unowned");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<HTMLDivElement | null>(null);
  // Report ids are only unique per daemon, so selection keys carry the daemon.
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const feedback = stats?.feedback ?? null;
  const open = status === "open";
  const items = (status === "open" ? feedback?.items : status === "resolved" ? feedback?.resolved : feedback?.archived) ?? [];
  const attached = scope.attachedDaemonId;
  const keyOf = (item: { daemonId?: string | null; id: number }) => `${item.daemonId ?? ""}:${item.id}`;
  // Selection follows the published reports, so deleted, moved or out-of-period reports simply stop counting.
  const selected = items.filter((item) => selectedKeys.has(keyOf(item)));
  // A new thread runs on this machine, so reports from elsewhere address this machine's folder of their project.
  const local = selected.map((item) => ({ ...item, projectId: localProject(item.projectId, item.daemonId) }));
  const addressProjectId = local.every((item) => item.projectId)
    ? feedbackAddressProjectId(local.map((item) => ({ ...item, projectId: item.projectId! })), feedback?.workbenchProjectId ?? null)
    : null;
  const toggleSelected = (key: string) => setSelectedKeys((current) => {
    const next = new Set(current);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  useEffect(() => {
    if (!selected.length) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setSelectedKeys(new Set());
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [selected.length]);
  const mutateSelected = async (mutate: (reports: { daemonId: string | null; id: number }[]) => Promise<void>, failure: string) => {
    if (!workspace || !selected.length) return;
    setBusy(true);
    setActionError("");
    try {
      await mutate(selected.map(({ daemonId, id }) => ({ daemonId: daemonId ?? attached, id })));
      setSelectedKeys(new Set());
    } catch (error) {
      setActionError(error instanceof Error ? error.message : failure);
    } finally {
      setBusy(false);
    }
  };
  const modelName = useStats.modelNames(items.flatMap(({ harness }) => harness ? [harness] : []));
  const searchQuery = useDeferredValue(query);
  const search = useMemo(() => TextSearch.parse(searchQuery), [searchQuery]);
  const searching = TextSearch.isActive(search);
  const searchTexts = useMemo(() => new Map(items.map((item) => [item, feedbackSearchText(item, {
    modelName: modelName(item.harness, item.model),
    projectName: projectName(feedbackAuthorProjectId(item), item.daemonId),
  })])), [items, modelName, projectName]);
  // Closed reports keep their latest-closure order and ignore ownership; a closed report no longer needs an owner.
  const { searched, visible } = useMemo(
    () => selectFeedbackItems(items, {
      categories, ownership: open ? ownership : "all", search, sort: open ? sort : null,
    }, (item) => searchTexts.get(item) ?? ""),
    [categories, items, open, ownership, search, searchTexts, sort],
  );
  const categoryCounts = useMemo(() => countFeedbackCategories(searched), [searched]);
  useSearchHighlight(results, searchQuery);
  const closed = status === "open" ? null : CLOSED_PRESENTATION[status];
  const newest = items.reduce((latest, item) => Math.max(latest, closed ? closed.at(item) ?? 0 : item.createdAt), 0);
  const resolvedCount = feedback?.resolved.length ?? 0;
  const archivedCount = feedback?.archived.length ?? 0;
  const toggle = (category: WorkbenchFeedbackCategory) => setCategories((current) => {
    const next = new Set(current);
    if (!next.delete(category)) next.add(category);
    return next;
  });
  const resetFor = <Value,>(set: (value: Value) => void) => (next: Value) => {
    set(next);
    setCategories(new Set());
    setSelectedKeys(new Set());
    setActionError("");
  };
  const address = () => {
    if (!addressProjectId || (!attached && selected.some((item) => !item.daemonId))) return;
    onAddress(addressProjectId, selected.map((item) => feedbackReference(item, {
      daemonId: item.daemonId ?? attached!,
      modelName: modelName(item.harness, item.model),
      projectName: projectName(feedbackAuthorProjectId(item), item.daemonId),
    })));
    setSelectedKeys(new Set());
  };
  const reportCount = status === "open" ? feedback?.total ?? 0 : status === "resolved" ? resolvedCount : archivedCount;
  return (
    <section aria-busy={loading} aria-labelledby="feedback-heading" className={`space-y-3 [--hue-chroma:60%] ${statsReloadingClassName(loading && Boolean(stats))}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="m-0 text-[1rem] font-semibold text-text" id="feedback-heading">Agent feedback</h2>
        {reportCount ? (
          <span className={`text-[0.72rem] text-fg/muted ${statsRevealClassName}`}>
            {reportCount} {status} {reportCount === 1 ? "report" : "reports"}
            {newest ? <> · {closed?.latest ?? "newest"} <WorkbenchRelativeTime timestampMs={newest} /></> : null}
          </span>
        ) : null}
      </div>
      {!feedback ? (
        <div aria-hidden="true" className="space-y-3">
          <div className="flex gap-1">{[0, 1, 2, 3].map((index) => <Skeleton className="h-6 w-20 rounded-full" key={index} />)}</div>
          {[0, 1, 2].map((index) => <WorkbenchFeedbackReportSkeleton index={index} key={index} />)}
        </div>
      ) : !feedback.total && !resolvedCount && !archivedCount ? (
        <p className={`m-0 py-1 text-[0.8rem] text-fg/muted ${statsRevealClassName}`}>No agent feedback in this period.</p>
      ) : (
        <>
          <SearchField
            ariaLabel="Search feedback"
            onChange={setQuery}
            placeholder={"Search feedback · \"exact phrase\" · -exclude"}
            shortcut
            status={searching ? `${visible.length} ${visible.length === 1 ? "match" : "matches"}` : null}
            value={query}
          />
          <div aria-live="polite" className="sr-only">
            {searching ? `${visible.length} matching ${visible.length === 1 ? "report" : "reports"}` : ""}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <RadioRow
              ariaLabel="Feedback status"
              onChange={resetFor(setStatus)}
              options={[
                { label: `Open ${feedback.total}`, tooltip: "Reports still waiting to be handled", value: "open" },
                { label: `Resolved ${resolvedCount}`, tooltip: "Reports resolved in the last 7 days; they are deleted after that", value: "resolved" },
                { label: `Archived ${archivedCount}`, tooltip: "Reports set aside unresolved in the last 7 days; they are deleted after that", value: "archived" },
              ]}
              value={status}
            />
            <div aria-label="Feedback categories" className="flex flex-wrap gap-1" role="group">
              {WORKBENCH_FEEDBACK_CATEGORIES.map((category) => {
                const count = categoryCounts.find((row) => row.category === category)?.count ?? 0;
                const on = categories.has(category);
                const { label, tagClassName } = FEEDBACK_CATEGORY_PRESENTATION[category];
                return (
                  <button
                    aria-pressed={on}
                    className={`
                      inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[0.74rem] font-semibold transition
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
                      disabled:cursor-default
                      ${!count ? "text-fg/35" : on || !categories.size ? tagClassName : "text-fg/muted hover:bg-fg/7"}
                      ${on ? "ring-1 ring-inset ring-current" : ""}
                    `}
                    disabled={!count}
                    key={category}
                    onClick={() => toggle(category)}
                    {...tooltip(count ? `${on ? "Stop showing only" : "Show only"} ${label.toLowerCase()} reports` : `No ${label.toLowerCase()} reports`)}
                    type="button"
                  >
                    {label}
                    <span className="font-normal tabular-nums opacity-80">{count}</span>
                  </button>
                );
              })}
            </div>
            {open ? (
              <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                <RadioRow
                  ariaLabel="Feedback display"
                  onChange={resetFor(setOwnership)}
                  options={[
                    { label: "Unowned", tooltip: "Reports not attached to a thread", value: "unowned" },
                    { label: "All", tooltip: "All reports, including ones attached to a thread", value: "all" },
                  ]}
                  value={ownership}
                />
                <RadioRow
                  ariaLabel="Feedback order"
                  onChange={setSort}
                  options={[
                    { label: "Most important", tooltip: "Strongest authors first", value: "importance" },
                    { label: "Newest", tooltip: "Latest reports first", value: "newest" },
                  ]}
                  value={sort}
                />
              </div>
            ) : null}
          </div>
          <div ref={setResults}>
            {visible.length ? (
              <ol aria-label="Agent feedback reports" aria-multiselectable className={`-mx-3 my-0 grid gap-y-1 p-0 ${statsRevealClassName}`} role="listbox">
                {visible.map((item) => {
                  const key = keyOf(item);
                  const daemonId = item.daemonId ?? attached;
                  const report = (
                    <WorkbenchStatsFeedbackReport
                      clamp={!searching}
                      item={item}
                      modelName={modelName(item.harness, item.model)}
                      onToggle={() => toggleSelected(key)}
                      selected={selectedKeys.has(key)}
                    />
                  );
                  // Only open reports can still be handed to a thread.
                  if (!daemonId || !open) return <div className="contents" key={key}>{report}</div>;
                  return (
                    <Draggable
                      dropTargetIds={WORKBENCH_REFERENCE_DROP_TARGET_IDS}
                      key={key}
                      label={item.title}
                      payload={{
                        reference: feedbackReference(item, {
                          daemonId,
                          modelName: modelName(item.harness, item.model),
                          projectName: projectName(feedbackAuthorProjectId(item), item.daemonId),
                        }),
                        type: "reference",
                      }}
                    >
                      {report}
                    </Draggable>
                  );
                })}
              </ol>
            ) : (
              <p className={`m-0 flex flex-wrap items-center gap-x-2 py-1 text-[0.8rem] text-fg/muted ${statsRevealClassName}`}>
                {searching && !searched.length
                  ? <span>No reports match <q className="font-semibold text-text">{searchQuery.trim()}</q>.</span>
                  : !items.length
                    ? <span>{closed?.empty ?? "No open feedback in this period."}</span>
                    : <span>No feedback matches these filters.</span>}
                {searching ? (
                  <button
                    className="
                      rounded-md px-1 text-fg/muted hover:bg-fg/7 hover:text-text
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
                    "
                    onClick={() => setQuery("")}
                    type="button"
                  >
                    Clear search
                  </button>
                ) : null}
              </p>
            )}
          </div>
          {open && feedback.total > items.length ? (
            <p className="m-0 text-[0.72rem] text-fg/muted">
              {searching ? "Searching" : "Showing"} the {items.length} most important of {feedback.total} reports.
              {" "}Narrow the period to {searching ? "search" : "see"} the rest.
            </p>
          ) : null}
        </>
      )}
      <WorkbenchStatsFeedbackSelectionBar
        addressBlocked={addressProjectId ? null : local.some(({ projectId }) => !projectId)
          ? "Some selected feedback belongs to a project this machine has no folder for."
          : "The selected feedback belongs to more than one project; address one project at a time."}
        busy={busy}
        error={actionError}
        onAddress={address}
        onSetState={(next) => void mutateSelected(
          (reports) => setFeedbackReportsState(workspace!, reports, next),
          `Unable to mark the selected feedback ${next}.`,
        )}
        selection={selected.length ? { counts: countFeedbackCategories(selected), total: selected.length } : null}
        status={status}
      />
    </section>
  );
}
