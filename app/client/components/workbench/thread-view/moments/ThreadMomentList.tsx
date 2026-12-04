/*
 * Exports:
 * - default ThreadMomentList: a thread's moments as a searchable, scrollable column of glyph-and-line rows, opened at
 *   the reader's place; pressing a row asks for that moment.
 */
"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";

import IconButton from "../../../ui/IconButton";
import SearchField from "../../../ui/SearchField";
import type { ThreadMoment, ThreadMomentKind } from "workbench-shared/workbench/thread/thread-moments";
import {
  THREAD_MOMENT_FILTER_KINDS, threadMomentFilterKind, threadMomentKinds, threadMomentText, toggleThreadMomentPick,
} from "./thread-moments";

export default function ThreadMomentList({ className = "", moments, nearbyIds, onSelect }: {
  /** Sizes the list. */
  className?: string;
  moments: readonly ThreadMoment[];
  /** The moments at the reader's place in the thread. */
  nearbyIds: ReadonlySet<number>;
  onSelect: (moment: ThreadMoment) => void;
}) {
  const [query, setQuery] = useState("");
  const [pickedKinds, setPickedKinds] = useState<ReadonlySet<ThreadMomentKind>>(new Set());
  const column = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
    return moments.filter(moment => (!pickedKinds.size || pickedKinds.has(threadMomentFilterKind(moment.kind)))
      && words.every(word => threadMomentText(moment).toLowerCase().includes(word)));
  }, [pickedKinds, moments, query]);
  const filtered = shown.length !== moments.length;
  const placed = nearbyIds.size > 0;
  // Opens at the reader's place, once that is known; a narrowed list starts from its top.
  useLayoutEffect(() => {
    const list = column.current;
    const row = filtered ? null : list?.querySelector<HTMLElement>("[data-thread-moment-nearby]");
    if (list) list.scrollTop = row ? row.offsetTop - (list.clientHeight - row.offsetHeight) / 2 : 0;
  }, [filtered, query, pickedKinds, placed]);
  return (
    <div className={`flex min-h-0 flex-col gap-1.5 ${className}`}>
      <div className="flex shrink-0 items-center gap-1">
        <SearchField
          ariaLabel="Search thread moments"
          className="flex-1"
          onChange={setQuery}
          placeholder="Search moments"
          status={`${shown.length}`}
          value={query}
        />
        {THREAD_MOMENT_FILTER_KINDS.map((kind) => {
          const { Icon, label } = threadMomentKinds[kind];
          const action = !pickedKinds.size ? "Show only" : pickedKinds.has(kind) ? "Hide" : "Also show";
          return (
            <IconButton
              key={kind}
              aria-pressed={!pickedKinds.size || pickedKinds.has(kind)}
              className="opacity-45 aria-pressed:opacity-100"
              display="bare"
              label={`${action} ${label.toLowerCase()} moments`}
              size="compact"
              onClick={() => setPickedKinds(current => toggleThreadMomentPick(current, kind))}
            >
              <Icon size={14} />
            </IconButton>
          );
        })}
      </div>
      <div ref={column} className="scrollbar-hover-reveal relative flex min-h-0 flex-1 flex-col gap-px overflow-y-auto">
        {shown.map((moment) => {
          const { Icon, label } = threadMomentKinds[moment.kind];
          const opensTurn = moment.kind === "userMessage";
          return (
            <button
              key={moment.id}
              type="button"
              aria-label={moment.summary ? `${label}: ${moment.summary}` : label}
              data-thread-moment-nearby={nearbyIds.has(moment.id) ? "" : undefined}
              className={`
                flex w-full min-w-0 shrink-0 cursor-pointer items-center gap-2 rounded-lg py-1.5 pr-2 text-left text-[0.82rem] leading-5
                transition-colors hover:bg-[color-mix(in_srgb,var(--text)_8%,transparent)] hover:text-text
                focus-visible:bg-[color-mix(in_srgb,var(--text)_8%,transparent)] focus-visible:outline-none
                data-[thread-moment-nearby]:bg-[color-mix(in_srgb,var(--text)_5%,transparent)]
                ${opensTurn ? "pl-2 text-text" : "pl-7 text-fg/muted"}
              `}
              onClick={() => onSelect(moment)}
            >
              <Icon size={16} className="shrink-0" />
              <span className="min-w-0 truncate">{threadMomentText(moment)}</span>
            </button>
          );
        })}
        {shown.length ? null : <p className="m-0 px-2 py-3 text-[0.82rem] text-fg/muted">No moments match.</p>}
      </div>
    </div>
  );
}
