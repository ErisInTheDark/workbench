/*
 * Exports:
 * - default useNearbyThreadMoments: the ids of the moments at the reader's place in a scroll viewport, kept current as
 *   the reader moves.
 */
"use client";

import { useEffect, useMemo, useState } from "react";

import type { ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";
import { readNearbyThreadJumpItems } from "../jump/thread-jump-anchors";

const NONE: ReadonlySet<number> = new Set();

export default function useNearbyThreadMoments(
  moments: readonly ThreadMoment[],
  getViewport: () => HTMLElement | null,
  /** Hears every reader movement and transcript layout change. */
  onReaderMoved: (listener: () => void) => () => void,
) {
  const [itemKey, setItemKey] = useState("");
  const wanted = useMemo(() => new Set(moments.map(moment => moment.itemId)), [moments]);
  useEffect(() => {
    const update = () => {
      const viewport = getViewport();
      setItemKey(viewport ? readNearbyThreadJumpItems(viewport, wanted).join("\0") : "");
    };
    update();
    return onReaderMoved(update);
  }, [getViewport, onReaderMoved, wanted]);
  return useMemo(() => {
    if (!itemKey) return NONE;
    const itemIds = new Set(itemKey.split("\0"));
    return new Set(moments.flatMap(moment => itemIds.has(moment.itemId) ? [moment.id] : []));
  }, [moments, itemKey]);
}
