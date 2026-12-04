/*
 * Exports:
 * - ThreadHistoryGaps: the unloaded stretches inside a transcript, by the item each ends at, and how one loads.
 * - default ThreadHistoryGapsContext: the gaps the nearest transcript keeps room for; null where history only loads
 *   from the top.
 */
"use client";

import { createContext } from "react";

import type { TranscriptHistoryGap } from "workbench-shared/workbench/transcript/workbench-transcript-projection";

export interface ThreadHistoryGaps {
  /** Without the stretch before the transcript's first item, which the transcript draws above everything itself. */
  readonly before: ReadonlyMap<string, readonly TranscriptHistoryGap[]>;
  /** `place` runs from 0 at the gap's top to 1 at its bottom. */
  readonly load: (gapId: string, place: number) => Promise<void> | void;
}

export default createContext<ThreadHistoryGaps | null>(null);
