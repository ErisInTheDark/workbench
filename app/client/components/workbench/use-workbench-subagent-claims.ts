/*
 * Exports:
 * - WorkbenchSubagentClaims: one direct child's active claim count with its name, colour identity, and title.
 * - useWorkbenchSubagentClaims: subscribe to a parent's direct-child claims from its listing member's row; it re-renders,
 *   and its result changes identity, only when those claims change.
 */
"use client";

import { useCallback, useContext, useRef, useSyncExternalStore } from "react";

import type { WorkbenchThreadListing } from "workbench-shared/types";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { ThreadAgentIdentitySubject } from "../../workbench/thread/thread-subagents";
import { getWorkbenchSubagentClaimCount } from "workbench-shared/workbench/thread/thread-git-arc-counts";
import WorkbenchClientContext from "./workbench-client-context";

export interface WorkbenchSubagentClaims extends ThreadAgentIdentitySubject {
  claimCount: number;
  threadId: string;
  title: string;
}

const NO_CLAIMS: readonly WorkbenchSubagentClaims[] = [];
const EMPTY_SUBSCRIBE = () => () => undefined;
const NO_MEMBERS: WorkbenchThreadListing["members"] = {};

/** Provider-optional: thread rows also render standalone, where there are no listed children to roll up. */
export function useWorkbenchSubagentClaims(parentThreadId: string | null) {
  const store = useContext(WorkbenchClientContext)?.mounted?.threadSidebar ?? null;
  const kept = useRef<readonly WorkbenchSubagentClaims[]>(NO_CLAIMS);
  // Any thread's update changes the listing, and every row reads it: selecting in the snapshot leaves rows whose
  // children's claims stayed the same unrendered.
  const read = useCallback(() => {
    const next = selectClaims(store?.getListing?.().members ?? NO_MEMBERS, parentThreadId);
    if (!areDeeplyEqual(kept.current, next)) kept.current = next;
    return kept.current;
  }, [parentThreadId, store]);
  return useSyncExternalStore(store?.subscribeListing ?? EMPTY_SUBSCRIBE, read, read);
}

/** Subagents are never listed themselves; each parent member's row carries its direct children's claims. */
function selectClaims(members: WorkbenchThreadListing["members"], parentThreadId: string | null): readonly WorkbenchSubagentClaims[] {
  if (!parentThreadId) return NO_CLAIMS;
  const claims = Object.values(members).flatMap(({ ref }) => ref.kind === "thread" && ref.threadId === parentThreadId
    && ref.row.entryKind === "thread" && ref.row.subagentClaims?.length ? [ref.row.subagentClaims] : [])[0];
  return claims ? claims
    .map(({ claimedPaths: _paths, ...claim }) => ({ ...claim, claimCount: getWorkbenchSubagentClaimCount({ ...claim, claimedPaths: _paths }) }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.threadId.localeCompare(right.threadId)) : NO_CLAIMS;
}
