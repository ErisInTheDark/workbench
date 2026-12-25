/*
 * Exports:
 * - ThreadGitArcReadSource: the row a read printed into and how to read its output.
 * - GitArcToolReadAction/isGitArcToolReadAction: the tool-facing arc reads (`held`, `check`, `tree`).
 * - GitArcToolRead: what such a call printed, validated by its shared schema.
 * - GitArcToolReadPresentation: that read as a card's path groups, line facts and notice.
 * - parseGitArcToolRead: read a tool-facing arc call's JSON output; null when it is not that action's whole JSON.
 * - presentGitArcToolRead: lay a read out by owning thread or claim state, naming threads the caller knows.
 */
import {
  GitArcClaimCheckResultSchema,
  GitArcClaimViewResultSchema,
  GitArcHeldPathsResultSchema,
  type GitArcClaimCheckPath,
  type GitArcClaimCheckResult,
  type GitArcClaimViewResult,
  type GitArcHeldPathsResult,
} from "workbench-shared/workbench/git/checkpoint-contracts";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { GitArcCommandAction } from "../../../workbench/thread/thread-command-matchers";
import type { GitArcPathGroup } from "./thread-git-arc-card";
import type { ThreadClaimMarker } from "./ThreadClaimedFileList";

/** The row a read printed into, and how to read its output once its body is whole. */
export interface ThreadGitArcReadSource {
  item: ThreadItem;
  output: (item: ThreadItem) => string;
}

export type GitArcToolReadAction = "held" | "check" | "tree";

export const isGitArcToolReadAction = (action: GitArcCommandAction): action is GitArcToolReadAction =>
  action === "held" || action === "check" || action === "tree";

export type GitArcToolRead =
  | { action: "held"; result: GitArcHeldPathsResult }
  | { action: "check"; result: GitArcClaimCheckResult }
  | { action: "tree"; result: GitArcClaimViewResult };

export interface GitArcToolReadPresentation {
  pathGroups: GitArcPathGroup[];
  meta: string[];
  notice: string | null;
}

export function parseGitArcToolRead(action: GitArcCommandAction, text: string | null | undefined): GitArcToolRead | null {
  if (!isGitArcToolReadAction(action)) return null;
  let json: unknown;
  try {
    json = JSON.parse(text ?? "");
  } catch {
    return null;
  }
  switch (action) {
    case "held": {
      const parsed = GitArcHeldPathsResultSchema.safeParse(json);
      return parsed.success ? { action, result: parsed.data } : null;
    }
    case "check": {
      const parsed = GitArcClaimCheckResultSchema.safeParse(json);
      return parsed.success ? { action, result: parsed.data } : null;
    }
    case "tree": {
      const parsed = GitArcClaimViewResultSchema.safeParse(json);
      return parsed.success ? { action, result: parsed.data } : null;
    }
  }
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const folderName = (repoRoot: string) => repoRoot.split(/[\\/]/u).filter(Boolean).at(-1) ?? repoRoot;

const group = (key: string, label: string, marker: ThreadClaimMarker, paths: string[]): GitArcPathGroup =>
  ({ danger: false, key, label, marker, paths });

/**
 * One list per owning thread, per repository; the repository leads the label only when there are several. A ref view's
 * paths have no owning thread.
 */
function heldGroups(
  repositories: ReadonlyArray<{ repoRoot: string; held: ReadonlyArray<{ threadId: string | null; paths: readonly string[] }> }>,
  threadName: (threadId: string) => string,
) {
  const several = repositories.length > 1;
  return repositories.flatMap(({ repoRoot, held }) => held.filter(({ paths }) => paths.length).map(({ threadId, paths }) => group(
    `held:${repoRoot}:${threadId ?? ""}`,
    `${several ? `${folderName(repoRoot)}: ` : ""}${threadId === null ? "Differs from the ref" : `Held by ${threadName(threadId)}`}`,
    "claimed",
    [...paths],
  )));
}

const CHECK_STATES: ReadonlyArray<{ state: GitArcClaimCheckPath["state"]; label: string; marker: ThreadClaimMarker }> = [
  { state: "claimed", label: "Claimed", marker: "claimed" },
  { state: "unclaimed", label: "Unclaimed", marker: "unclaimed" },
  { state: "ignored", label: "Ignored", marker: "clean" },
  { state: "dirty", label: "Changed, unowned", marker: "dirty" },
  { state: "held", label: "Held", marker: "claimed" },
  { state: "planned", label: "Planned", marker: "planned" },
  { state: "frozen", label: "In pending proposal", marker: "claimed" },
  { state: "sliced", label: "In task slice", marker: "claimed" },
];

/** Paths grouped by state, in a fixed order; held and planned paths also by the thread that owns them. */
function checkGroups(paths: readonly GitArcClaimCheckPath[]) {
  return CHECK_STATES.flatMap(({ state, label, marker }) => {
    const matching = paths.filter(entry => entry.state === state);
    if (!matching.length) return [];
    if (state !== "held" && state !== "planned") return [group(`check:${state}`, label, marker, matching.map(({ path }) => path))];
    const byOwner = new Map<string, string[]>();
    for (const entry of matching) {
      if (entry.state !== "held" && entry.state !== "planned") continue;
      byOwner.set(entry.owner, [...byOwner.get(entry.owner) ?? [], entry.path]);
    }
    return [...byOwner].map(([owner, ownerPaths]) => group(`check:${state}:${owner}`, `${label} by ${owner}`, marker, ownerPaths));
  });
}

const heldCount = (repositories: ReadonlyArray<{ held: ReadonlyArray<{ paths: readonly string[] }> }>) =>
  repositories.reduce((total, { held }) => total + held.reduce((sum, { paths }) => sum + paths.length, 0), 0);

export function presentGitArcToolRead(read: GitArcToolRead, threadName: (threadId: string) => string): GitArcToolReadPresentation {
  switch (read.action) {
    case "held":
      return {
        meta: [plural(heldCount(read.result.repositories), "held file")],
        notice: null,
        pathGroups: heldGroups(read.result.repositories, threadName),
      };
    case "check":
      return {
        meta: [plural(read.result.paths.length, "path")],
        notice: read.result.denial,
        pathGroups: checkGroups(read.result.paths),
      };
    case "tree": {
      const { repositories } = read.result;
      const written = repositories.reduce((total, { written: count = 0 }) => total + count, 0);
      const deleted = repositories.reduce((total, { deleted: count = 0 }) => total + count, 0);
      const mirrored = repositories.some(({ written: count, deleted: removed }) => count !== undefined || removed !== undefined);
      return {
        meta: [
          ...repositories.map(({ tree }) => tree.slice(0, 8)),
          plural(heldCount(repositories), "held file"),
          ...mirrored ? [`${written} written`, `${deleted} removed`] : [],
        ],
        notice: null,
        pathGroups: heldGroups(repositories, threadName),
      };
    }
  }
}
