/*
 * Exports:
 * - ThreadDisplayLayout schemas and types: define key-based relative section order.
 * - getProjectQualifiedThreadDisplayKey/parseProjectQualifiedThreadDisplayKey: encode and decode collision-safe global members.
 * - getThreadDisplayThreadKey/getThreadDisplayDraftKey: construct local display keys from distinct entity IDs.
 * - canonicalThreadDisplayKey/CanonicalThreadDisplayKeySchema: read provider-keyed thread keys as thread-keyed.
 * - normalize/reconcile/project/move/remove/isEmpty helpers: own reusable layout mechanics for project and home adapters;
 *   reconcile and project take a normalized layout, so callers holding stored data normalize it once.
 * - snapshotThreadDisplayKeys: stored positions for an ordered key list.
 * - mergeThreadDisplaySequence: a fully positioned sequence's projection in linear time.
 */

import { z } from "workbench-shared/schema";
import {
  ProjectIdSchema, ProjectThreadDisplayKeySchema, ThreadDisplayKeySchema,
  type DraftId, type ThreadDisplayKey, type WorkbenchThreadId,
} from "../identity.ts";

export const THREAD_DISPLAY_LAYOUT_SECTIONS = ["pinned", "snoozed", "settled"] as const;
export type ThreadDisplayLayoutSection = typeof THREAD_DISPLAY_LAYOUT_SECTIONS[number];

const ThreadDisplayPositionSchema = z.object({
  above: z.array(z.lazy(() => CanonicalThreadDisplayKeySchema)),
  below: z.array(z.lazy(() => CanonicalThreadDisplayKeySchema)),
}).strict();

const positions = z.preprocess(
  value => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).map(([key, position]) => [canonicalThreadDisplayKey(key), position]))
    : value,
  z.record(z.string().min(1), ThreadDisplayPositionSchema),
);
const isLayoutRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Layouts written while sections held folders still carry `folders`; it is read away. */
export const ThreadDisplayLayoutSchema = z.preprocess(
  value => {
    if (!isLayoutRecord(value) || !("folders" in value)) return value;
    const { folders: _folders, ...rest } = value;
    return rest;
  },
  z.object({
    pinned: positions.optional(),
    settled: positions.optional(),
    settledPinned: positions.optional(),
    snoozed: positions.optional(),
  }).strict(),
);
export type ThreadDisplayLayout = z.infer<typeof ThreadDisplayLayoutSchema>;

export interface ThreadDisplayLayoutEntry<Key extends string = string> {
  key: Key;
  section: ThreadDisplayLayoutSection;
}

export function getThreadDisplayThreadKey(threadId: WorkbenchThreadId) {
  return ThreadDisplayKeySchema.parse(`thread:${threadId}`);
}

export function getThreadDisplayDraftKey(draftId: DraftId) {
  return ThreadDisplayKeySchema.parse(`draft:${draftId}`);
}

const LEGACY_THREAD_DISPLAY_KEY = /^(?!(?:thread|draft|folder):)[a-z][a-z0-9-]*:(?=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/u;

/**
 * Servers that predate thread-keyed identity key threads `<provider>:<id>`, plainly or as the encoded tail of a
 * qualified key; read either as `thread:<id>`. Drop once no server predates thread-keyed identity.
 */
export function canonicalThreadDisplayKey(key: string): string {
  if (LEGACY_THREAD_DISPLAY_KEY.test(key)) return key.replace(LEGACY_THREAD_DISPLAY_KEY, "thread:");
  const separator = key.lastIndexOf("/");
  if (separator <= 0) return key;
  const encoded = key.slice(separator + 1);
  let tail: string;
  try { tail = decodeURIComponent(encoded); } catch { return key; }
  const canonical = canonicalThreadDisplayKey(tail);
  if (canonical === tail) return key;
  return `${key.slice(0, separator + 1)}${encoded === tail ? canonical : encodeURIComponent(canonical)}`;
}

/** A display key as written, read in its canonical thread-keyed form. */
export const CanonicalThreadDisplayKeySchema = z.preprocess(
  value => typeof value === "string" ? canonicalThreadDisplayKey(value) : value,
  z.string().min(1),
);

export function getProjectQualifiedThreadDisplayKey(projectId: string, threadKey: ThreadDisplayKey) {
  return ProjectThreadDisplayKeySchema.parse(`${encodeURIComponent(projectId)}/${encodeURIComponent(threadKey)}`);
}

export function parseProjectQualifiedThreadDisplayKey(key: string) {
  const separatorIndex = key.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === key.length - 1) return null;
  try {
    const projectId = decodeURIComponent(key.slice(0, separatorIndex));
    const threadKey = decodeURIComponent(key.slice(separatorIndex + 1));
    return projectId && threadKey ? { projectId: ProjectIdSchema.parse(projectId), threadKey: ThreadDisplayKeySchema.parse(threadKey) } : null;
  } catch {
    return null;
  }
}

