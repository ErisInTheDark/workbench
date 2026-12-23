/*
 * Keywords: thread, subagent, identity, harness, command, tabs, lifecycle, hydration, hue.
 * Exports:
 * - ThreadAgentLabelParts: nickname, role, and combined display label.
 * - ThreadAgentIdentitySubject: the child fields naming and colouring need, shared by summaries and sidebar rows.
 * - WorkbenchSubagentResolutionScope: the live list and recorded identities selectors resolve against.
 * - WorkbenchSubagentCommandDisplayTarget: durable identity for a command selector.
 * - sortWorkbenchSubagents: order children by lifecycle, Lock, and activity.
 * - SubagentTabOrder/reconcileSubagentTabOrder: stable tab order that only promotes new or unsettled children.
 * - getSubagentTabLayout: partition visible and collapsed child tabs.
 * - getSubagentThreadIds: derive direct-child thread IDs.
 * - mergeWorkbenchSubagentSummaries: merge pushed child metadata.
 * - reconcileWorkbenchSubagentPage: reconcile paged children with retained summaries.
 * - getSubagentSummary: find a child by thread ID.
 * - getWorkbenchSubagentCommandTargetKey: key an ID/name selector.
 * - collectWorkbenchSubagentIdentities: identities wb call results recorded in transcript items.
 * - resolveWorkbenchSubagentCommandTargets: resolve selectors; a reused name resolves to its unsettled holder for running
 *   commands, else to its newest namesake; ties stay unresolved; children the live list dropped resolve through recorded
 *   identities.
 * - filterSubagentsByParentThreadId: select a parent's children.
 * - filterSubagentThreadSummaries: exclude child IDs from thread summaries.
 * - getThreadAgentLabelParts: resolve metadata-first labels.
 * - getThreadAgentAccentHue: derive a child's hue from parent identity and sibling index.
 * - getThreadAgentTabLabel: resolve combined tab label text.
 */
import type { ThreadPayload, ThreadSummary, WorkbenchSubagentSummary } from "workbench-shared/types";
import { readSubagentIdentities, type WorkbenchSubagentIdentity } from "workbench-shared/workbench/thread/subagent-identity";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/database/transcript/workbench-transcript-item-projection";
import { isWorkbenchMcpServer } from "./command-matchers/workbench-mcp";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { getIdentityAccentHue } from "../identity-accent-color";
import type { WorkbenchSubagentCommandTarget } from "./command-matchers/workbench-cli";

export interface ThreadAgentLabelParts {
  nickname: string | null;
  role: string | null;
  text: string;
}

/** What naming and colouring a child need; live summaries and recorded identities both carry it. */
export interface ThreadAgentIdentitySubject { directSubagentIndex: number; name: string; parentThreadId: string }

/** What resolving a subagent selector can see: the family's live list, and identities the transcript's results recorded. */
export interface WorkbenchSubagentResolutionScope {
  subagentIdentities: readonly WorkbenchSubagentIdentity[];
  subagents: readonly WorkbenchSubagentSummary[];
}

export interface WorkbenchSubagentCommandDisplayTarget {
  fallbackName: string | null;
  /** The live summary, else the identity a result recorded: enough to name and colour a child the list no longer holds. */
  identity: (ThreadAgentIdentitySubject & { threadId: string }) | null;
  subagent: WorkbenchSubagentSummary | null;
  targetKey: string;
  threadId: string | null;
}

type ThreadAgentIdentity = Pick<ThreadPayload, "agentNickname" | "agentRole">;
const SUBAGENT_HUE_ROTATION_DEGREES = 1080 / 23;

function normalizeLabel(value: string | null | undefined) {
  return value?.trim() || null;
}

export function sortWorkbenchSubagents(subagents: readonly WorkbenchSubagentSummary[]) {
  return subagents.slice().sort((left, right) => (
    lifecycleRank(left) - lifecycleRank(right)
    || Number(Boolean(right.forwarded)) - Number(Boolean(left.forwarded))
    || right.lastActivityAt - left.lastActivityAt
    || right.createdAt - left.createdAt
    || left.threadId.localeCompare(right.threadId)
  ));
}

function lifecycleRank(subagent: WorkbenchSubagentSummary) {
  if (subagent.lifecycle?.kind === "needsAttention") return 0;
  if ((subagent.lifecycle?.kind === "completed" || subagent.lifecycle?.kind === "stopped") && !subagent.lifecycle.settled) return 1;
  if (subagent.lifecycle?.kind === "working") return 2;
  return 3;
}

