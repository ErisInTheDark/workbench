"use client";

/*
 * Exports:
 * - default WorkbenchStatsLimits: an even grid of limit cards, one per account signed in now on some machine, leading
 *   with the windows that bind or worry and folding the rest into chips.
 */
import { DaemonIdSchema } from "workbench-shared/workbench/identity";
import { statsRangeShape, type WorkbenchStatsSectionData } from "workbench-shared/workbench/stats/workbench-stats-contract";
import { AccountName } from "../../../../workbench/account-name";
import { useNetworkReach } from "../../../../workbench/network/use-network-reach";
import useMinuteClock from "../../../../workbench/use-minute-clock";
import useStats from "../use-stats";
import Skeleton, { statsReloadingClassName, statsRevealClassName } from "../../../ui/Skeleton";
import { formatPercent } from "../stats-formatters";
import StatsLoading from "../StatsLoading";
import {
  currentLimitWindows, largestLimitWindow, limitAccountNames, limitResolution, limitUsageByBucket,
  type LimitAccountName, type StatsLimitBuckets,
} from "./stats-limit-usage";
import WorkbenchStatsLimitCard from "./WorkbenchStatsLimitCard";

type Limit = WorkbenchStatsSectionData<"limits">["rateLimits"][number];
/** Equal columns wide enough for an account's title, whatever lands in each row. */
const cardGridClassName = "grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-x-8 gap-y-5";
function formatDuration(ms: number) {
  const hours = ms / 3_600_000;
  return hours < 24 ? `${hours}h` : `${hours / 24}d`;
}

/** One account's limit; its account shows masked in the title's tooltip until revealed. */
function LimitCard({ limit, name, now, resolution }: {
  limit: Limit; name: LimitAccountName | null; now: number; resolution: StatsLimitBuckets;
}) {
  const { hostname } = useNetworkReach();
  const windows = currentLimitWindows(limit, now);
  const largest = largestLimitWindow(limit);
  const largestLabel = windows.find(({ window }) => window.key === largest?.key)?.window.label;
  const used = largest ? limitUsageByBucket(limit.samples, largest.key, resolution) : [];
  const peak = Math.max(0, ...used.map((value) => value ?? 0));
  return (
    <WorkbenchStatsLimitCard
      harness={limit.harness}
      history={used}
      historyTitle={`${largestLabel} used per ${formatDuration(resolution.bucketMs)}, peak ${formatPercent(peak)}`}
      limitId={limit.limitId}
      limitName={limit.limitName}
      machines={(limit.daemonIds ?? []).flatMap((daemonId) => {
        const parsed = DaemonIdSchema.safeParse(daemonId);
        return parsed.success ? [hostname(parsed.data)] : [];
      })}
      name={name}
      now={now}
      updatedAt={limit.confirmedAt}
      windows={windows}
    />
  );
}

/** Every account gets a masked name for its tooltip; beside the provider's other accounts it masks just enough. */
function accountNames(limits: readonly Limit[]) {
  const distinguishing = limitAccountNames(limits);
  return limits.map((limit, index): LimitAccountName | null => distinguishing[index]
    ?? (limit.account?.label ? AccountName.mask(limit.account.label, []) : null));
}

/** Account-wide plan limits, so they ignore the scope and period every other panel follows. */
export default function WorkbenchStatsLimits() {
  const { range } = useStats();
  const { data, loading, refining } = useStats.limits();
  const clock = useMinuteClock();
  const now = Math.max(data?.generatedAt ?? 0, clock);
  // Accounts no machine reports as signed in now are gone, whatever history they left.
  const limits = (data?.rateLimits ?? []).filter((limit) => limit.current && currentLimitWindows(limit, now).length);
  const names = accountNames(limits);
  const resolution = limitResolution(statsRangeShape(range, now).startedAt, now);
  // Machines answer one by one; until the last does, the cards shown are incomplete.
  const pending = Boolean(data) && (loading || refining);
  return (
    <section aria-busy={!data || pending} aria-labelledby="stats-limits-heading" className="space-y-2">
      <div className="flex items-center gap-2">
        <h2 className="m-0 text-[0.74rem] font-semibold text-fg/muted" id="stats-limits-heading">Plan limits left</h2>
        {pending ? <StatsLoading /> : null}
      </div>
      {!data ? (
        <div className={cardGridClassName}>
          {[0, 1].map((index) => (
            <div className="min-w-0 space-y-2.5" key={index}>
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-1.5 w-full rounded-full" />
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-1.5 w-full rounded-full" />
            </div>
          ))}
        </div>
      ) : !limits.length ? (
        <p className={`m-0 text-[0.8rem] text-fg/muted ${statsRevealClassName}`}>No limit readings yet. They appear after a provider reports its plan usage.</p>
      ) : (
        <div className={`
          ${cardGridClassName}
          ${statsRevealClassName}
          ${statsReloadingClassName(pending)}
        `}>
          {limits.map((limit, index) => (
            <LimitCard
              key={`${limit.harness}:${limit.account?.key ?? `unknown-${index}`}:${limit.limitId}`}
              limit={limit} name={names[index] ?? null} now={now} resolution={resolution}
            />
          ))}
        </div>
      )}
    </section>
  );
}
