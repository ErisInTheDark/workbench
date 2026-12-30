/*
 * Exports:
 * - default ThreadErrorCard: render the thread error a failed provider turn left until the thread continues, and when auto resume will continue it (or, on an attended-only provider, when usage returns).
 */

import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { THREAD_STATUS_LABELS, usageLimitWaitKind } from "workbench-shared/workbench/thread/thread-status";
import { formatRateLimitResetTime } from "../../../workbench/rate-limit-display";
import ErrorCard from "../../ui/ErrorCard";

export default function ThreadErrorCard({ lifecycle, provider, onCancelAutoResume }: {
  lifecycle: WorkbenchThreadLifecycle | null | undefined;
  provider?: string | undefined;
  onCancelAutoResume: () => void;
}) {
  if (lifecycle?.kind !== "needsAttention" || lifecycle.reason !== "providerFailed") return null;
  const verb = THREAD_STATUS_LABELS[usageLimitWaitKind(provider ?? "")];
  const resume = lifecycle.resumeAt !== undefined ? `Usage limit. ${verb} at ${formatRateLimitResetTime(lifecycle.resumeAt)}.`
    : lifecycle.resumeWhenReachable ? "Connection lost. Resumes once the provider is reachable." : null;
  return <div className="mt-6" data-thread-error-card="true">
    <ErrorCard label="Thread error">{lifecycle.error}</ErrorCard>
    {resume ? <p className="mx-3.5 mt-2 mb-0 flex items-center gap-2 text-[0.86em] text-fg/muted">
      <span>{resume}</span>
      <button type="button" className="cursor-pointer underline" onClick={onCancelAutoResume}>Cancel</button>
    </p> : null}
  </div>;
}