export interface SubagentTabOrder {
  order: readonly string[];
  settled: ReadonlySet<string>;
}

function sameMembers(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

/**
 * Keep tab positions stable across activity: only first sightings and returns from settlement move to the front.
 * Returns `previous` itself when nothing moved, so callers can keep referential stability.
 */
export function reconcileSubagentTabOrder(
  previous: SubagentTabOrder | null,
  subagents: readonly WorkbenchSubagentSummary[],
): SubagentTabOrder {
  const settled = new Set<string>(subagents.filter((subagent) => subagent.lifecycle?.settled).map(({ threadId }) => threadId));
  const newestFirst = subagents.slice().sort((left, right) => right.createdAt - left.createdAt || left.threadId.localeCompare(right.threadId));
  if (!previous) return { order: newestFirst.map(({ threadId }) => threadId), settled };
  const known = new Set(previous.order);
  const promoted = newestFirst
    .filter(({ threadId }) => !known.has(threadId) || (previous.settled.has(threadId) && !settled.has(threadId)))
    .map(({ threadId }) => threadId);
  const promotedIds = new Set<string>(promoted);
  const present = new Set<string>(subagents.map(({ threadId }) => threadId));
  const order = [...promoted, ...previous.order.filter((threadId) => present.has(threadId) && !promotedIds.has(threadId))];
  return areDeeplyEqual(previous.order, order) && sameMembers(previous.settled, settled) ? previous : { order, settled };
}

export function getSubagentTabLayout(
  subagents: readonly WorkbenchSubagentSummary[],
  {
    order,
    revealedThreadIds = new Set<string>(),
  }: {
    /** Tab order from `reconcileSubagentTabOrder`; defaults to lifecycle ordering. */
    order?: readonly string[];
    revealedThreadIds?: ReadonlySet<string>;
  } = {},
) {
  const visible: WorkbenchSubagentSummary[] = [];
  const collapsed: WorkbenchSubagentSummary[] = [];
  const position = new Map(order?.map((threadId, index) => [threadId, index]));
  const ordered = order
    ? subagents.slice().sort((left, right) => (position.get(left.threadId) ?? -1) - (position.get(right.threadId) ?? -1))
    : sortWorkbenchSubagents(subagents);
  for (const subagent of ordered) {
    const isSettled = Boolean(subagent.lifecycle?.settled);
    (isSettled && !revealedThreadIds.has(subagent.threadId) ? collapsed : visible).push(subagent);
  }
  return { collapsed, visible };
}

export function getSubagentThreadIds(subagents: readonly WorkbenchSubagentSummary[]) {
  return subagents.map((record) => record.threadId);
}

export function mergeWorkbenchSubagentSummaries(
  summaryGroups: readonly (readonly WorkbenchSubagentSummary[])[],
) {
  const summariesByThreadId = new Map<string, WorkbenchSubagentSummary>();
  for (const summaries of summaryGroups) {
    for (const summary of summaries) {
      const previous = summariesByThreadId.get(summary.threadId);
      if (!previous || summary.updatedAt > previous.updatedAt) {
        summariesByThreadId.set(summary.threadId, summary);
      }
    }
  }
  return Array.from(summariesByThreadId.values()).sort((left, right) => (
    left.createdAt - right.createdAt
    || left.threadId.localeCompare(right.threadId)
  ));
}

export function reconcileWorkbenchSubagentPage({
  current,
  fallback,
  pageSubagents,
  preserveAdditionalPages,
}: {
  current: WorkbenchSubagentSummary[] | null;
  fallback: readonly WorkbenchSubagentSummary[];
  pageSubagents: WorkbenchSubagentSummary[];
  preserveAdditionalPages: boolean;
}): WorkbenchSubagentSummary[] | null {
  const nextSubagents = preserveAdditionalPages && current
    ? [
      ...pageSubagents,
      ...current.filter((summary) => !pageSubagents.some((pageSummary) => pageSummary.threadId === summary.threadId)),
    ]
    : pageSubagents;
  return areDeeplyEqual(current ?? fallback, nextSubagents) ? current : nextSubagents;
}

export function getSubagentSummary(subagents: readonly WorkbenchSubagentSummary[], threadId: string) {
  return subagents.find((record) => record.threadId === threadId) ?? null;
}

export function getWorkbenchSubagentCommandTargetKey(target: WorkbenchSubagentCommandTarget) {
  return target.kind === "name"
    ? `name:${target.value.toLocaleLowerCase()}`
    : `id:${target.value}`;
}

/** A reused name shows as its newest namesake; a tie between namesakes stays unresolved rather than guessed. */
function latestHolder(namesakes: readonly WorkbenchSubagentSummary[]) {
  const newest = Math.max(...namesakes.map(subagent => subagent.createdAt));
  const holders = namesakes.filter(subagent => subagent.createdAt === newest);
  return holders.length === 1 ? holders[0]! : null;
}

/** Identities Workbench's own call results recorded, oldest first; other servers' results are never trusted for them. */
export function collectWorkbenchSubagentIdentities(items: readonly (ThreadItem | WorkbenchProjectedTranscriptItem)[]): WorkbenchSubagentIdentity[] {
  return items.flatMap(item => item.type === "mcpToolCall" && isWorkbenchMcpServer(item.server)
    ? readSubagentIdentities(item.result?.structuredContent) : []);
}

function sameName(left: string, right: string) {
  return left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;
}

/**
 * The live list wins; a child it no longer holds (settled past the family view's cutoff) resolves through the newest
 * identity the transcript's results recorded for that id or name.
 */
export function resolveWorkbenchSubagentCommandTargets(
  { subagentIdentities, subagents }: WorkbenchSubagentResolutionScope,
  targets: readonly WorkbenchSubagentCommandTarget[],
  { live = false }: { live?: boolean } = {},
): WorkbenchSubagentCommandDisplayTarget[] {
  return targets.map((target) => {
    const matches = target.kind === "id"
      ? subagents.filter((subagent) => subagent.threadId === target.value)
      : subagents.filter((subagent) => sameName(subagent.name, target.value));
    // Settled subagents release their names, so a running command's name means its one unsettled holder.
    const holders = live && matches.length > 1 ? matches.filter(subagent => !subagent.lifecycle?.settled) : matches;
    const subagent = holders.length === 1 ? holders[0]! : latestHolder(holders);
    const recorded = subagent ? null : subagentIdentities.findLast(identity => target.kind === "id"
      ? identity.threadId === target.value : sameName(identity.name, target.value)) ?? null;
    return {
      fallbackName: target.kind === "name" ? target.value : null,
      identity: subagent ?? recorded,
      subagent,
      targetKey: getWorkbenchSubagentCommandTargetKey(target),
      threadId: subagent?.threadId ?? recorded?.threadId ?? (target.kind === "id" ? target.value : null),
    };
  });
}

export function filterSubagentsByParentThreadId(
  subagents: readonly WorkbenchSubagentSummary[],
  parentThreadId: string,
) {
  return subagents.filter((record) => record.parentThreadId === parentThreadId);
}

export function filterSubagentThreadSummaries(
  threads: readonly ThreadSummary[],
  subagentThreadIds: ReadonlySet<string>,
) {
  return subagentThreadIds.size
    ? threads.filter((thread) => !subagentThreadIds.has(thread.id))
    : threads.slice();
}

export function getThreadAgentLabelParts(
  thread: Partial<ThreadAgentIdentity> | null | undefined,
  subagent?: Pick<ThreadAgentIdentitySubject, "name"> | null,
): ThreadAgentLabelParts {
  const role = normalizeLabel(thread?.agentRole);
  const nickname = normalizeLabel(subagent?.name) ?? normalizeLabel(thread?.agentNickname);
  return {
    nickname,
    role,
    text: nickname && role && nickname !== role
      ? `${nickname} (${role})`
      : nickname ?? role ?? "subagent",
  };
}

export function getThreadAgentAccentHue(
  subagent: Pick<ThreadAgentIdentitySubject, "directSubagentIndex" | "parentThreadId">,
) {
  return getIdentityAccentHue(
    subagent.parentThreadId,
    SUBAGENT_HUE_ROTATION_DEGREES * subagent.directSubagentIndex,
  );
}

export function getThreadAgentTabLabel(
  thread: Partial<ThreadAgentIdentity> | null | undefined,
  subagent?: WorkbenchSubagentSummary | null,
) {
  return getThreadAgentLabelParts(thread, subagent).text;
}
