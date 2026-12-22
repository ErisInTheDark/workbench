"use client";

/*
 * Exports:
 * - default WorkbenchStatsLimitCard: one account's limit. Windows that bind or worry open as segmented gauges and the rest
 *   fold into chips; pressing either swaps it as the card's height glides. An allowance inside a wider window takes its
 *   own colours, and that window's gauge marks the share it may still take. A mode row swaps the open gauges for their
 *   burndowns or the longest window's history; the title's tooltip names the account and when it was last read.
 *   Middle-clicking a model allowance hides it: it stays a chip by default, marks an eye and takes no share of the wider
 *   window's gauge.
 */
import { useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { WorkbenchHarness } from "workbench-shared/types";
import { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import { LIMIT_BAR_SURFACES, LimitConcern, LimitTone } from "../../../../workbench/limit-tones";
import {
  compareLimitRelevance, formatLimitMomentExact, isLimitConcerning, limitMoment, windowPace, windowVerdict,
} from "workbench-shared/workbench/provider/rate-limit-pace";
import RateLimitMoment, { RateLimitMomentDetails } from "../../RateLimitMoment";
import RadioRow from "../../../ui/RadioRow";
import Sparkline from "../../../ui/Sparkline";
import { tooltip } from "../../../ui/tooltip-attributes";
import { formatRateLimitIdentity } from "../../../../workbench/rate-limit-display";
import RateLimitIdentityLabel from "../../RateLimitIdentityLabel";
import RateLimitPaceTrend from "../../RateLimitPaceTrend";
import useHeightTransition from "../../thread-view/use-height-transition";
import useHiddenLimitAllowances from "../../../../workbench/use-hidden-limit-allowances";
import { EyeOffIcon } from "../../workbench-icons";
import WorkbenchAccountName from "../../WorkbenchAccountName";
import { formatPercent } from "../stats-formatters";
import { limitBurndownPoints, type LimitAccountName, type LimitWindowState } from "./stats-limit-usage";
import WorkbenchStatsLimitMeter, { type LimitMark } from "./WorkbenchStatsLimitMeter";

type Mode = "now" | "burndown" | "history";
const MODES = [{ value: "now", label: "Now" }, { value: "burndown", label: "Burndown" }, { value: "history", label: "History" }] as const;
const DAY_MS = 86_400_000;

type LimitCardWindow = LimitWindowState;

/** An allowance inside a wider window that has less left than it does is as worrying as that window. */
function concernOf({ window, spentPerDay }: LimitCardWindow, now: number, parent: LimitCardWindow | null = null): LimitConcern {
  const own = LimitConcern.of(windowVerdict(window, now, spentPerDay));
  if (!parent || WorkbenchRateLimitWindow.openShare(window, parent.window) < 100 - parent.window.usedPercent) return own;
  return LimitConcern.worse(own, concernOf(parent, now));
}

/** A window's bar colours: its own family when it is an allowance inside a wider window. */
function toneOf(card: LimitCardWindow, now: number, parent: LimitCardWindow | null) {
  return LimitTone.of(concernOf(card, now, parent), Boolean(parent));
}

/** A model allowance's hide toggle; null for windows every model spends, which never hide. */
interface AllowanceControl { hidden: boolean; toggle(): void }

function AllowanceIcon({ control }: { control: AllowanceControl | null }) {
  return control?.hidden ? <EyeOffIcon className="shrink-0" size={12} /> : null;
}

function allowanceHint(control: AllowanceControl) {
  return control.hidden ? "Middle-click to show again" : "Middle-click to hide";
}

/** Middle-click toggles the hide; its press would otherwise start the browser's autoscroll. */
function allowanceGesture(control: AllowanceControl | null) {
  if (!control) return {};
  return {
    onMouseDown: (event: MouseEvent) => {
      if (event.button === 1) event.preventDefault();
    },
    onAuxClick: (event: MouseEvent) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      control.toggle();
    },
  };
}

/** The moment that matters, the runout and dates on hover; a draining refill reads brighter. */
function Moment({ card, now }: { card: LimitCardWindow; now: number }) {
  const moment = limitMoment(card.window, now, card.spentPerDay);
  if (!moment) return null;
  return (
    <span
      className={`cursor-default ${moment.kind === "empty" ? "text-text" : ""}`}
      {...(moment.kind === "full" ? {} : tooltip(<RateLimitMomentDetails moment={moment} now={now} />, { placement: "right" }))}
    >
      <RateLimitMoment moment={moment} now={now} />
    </span>
  );
}

/**
 * What is left; `parent` is the wider window this one sits within, when the card has it. Figures keep the green, amber
 * and red every window shares, so a number's worry never depends on whose bar it sits by.
 */
function Left({ card, now, parent }: { card: LimitCardWindow; now: number; parent: LimitCardWindow | null }) {
  return <span className={LimitTone.of(concernOf(card, now, parent)).text}>{formatPercent(100 - card.window.usedPercent)}</span>;
}

function Readout({ card, now, parent }: { card: LimitCardWindow; now: number; parent: LimitCardWindow | null }) {
  return <>
    <span className="font-semibold"><Left card={card} now={now} parent={parent} /></span>
    <RateLimitPaceTrend now={now} spentPerDay={card.spentPerDay} window={card.window} />
    <Moment card={card} now={now} />
  </>;
}

/** Left over time: readings, the even pace to the reset, and where the current pace heads. */
function Burndown({ card, control, fold, now, parent }: {
  card: LimitCardWindow; control: AllowanceControl | null; fold: () => void; now: number; parent: LimitCardWindow | null;
}) {
  const { window, history } = card;
  const refilling = Boolean(window.refill);
  const endsAt = refilling ? now : window.resetsAt ?? now;
  const startsAt = refilling ? now - 7 * DAY_MS : endsAt - (window.durationMins ?? 0) * 60_000;
  const span = Math.max(1, endsAt - startsAt);
  const x = (at: number) => (at - startsAt) / span * 100;
  const y = (left: number) => 100 - left;
  const readings = limitBurndownPoints([...history, { at: now, usedPercent: window.usedPercent }].filter(({ at }) => at >= startsAt));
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
          className={`
            inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium text-text outline-none
            focus-visible:ring-2 focus-visible:ring-accent-soft
          `}
          onClick={(event) => {
            event.stopPropagation();
            fold();
          }}
          type="button"
          {...(control ? tooltip(allowanceHint(control)) : {})}
        ><AllowanceIcon control={control} />{window.label}</button>
        <span className="inline-flex items-center gap-1.5 text-fg/muted"><Readout card={card} now={now} parent={parent} /></span>
      </div>
      <svg aria-hidden="true" className={`block h-10 w-full overflow-visible ${toneOf(card, now, parent).text}`} preserveAspectRatio="none" viewBox="0 0 100 100">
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
function Chip({ card, control, now, open, parent }: {
  card: LimitCardWindow; control: AllowanceControl | null; now: number; open: () => void; parent: LimitCardWindow | null;
}) {
  return (
    <button
      aria-label={`Open ${card.window.label}${control?.hidden ? ", hidden" : ""}`}
      className={`
        inline-flex cursor-pointer items-center gap-1 rounded-md bg-fg/5 px-1.5 text-[0.7rem] tabular-nums text-fg/muted
        transition-[opacity,scale,background-color] duration-surface ease-surface hover:bg-fg/10
        starting:(scale-90 opacity-0) motion-reduce:transition-none
      `}
      onClick={open}
      type="button"
      {...allowanceGesture(control)}
      {...(control ? tooltip(allowanceHint(control)) : {})}
    >
      <AllowanceIcon control={control} />{card.window.label} <Left card={card} now={now} parent={parent} />
      <RateLimitPaceTrend now={now} spentPerDay={card.spentPerDay} window={card.window} />
    </button>
  );
}

/**
 * The share of what `card` has left that each allowance inside it may still take, as marks on its gauge and words for
 * them. The next spend comes off the fill's end, so the share sits there.
 */
function innerMarks(card: LimitCardWindow, inner: readonly LimitCardWindow[], now: number) {
  const left = Math.max(0, 100 - card.window.usedPercent);
  const marks: LimitMark[] = inner.map((child) => {
    const take = WorkbenchRateLimitWindow.openShare(child.window, card.window);
    return { key: child.window.key, from: left - take, width: take, className: `rounded-r-full ${toneOf(child, now, card).bar}` };
  });
  const note = inner.map((child, index) => `${child.window.label} may take ${formatPercent(marks[index]!.width)}`).join(", ");
  return { marks, note: note || undefined };
}

/**
 * The window that stops use first and any other worrying window open by default; pressing one swaps it. Like the
 * composer's surfaces, the list's height glides to what it now holds while opened windows and chips ease in.
 */
function Windows({ harness, history, mode, now, windows }: {
  harness: WorkbenchHarness; history: ReactNode; mode: Mode; now: number; windows: readonly LimitCardWindow[];
}) {
  const list = useRef<HTMLUListElement>(null);
  const [shown, setShown] = useState<Readonly<Record<string, boolean>>>({});
  const allowances = useHiddenLimitAllowances();
  const hidden = (card: LimitCardWindow) => allowances.hides(harness, card.window);
  // Toggling drops any open or fold choice, so the window lands where its new default puts it.
  const controlOf = (card: LimitCardWindow): AllowanceControl | null => card.window.models && (allowances.canToggle || hidden(card))
    ? {
      hidden: hidden(card),
      toggle: () => {
        allowances.toggle(harness, card.window);
        setShown(({ [card.window.key]: _choice, ...rest }) => rest);
      },
    }
    : null;
  // A hidden allowance takes no share of the wider window's gauge, so that window reads as if it stood alone.
  const marksOf = (card: LimitCardWindow) => innerMarks(card, windows.filter((other) => other.window.within?.key === card.window.key && !hidden(other)), now);
  const parentOf = (card: LimitCardWindow) => windows.find(({ window }) => window.key === card.window.within?.key) ?? null;
  const ranked = [...windows].sort((left, right) => compareLimitRelevance(left, right, now));
  const leading = ranked.find((card) => !hidden(card));
  const opensByDefault = (card: LimitCardWindow) => !hidden(card) && (card === leading || isLimitConcerning(card.window, now, card.spentPerDay));
  const isOpen = (card: LimitCardWindow) => shown[card.window.key] ?? opensByDefault(card);
  const show = (card: LimitCardWindow, open: boolean) => setShown((current) => ({ ...current, [card.window.key]: open }));
  const opened = ranked.filter(isOpen);
  const chips = ranked.filter((card) => !isOpen(card));
  useHeightTransition(list, `${mode}:${opened.map(({ window }) => window.key).join(",")}`);
  return (
    <ul
      className={`m-0 space-y-2 p-0 transition-[height] duration-surface ease-surface motion-reduce:transition-none ${LIMIT_BAR_SURFACES.gauge}`}
      ref={list}
    >
      {mode === "history" ? <li className="list-none">{history}</li> : opened.map((card) => {
        const control = controlOf(card);
        // The whole open window folds back into its chip; its label is the same control for keyboards.
        return (
          <li
            className={`
              -mx-1.5 cursor-pointer list-none rounded-md px-1.5 py-0.5 hover:bg-fg/5
              transition-[opacity,translate,background-color] duration-surface ease-surface
              starting:(-translate-y-1 opacity-0) motion-reduce:transition-none
            `}
            key={card.window.key}
            onClick={() => show(card, false)}
            {...allowanceGesture(control)}
          >
            {mode === "burndown" ? (
              <Burndown card={card} control={control} fold={() => show(card, false)} now={now} parent={parentOf(card)} />
            ) : (
              <WorkbenchStatsLimitMeter
                label={card.window.label} marks={marksOf(card).marks} marksNote={marksOf(card).note} now={now}
                labelHint={control ? allowanceHint(control) : undefined}
                labelIcon={<AllowanceIcon control={control} />}
                onLabelPress={{ action: "Fold", press: () => show(card, false) }}
                readout={<Readout card={card} now={now} parent={parentOf(card)} />}
                tone={toneOf(card, now, parentOf(card))} window={card.window}
              />
            )}
          </li>
        );
      })}
      {chips.length ? (
        <li className="flex list-none flex-wrap gap-1.5">
          {chips.map((card) => (
            <Chip card={card} control={controlOf(card)} key={card.window.key} now={now} open={() => show(card, true)} parent={parentOf(card)} />
          ))}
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
        harness={harness} mode={mode} now={now} windows={windows}
      />
    </div>
  );
}
