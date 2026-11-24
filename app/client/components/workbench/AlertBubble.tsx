/*
 * Exports:
 * - AlertLevel: how serious an alert is; each level takes its colour from the thread notice palette.
 * - AlertBubbleCard: a transcript card whose collapsible, tinted header is the alert and whose plain body holds the rest.
 * - default AlertBubble: a tinted alert; errors announce as alerts.
 * Both draw the same rows: a title in the level's colour with an optional badge, a plain detail line under it, and trailing actions.
 */
"use client";

import type { CSSProperties, ReactNode } from "react";

import Disclosure from "../ui/Disclosure";
import { getThreadMarkdownEmphasisColors } from "./thread-view/thread-markdown-emphasis-colors";
import { CircleAlertIcon, CircleQuestionMarkIcon, TriangleAlertIcon } from "./workbench-icons";

export type AlertLevel = "info" | "warning" | "error" | "indeterminate";

/** `hue` tints surfaces that cannot take the level's text colour, such as a disclosure summary, which recolours on hover. */
const LEVELS = {
  info: { color: "blue", hue: "var(--color-sky-500)", icon: <CircleAlertIcon size={16} /> },
  warning: { color: "yellow", hue: "var(--color-amber-500)", icon: <TriangleAlertIcon size={16} /> },
  error: { color: "red", hue: "var(--color-red-500)", icon: <CircleAlertIcon size={16} /> },
  indeterminate: { color: "purple", hue: "var(--color-violet-500)", icon: <CircleQuestionMarkIcon size={16} /> },
} as const satisfies Record<AlertLevel, { color: string; hue: string; icon: ReactNode }>;

type AlertRows = {
  actions?: ReactNode;
  /** A short label beside the title, such as a category or an assessment. */
  badge?: ReactNode;
  detail?: ReactNode;
  /** Replaces the level's icon with one naming the subject, such as a shield or a git arc. */
  icon?: ReactNode;
  level: AlertLevel;
  title: ReactNode;
};

function levelTone(level: AlertLevel) {
  return getThreadMarkdownEmphasisColors(LEVELS[level].color)!.text;
}

function Rows({ actions, badge, detail, title }: Omit<AlertRows, "icon" | "level">) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="font-semibold">{title}</span>
          {badge ? <span className="rounded-full bg-current/15 px-2 py-px text-[0.92em]">{badge}</span> : null}
        </div>
        {detail ? <div className="text-text">{detail}</div> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1.5 text-text">{actions}</div> : null}
    </div>
  );
}

export function AlertBubbleCard({ actions, badge, children, defaultOpen, detail, icon, level, stateId, title, ...data }: AlertRows & {
  children: ReactNode;
  defaultOpen?: boolean;
  stateId: string;
} & { [attribute: `data-${string}`]: string }) {
  return (
    <article
      {...data}
      className={`my-1.5 w-full overflow-hidden rounded-[1.15rem] border border-current/25 bg-fg/2 ${levelTone(level)}`}
      style={{ "--alert-hue": LEVELS[level].hue } as CSSProperties}
    >
      <Disclosure
        chevronSide="end"
        contentClassName="text-text"
        defaultOpen={defaultOpen}
        leading={icon ?? LEVELS[level].icon}
        leadingClassName={`self-start mt-[0.2rem] ${levelTone(level)}`}
        stateId={stateId}
        summary={<Rows actions={actions} badge={badge} detail={detail} title={title} />}
        summaryClassName={`
          bg-[color-mix(in_srgb,var(--alert-hue)_10%,transparent)] px-4 py-2.5
          [details[open]>&]:border-b [details[open]>&]:border-[color-mix(in_srgb,var(--alert-hue)_20%,transparent)]
        `}
        summaryContentClassName={`text-[0.86em] leading-[1.6] ${levelTone(level)}`}
      >
        {children}
      </Disclosure>
    </article>
  );
}

export default function AlertBubble({ actions, badge, children, className = "", detail, icon, level, title }: AlertRows & {
  /** Richer content under the detail line, such as lists of files or threads. */
  children?: ReactNode;
  /** Layout only: margins and width. */
  className?: string;
}) {
  return (
    <div
      className={`
        flex min-w-0 items-start gap-2 rounded-[0.9rem] bg-current/10 px-3 py-2.5 text-[0.88em] leading-[1.55]
        ${levelTone(level)} ${className}
      `}
      data-alert-level={level}
      role={level === "error" ? "alert" : "status"}
    >
      <span aria-hidden="true" className="mt-[0.15rem] flex shrink-0">{icon ?? LEVELS[level].icon}</span>
      <div className="min-w-0 flex-1">
        <Rows actions={actions} badge={badge} detail={detail} title={title} />
        {children ? <div className="mt-1 text-text">{children}</div> : null}
      </div>
    </div>
  );
}