export function normalizeThreadDisplayLayout(candidate: unknown): ThreadDisplayLayout {
  const parsed = ThreadDisplayLayoutSchema.safeParse(candidate);
  if (!parsed.success) return {};
  const { settledPinned, ...order } = parsed.data;
  const settled = { ...(settledPinned ?? {}), ...(order.settled ?? {}) };
  return { ...order, ...(Object.keys(settled).length ? { settled } : {}) };
}

function projectKeys(keys: readonly string[], positions: Record<string, { above: string[]; below: string[] }> | undefined) {
  if (!positions || !Object.keys(positions).length || keys.length < 2) return [...keys];
  const keySet = new Set(keys);
  const naturalIndex = new Map(keys.map((key, index) => [key, index]));
  const outgoing = new Map(keys.map((key) => [key, new Set<string>()]));
  const indegree = new Map(keys.map((key) => [key, 0]));
  const addEdge = (before: string, after: string) => {
    if (before === after || !keySet.has(before) || !keySet.has(after)) return;
    const targets = outgoing.get(before)!;
    if (targets.has(after)) return;
    targets.add(after);
    indegree.set(after, (indegree.get(after) ?? 0) + 1);
  };
  for (const [key, position] of Object.entries(positions)) {
    if (!keySet.has(key)) continue;
    for (const above of position.above) addEdge(above, key);
    for (const below of position.below) addEdge(key, below);
  }
  const ready = keys.filter((key) => indegree.get(key) === 0);
  const result: string[] = [];
  while (ready.length) {
    ready.sort((left, right) => naturalIndex.get(left)! - naturalIndex.get(right)!);
    const key = ready.shift()!;
    result.push(key);
    for (const target of outgoing.get(key) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) ready.push(target);
    }
  }
  return result.length === keys.length ? result : [...keys];
}

/** Stored positions for `projected` in order: each positioned key lists every key above and below it. */
export function snapshotThreadDisplayKeys(projected: readonly string[], positionedKeys: ReadonlySet<string>) {
  return Object.fromEntries(projected.flatMap((key, index) => positionedKeys.has(key)
    ? [[key, { above: projected.slice(0, index), below: projected.slice(index + 1) }]]
    : []));
}

/**
 * `keys` (natural order) with the members of `sequence` they hold placed in sequence order: exactly what projecting a
 * snapshot of `sequence` with every member positioned gives, in linear time instead of over its quadratic edges.
 */
export function mergeThreadDisplaySequence<Key extends string>(keys: readonly Key[], sequence: readonly string[]): Key[] {
  const naturalIndex = new Map(keys.map((key, index) => [key as string, index]));
  const positioned = [...new Set(sequence)].filter((key): key is Key => naturalIndex.has(key));
  const positionedKeys = new Set<string>(positioned);
  const result: Key[] = [];
  let next = 0;
  for (const key of keys) {
    if (positionedKeys.has(key)) continue;
    const index = naturalIndex.get(key)!;
    while (next < positioned.length && naturalIndex.get(positioned[next]!)! < index) result.push(positioned[next++]!);
    result.push(key);
  }
  return [...result, ...positioned.slice(next)];
}

