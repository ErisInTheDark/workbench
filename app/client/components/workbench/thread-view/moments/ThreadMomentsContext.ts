/*
 * Exports:
 * - default ThreadMomentsContext: every moment of the thread one view shows, oldest first, loaded or not.
 * - useThreadMoments: that list; empty outside a thread view.
 */
import { createContext, useContext } from "react";

import type { ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";

const NONE: readonly ThreadMoment[] = [];

const ThreadMomentsContext = createContext<readonly ThreadMoment[]>(NONE);
export default ThreadMomentsContext;

export function useThreadMoments() {
  return useContext(ThreadMomentsContext);
}
