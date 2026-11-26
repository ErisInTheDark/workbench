"use client";

/*
 * Exports:
 * - default WorkbenchStatsLimitCard: one account's limit. Windows that bind or worry open as segmented gauges and the rest
 *   fold into chips; pressing either swaps it as the card's height glides. A mode row swaps the open gauges for their
 *   burndowns or the longest window's history; the title's tooltip names the account and when it was last read.
 */
import { useId, useRef, useState, type ReactNode } from "react";
import type { WorkbenchHarness } from "workbench-shared/types";
import {
  compareLimitRelevance, formatLimitMoment, formatLimitMomentExact, isLimitConcerning, refillOutlook, windowPace, windowVerdict,
} from "../../../../workbench/rate-limit-pace";
import RadioRow from "../../../ui/RadioRow";
import Sparkline from "../../../ui/Sparkline";
import { tooltip } from "../../../ui/tooltip-attributes";
import { formatRateLimitIdentity } from "../../../../workbench/rate-limit-display";
import RateLimitIdentityLabel from "../../RateLimitIdentityLabel";
import RateLimitPaceTrend from "../../RateLimitPaceTrend";
import useHeightTransition from "../../thread-view/use-height-transition";
import WorkbenchAccountName from "../../WorkbenchAccountName";
import { formatPercent } from "../stats-formatters";
import type { LimitAccountName, LimitWindowState } from "./stats-limit-usage";
import WorkbenchStatsLimitMeter, { type LimitConcern } from "./WorkbenchStatsLimitMeter";

type Mode = "now" | "burndown" | "history";
const MODES = [{ value: "now", label: "Now" }, { value: "burndown", label: "Burndown" }, { value: "history", label: "History" }] as const;
const DAY_MS = 86_400_000;

type LimitCardWindow = LimitWindowState;

function concernOf({ window, spentPerDay }: LimitCardWindow, now: number): LimitConcern {
  const verdict = windowVerdict(window, now, spentPerDay);
  return verdict === "capped" || verdict === "runsOut" ? "bad" : verdict === "over" ? "warn" : "ok";
}

const TEXT_TONES: Record<LimitConcern, string> = { bad: "text-hue-25", warn: "text-hue-75", ok: "text-hue-150" };

function Exact({ at, children }: { at: number | null; children: ReactNode }) {
  if (at === null) return <>{children}</>;
  return <span className="cursor-default" {...tooltip(formatLimitMomentExact(at), { placement: "right" })}>{children}</span>;
}

/** The moment that matters: running out before the reset, the next refill, or the reset once anything is used. */
function Moment({ card, now }: { card: LimitCardWindow; now: number }) {
  const { window, spentPerDay } = card;
  if (window.resetsAt === null) return null;
  if (window.refill) {
    const outlook = refillOutlook(window, now, spentPerDay);
    if (outlook?.verdict === "runsOut" && outlook.runsOutAt !== null) {
      return <Exact at={outlook.runsOutAt}><span className="text-text">empty {formatLimitMoment(outlook.runsOutAt, now)}</span></Exact>;
    }
    return outlook?.nextPercent
      ? <Exact at={outlook.nextAt}>+{Math.round(outlook.nextPercent)}% {formatLimitMoment(outlook.nextAt, now)}</Exact>
      : <>full</>;
  }
  const pace = windowPace(window, now);
  if (pace.verdict === "runsOut" && pace.runsOutAt !== null) {
    return <Exact at={pace.runsOutAt}><span className="text-text">out {formatLimitMoment(pace.runsOutAt, now)}</span></Exact>;
  }
  return window.usedPercent > 0 ? <Exact at={window.resetsAt}>{formatLimitMoment(window.resetsAt, now)}</Exact> : null;
}

function Readout({ card, now }: { card: LimitCardWindow; now: number }) {
  return <>
    <span className={`font-semibold ${TEXT_TONES[concernOf(card, now)]}`}>{formatPercent(100 - card.window.usedPercent)}</span>
    <RateLimitPaceTrend now={now} spentPerDay={card.spentPerDay} window={card.window} />
    <Moment card={card} now={now} />
  </>;
}

