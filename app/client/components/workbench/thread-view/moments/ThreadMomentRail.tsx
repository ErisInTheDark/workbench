/*
 * Exports:
 * - default ThreadMomentRail: the stationary column of lines at a thread viewport's right edge, one per moment, lit at
 *   the reader's place; hovering it (or Enter on it) opens the moment list.
 */
"use client";

import { useCallback, useState, type CSSProperties } from "react";

import type { ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";
import { tooltip } from "../../../ui/tooltip-attributes";
import WorkbenchPopover from "../../WorkbenchPopover";
import useThreadJump from "../jump/use-thread-jump";
import { useThreadScrollViewportContext } from "../thread-scroll-viewport-context";
import ThreadMomentList from "./ThreadMomentList";
import { useThreadMoments } from "./ThreadMomentsContext";
import { threadMomentToward } from "./thread-moments";
import useNearbyThreadMoments from "./use-nearby-thread-moments";

/** Lines kept on each side of the reader's place; the rail shows this window of the thread's moments. */
const WINDOW_REACH = 16;
const LINE_GAP_PX = 5;

export default function ThreadMomentRail({ className = "" }: {
  /** Shows or hides the rail by viewport size. */
  className?: string;
}) {
  const moments = useThreadMoments();
  const viewport = useThreadScrollViewportContext();
  const jump = useThreadJump();
  const target = useThreadJump.target();
  const targetItemId = target && "itemId" in target ? target.itemId : null;
  const nearbyIds = useNearbyThreadMoments(moments, viewport.getViewport, viewport.onReaderMoved);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const closePopover = useCallback(() => setPopoverOpen(false), []);
  if (!moments.length) return null;
  const select = (moment: ThreadMoment) => {
    setPopoverOpen(false);
    jump({ itemId: moment.itemId, toward: threadMomentToward(moments, nearbyIds, moment) });
  };

  const lit = (moment: ThreadMoment) => targetItemId ? moment.itemId === targetItemId : nearbyIds.has(moment.id);
  const litIndexes = moments.flatMap((moment, index) => lit(moment) ? [index] : []);
  const centre = litIndexes.length ? litIndexes[Math.floor(litIndexes.length / 2)]! : moments.length - 1;
  const start = Math.max(0, Math.min(centre - WINDOW_REACH, moments.length - WINDOW_REACH * 2 - 1));
  const shown = moments.slice(start, start + WINDOW_REACH * 2 + 1);
  const fadesTop = start > 0;
  const fadesBottom = start + shown.length < moments.length;
  const fade = `linear-gradient(to bottom, ${fadesTop ? "transparent, black 22%" : "black"}, ${fadesBottom ? "black 78%, transparent" : "black"})`;
  const columnStyle: CSSProperties = { gap: LINE_GAP_PX, ...(fadesTop || fadesBottom ? { maskImage: fade } : {}) };

  const list = (listClassName: string) => (
    <ThreadMomentList className={listClassName} moments={moments} nearbyIds={nearbyIds} onSelect={select} />
  );
  return <>
    <div
      role="button"
      tabIndex={0}
      aria-label="Thread moments"
      aria-expanded={popoverOpen}
      className={`
        pointer-events-auto absolute right-1 top-1/2 -translate-y-1/2 cursor-pointer rounded-lg py-3 pl-5 pr-1.5
        opacity-75 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none
        focus-visible:ring-2 focus-visible:ring-accent-soft
        ${className}
      `}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        setPopoverOpen(true);
      }}
      {...tooltip<HTMLDivElement>(popoverOpen ? null : list("max-h-[24rem] w-[19rem] max-w-full"), {
        delayMs: 80, interactive: true, placement: "over", ref: setAnchor, surfaceClassName: "p-1.5!",
      })}
    >
      <div className="flex w-5 flex-col items-end" style={columnStyle}>
        {shown.map((moment) => {
          const isLit = lit(moment);
          return (
            <span
              key={moment.id}
              className={`
                block h-0.5 shrink-0 rounded-full transition-[width,background-color] duration-200
                ${isLit ? "w-5" : "w-[0.7rem]"}
                ${isLit && targetItemId ? "bg-accent" : isLit ? "bg-text" : "bg-[color-mix(in_srgb,var(--text)_28%,transparent)]"}
              `}
            />
          );
        })}
      </div>
    </div>
    {popoverOpen && anchor ? (
      <WorkbenchPopover anchor={anchor} label="Thread moments" onClose={closePopover} width={320} height={420}>
        <div className="row-span-2 flex min-h-0 min-w-0 flex-col p-1.5">{list("flex-1")}</div>
      </WorkbenchPopover>
    ) : null}
  </>;
}