function sectionKeys(entries: readonly ThreadDisplayLayoutEntry[], section: ThreadDisplayLayoutSection) {
  return entries.flatMap((entry) => entry.section === section ? [entry.key] : []);
}

export function reconcileThreadDisplayLayout(
  entries: readonly ThreadDisplayLayoutEntry[],
  order: ThreadDisplayLayout,
  options: { preserveMissing?: boolean } = {},
): ThreadDisplayLayout {
  const next: ThreadDisplayLayout = {};
  for (const section of THREAD_DISPLAY_LAYOUT_SECTIONS) {
    const keys = sectionKeys(entries, section);
    const keySet = new Set(keys);
    const preserved = options.preserveMissing
      ? Object.fromEntries(Object.entries(order[section] ?? {}).filter(([key]) => !keySet.has(key)))
      : {};
    const positioned = new Set(Object.keys(order[section] ?? {}).filter((key) => keySet.has(key)));
    const snapshot = { ...preserved, ...snapshotThreadDisplayKeys(projectKeys(keys, order[section]), positioned) };
    if (Object.keys(snapshot).length) next[section] = snapshot;
  }
  return next;
}

/** One section's entries in layout order. */
export function projectThreadDisplayLayoutSection<T>(
  entries: readonly T[],
  layoutEntries: readonly ThreadDisplayLayoutEntry[],
  layout: ThreadDisplayLayout,
  section: ThreadDisplayLayoutSection,
  options: { preserveMissing?: boolean } = {},
): T[] {
  const order = reconcileThreadDisplayLayout(layoutEntries, layout, options);
  const entriesByKey = new Map(layoutEntries.map((entry, index) => [entry.key, entries[index]!]));
  return projectKeys(sectionKeys(layoutEntries, section), order[section]).flatMap((key) => {
    const entry = entriesByKey.get(key);
    return entry ? [entry] : [];
  });
}

export function moveThreadDisplayLayoutItem(
  entries: readonly ThreadDisplayLayoutEntry[],
  candidate: unknown,
  section: ThreadDisplayLayoutSection,
  sourceKey: string,
  beforeKey: string | null,
  options: { preserveMissing?: boolean } = {},
): ThreadDisplayLayout | null {
  const order = reconcileThreadDisplayLayout(entries, normalizeThreadDisplayLayout(candidate), options);
  const sourceEntry = entries.find((entry) => entry.key === sourceKey) ?? null;
  if (!sourceEntry || sourceEntry.section !== section) return null;
  if (beforeKey === sourceKey) return order;
  const keys = projectKeys(sectionKeys(entries, section), order[section]).filter((key) => key !== sourceKey);
  const insertionIndex = beforeKey === null ? keys.length : keys.indexOf(beforeKey);
  if (insertionIndex < 0) return null;
  keys.splice(insertionIndex, 0, sourceKey);
  const valid = new Set(keys);
  const positioned = new Set([...Object.keys(order[section] ?? {}).filter((key) => valid.has(key)), sourceKey]);
  return reconcileThreadDisplayLayout(entries, normalizeThreadDisplayLayout({
    ...order,
    [section]: snapshotThreadDisplayKeys(keys, positioned),
  }), options);
}

export function removeThreadDisplayLayoutMember(candidate: unknown, sourceKey: string) {
  const next: ThreadDisplayLayout = { ...normalizeThreadDisplayLayout(candidate) };
  for (const section of THREAD_DISPLAY_LAYOUT_SECTIONS) {
    if (!next[section]?.[sourceKey]) continue;
    const { [sourceKey]: _removed, ...positions } = next[section]!;
    next[section] = Object.keys(positions).length ? positions : undefined;
  }
  return next;
}

export function isThreadDisplayLayoutEmpty(candidate: unknown) {
  const order = normalizeThreadDisplayLayout(candidate);
  return THREAD_DISPLAY_LAYOUT_SECTIONS.every((section) => !Object.keys(order[section] ?? {}).length);
}