/** Left over time: readings, the even pace to the reset, and where the current pace heads. */
function Burndown({ card, fold, now }: { card: LimitCardWindow; fold: () => void; now: number }) {
  const { window, history } = card;
  const refilling = Boolean(window.refill);
  const endsAt = refilling ? now : window.resetsAt ?? now;
  const startsAt = refilling ? now - 7 * DAY_MS : endsAt - (window.durationMins ?? 0) * 60_000;
  const span = Math.max(1, endsAt - startsAt);
  const x = (at: number) => (at - startsAt) / span * 100;
  const y = (left: number) => 100 - left;
  const readings = [...history, { at: now, usedPercent: window.usedPercent }].filter(({ at }) => at >= startsAt);
  const points = readings.map(({ at, usedPercent }) => `${x(at)},${y(100 - usedPercent)}`).join(" ");
  const area = readings.length ? `${x(readings[0]!.at)},100 ${points} ${x(now)},100` : "";
  const pace = refilling ? null : windowPace(window, now);
  // Each gradient resolves currentColor where it is defined, so every chart needs its own.
  const fade = `limit-burndown-${useId().replace(/[^\w-]/gu, "")}`;
  return (
    <div className="space-y-0.5">
      <div className="flex items-baseline justify-between gap-2 text-[0.74rem] tabular-nums">
        <button
          aria-label={`Fold ${window.label}`}
          className="cursor-pointer rounded-sm font-medium text-text outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
          onClick={(event) => {
            event.stopPropagation();
            fold();
          }}
          type="button"
        >{window.label}</button>
        <span className="inline-flex items-center gap-1.5 text-fg/muted"><Readout card={card} now={now} /></span>
      </div>
      <svg aria-hidden="true" className={`block h-10 w-full overflow-visible ${TEXT_TONES[concernOf(card, now)]}`} preserveAspectRatio="none" viewBox="0 0 100 100">
        <defs>
          <linearGradient id={fade} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {!refilling ? <line className="text-fg/30" stroke="currentColor" strokeDasharray="3 3" strokeWidth="1.5" vectorEffect="non-scaling-stroke" x1="0" x2="100" y1="0" y2="100" /> : null}
        <line className="text-fg/20" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" x1={x(now)} x2={x(now)} y1="0" y2="100" />
        <polygon fill={`url(#${fade})`} points={area} />
        <polyline fill="none" points={points} stroke="currentColor" strokeLinejoin="round" strokeOpacity="0.7" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        {pace?.runsOutAt ? (
          <line
            stroke="currentColor" strokeDasharray="2 3" strokeWidth="1.5" vectorEffect="non-scaling-stroke"
            x1={x(now)} x2={x(pace.runsOutAt)} y1={y(100 - window.usedPercent)} y2="100"
          />
        ) : null}
      </svg>
    </div>
  );
}

/** A folded window; pressing it opens the full gauge again. It eases in where it lands. */
function Chip({ card, now, open }: { card: LimitCardWindow; now: number; open: () => void }) {
  return (
    <button
      aria-label={`Open ${card.window.label}`}
      className={`
        inline-flex cursor-pointer items-center gap-1 rounded-md bg-fg/5 px-1.5 text-[0.7rem] tabular-nums text-fg/muted
        transition-[opacity,scale,background-color] duration-surface ease-surface hover:bg-fg/10
        starting:(scale-90 opacity-0) motion-reduce:transition-none
      `}
      onClick={open}
      type="button"
    >
      {card.window.label} <span className={TEXT_TONES[concernOf(card, now)]}>{formatPercent(100 - card.window.usedPercent)}</span>
      <RateLimitPaceTrend now={now} spentPerDay={card.spentPerDay} window={card.window} />
    </button>
  );
}

/**
 * The window that stops use first and any other worrying window open by default; pressing one swaps it. Like the
 * composer's surfaces, the list's height glides to what it now holds while opened windows and chips ease in.
 */
function Windows({ history, mode, now, windows }: {
  history: ReactNode; mode: Mode; now: number; windows: readonly LimitCardWindow[];
}) {
  const list = useRef<HTMLUListElement>(null);
  const [shown, setShown] = useState<Readonly<Record<string, boolean>>>({});
  const ranked = [...windows].sort((left, right) => compareLimitRelevance(left, right, now));
  const opensByDefault = (card: LimitCardWindow) => card === ranked[0] || isLimitConcerning(card.window, now, card.spentPerDay);
  const isOpen = (card: LimitCardWindow) => shown[card.window.key] ?? opensByDefault(card);
  const show = (card: LimitCardWindow, open: boolean) => setShown((current) => ({ ...current, [card.window.key]: open }));
  const opened = ranked.filter(isOpen);
  const chips = ranked.filter((card) => !isOpen(card));
  useHeightTransition(list, `${mode}:${opened.map(({ window }) => window.key).join(",")}`);
  return (
    <ul className="m-0 space-y-2 p-0 transition-[height] duration-surface ease-surface [--hue-chroma:60%] motion-reduce:transition-none" ref={list}>
      {mode === "history" ? <li className="list-none">{history}</li> : opened.map((card) => (
        // The whole open window folds back into its chip; its label is the same control for keyboards.
        <li
          className={`
            -mx-1.5 cursor-pointer list-none rounded-md px-1.5 py-0.5 hover:bg-fg/5
            transition-[opacity,translate,background-color] duration-surface ease-surface
            starting:(-translate-y-1 opacity-0) motion-reduce:transition-none
          `}
          key={card.window.key}
          onClick={() => show(card, false)}
        >
          {mode === "burndown" ? <Burndown card={card} fold={() => show(card, false)} now={now} /> : (
            <WorkbenchStatsLimitMeter
              concern={concernOf(card, now)} label={card.window.label} now={now}
              onLabelPress={{ action: "Fold", press: () => show(card, false) }}
              readout={<Readout card={card} now={now} />} window={card.window}
            />
          )}
        </li>
      ))}
      {chips.length ? (
        <li className="flex list-none flex-wrap gap-1.5">
          {chips.map((card) => <Chip card={card} key={card.window.key} now={now} open={() => show(card, true)} />)}
        </li>
      ) : null}
    </ul>
  );
}

function observedAgo(observedAt: number, now: number) {
  const minutes = Math.round((now - observedAt) / 60_000);
  if (minutes < 2) return "just now";
  if (minutes < 120) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** Who the limit belongs to, which machines report it and how fresh it is; the account reveal stays pressable inside. */
function AccountDetails({ machines, name, now, updatedAt }: {
  machines: readonly string[]; name: LimitAccountName | null; now: number; updatedAt: number;
}) {
  return (
    <span className="flex flex-col gap-0.5 text-[0.76rem]">
      {name ? <WorkbenchAccountName name={name} /> : null}
      {machines.length ? <span className="text-fg/muted">On {machines.join(", ")}</span> : null}
      <span className="text-fg/muted">Updated {observedAgo(updatedAt, now)} · {formatLimitMomentExact(updatedAt)}</span>
    </span>
  );
}

export default function WorkbenchStatsLimitCard({
  harness, history, historyTitle, limitId, limitName, machines, name, now, updatedAt, windows,
}: {
  harness: WorkbenchHarness;
  /** The longest window's use per bucket, oldest first. */
  history: readonly (number | null)[];
  historyTitle: string;
  limitId: string;
  limitName: string | null;
  /** Machines that report this account's limits. */
  machines: readonly string[];
  name: LimitAccountName | null;
  now: number;
  updatedAt: number;
  windows: readonly LimitCardWindow[];
}) {
  const [mode, setMode] = useState<Mode>("now");
  const hasHistory = history.filter((value) => value !== null).length > 1;
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <h3 className="m-0 flex min-w-0 cursor-default text-[0.84rem] font-semibold text-text"
          {...tooltip(<AccountDetails machines={machines} name={name} now={now} updatedAt={updatedAt} />, { placement: "right" })}>
          <RateLimitIdentityLabel
            detail={machines.length ? <span className="truncate text-[0.68rem] font-normal text-fg/muted">{machines.join(", ")}</span> : null}
            harness={harness} limitId={limitId} limitName={limitName}
          />
        </h3>
        <RadioRow<Mode>
          ariaLabel={`${formatRateLimitIdentity(harness, limitId, limitName).name} limit view`} onChange={setMode} value={mode}
          options={MODES.filter((option) => option.value !== "history" || hasHistory)}
        />
      </div>
      <Windows
        history={<>
          <div className="relative h-12 [--hue-chroma:50%]"><Sparkline className="text-hue-210" values={history} /></div>
          <p className="m-0 text-[0.66rem] text-fg/muted">{historyTitle}</p>
        </>}
        mode={mode} now={now} windows={windows}
      />
    </div>
  );
}
