/*
 * Exports:
 * - createPresentationLayoutMutation: build authoritative scoped layout writes, per section, while retaining unobserved
 *   members and the spots threads hold in sections they left.
 * - editPresentationProjectOrder: apply a semantic move to current facts.
 * - editPresentationHomeOrder: prepare home ordering from authoritative facts.
 */
import { randomUUID } from "node:crypto";
import type { PresentationMutation, PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchControls, WorkbenchLogicalThreadRow } from "workbench-shared/types";
import type { LogicalProjectId } from "workbench-shared/workbench/identity";
import {
  getWorkbenchThreadDisplayKey, getWorkbenchThreadDisplaySection, moveWorkbenchThreadDisplayItem,
  projectWorkbenchThreadDisplaySection, type WorkbenchThreadDisplayOrder, type WorkbenchThreadDisplaySection,
} from "workbench-shared/workbench/thread/thread-display-order";
import {
  getWorkbenchHomeThreadKey, moveWorkbenchHomeThreadDisplayItem, projectWorkbenchHomeThreadList,
  resolveWorkbenchHomeThreadSectionKeys, type WorkbenchHomeThreadDisplayOrder,
} from "workbench-shared/workbench/thread/home-thread-display-order";
import { projectLogicalHomeDisplayOrder, projectLogicalThreadDisplayOrder } from "workbench-shared/workbench/project/workbench-project-projection";
import type { WorkspaceHomeLayoutIntent } from "workbench-shared/workbench/workspace/workspace-commands";

type Layout = Extract<PresentationMutation, { kind: "saveLayout" }>;
type LayoutSelection =
  | { scope: "project"; logicalProjectId: LogicalProjectId; order: WorkbenchThreadDisplayOrder }
  | { scope: "home"; logicalProjectId: null; order: WorkbenchHomeThreadDisplayOrder };

function rowIdentity(row: WorkbenchLogicalThreadRow) {
  return row.entry.entryKind === "draft" ? `draft:${row.entry.draft.draftId}`
    : `thread:${row.location.daemonId}/${row.location.projectId}/${row.entry.threadId}`;
}

function memberIdentity(member: Layout["members"][number]) {
  return member.kind === "draft" ? `draft:${member.draftId}`
    : `thread:${member.thread?.location.daemonId}/${member.thread?.location.projectId}/${member.thread?.threadId}`;
}

type Member = Layout["members"][number];
type Section = WorkbenchThreadDisplaySection;
const SECTIONS = ["pinned", "snoozed", "settled"] as const satisfies readonly Section[];

/**
 * Each section's positions as the order now puts them, written where that section's prior positions stood. A position
 * whose thread now sits elsewhere, or is not observed, stays: a thread that leaves a section comes back to its spot.
 * A null-section position (saved before sections were stored) orders every section: once its thread sits in one, it
 * splits into that section's slot and a kept position for each other section.
 */
function placeSections(
  previous: readonly Member[], updated: Readonly<Record<Section, Member[]>>,
  currentSection: (member: Member) => Section | null | undefined,
): Member[] {
  const remaining = { pinned: [...updated.pinned], snoozed: [...updated.snoozed], settled: [...updated.settled] };
  const result: Member[] = [];
  for (const prior of previous) {
    const current = currentSection(prior);
    const slot = current && (!prior.section || prior.section === current) ? current : null;
    if (!slot) {
      result.push(prior);
      continue;
    }
    if (!prior.section) {
      for (const section of SECTIONS) if (section !== slot) result.push({ ...prior, id: randomUUID(), section });
    }
    if (remaining[slot].length) result.push(remaining[slot].shift()!);
  }
  return [...result, ...SECTIONS.flatMap(section => remaining[section])];
}

export function createPresentationLayoutMutation(
  snapshot: PresentationSnapshot,
  rows: readonly WorkbenchLogicalThreadRow[],
  selection: LayoutSelection,
): Layout {
  const scoped = selection.scope === "project" ? rows.filter(row => row.logicalProjectId === selection.logicalProjectId) : rows;
  const previousMembers = snapshot.members.filter(member =>
    member.scope === selection.scope && member.logicalProjectId === selection.logicalProjectId)
    .sort((left, right) => left.position - right.position);
  const previousIds = new Map(previousMembers.map(member => [`${member.section ?? "*"}|${memberIdentity(member)}`, member.id]));
  const member = (row: WorkbenchLogicalThreadRow, section: Section): Member => ({
    // A null-section position becomes its thread's position in the section it is in now, keeping its id.
    id: previousIds.get(`${section}|${rowIdentity(row)}`) ?? previousIds.get(`*|${rowIdentity(row)}`) ?? randomUUID(),
    scope: selection.scope, logicalProjectId: selection.logicalProjectId,
    position: 0, kind: row.entry.entryKind === "draft" ? "draft" : "thread",
    draftId: row.entry.entryKind === "draft" ? row.entry.draft.draftId : null,
    thread: row.entry.entryKind === "draft" ? null : { location: row.location, threadId: row.entry.threadId },
    section,
  });
  const sectionRows = (section: Section): WorkbenchLogicalThreadRow[] => {
    if (selection.scope === "home") {
      const entries = scoped.flatMap(row => {
        const current = getWorkbenchThreadDisplaySection(row.entry);
        return current ? [{ key: getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), section: current, row }] : [];
      });
      const byKey = new Map(entries.map(entry => [entry.key, entry.row]));
      return resolveWorkbenchHomeThreadSectionKeys(entries, selection.order, section).map(key => {
        const row = byKey.get(key);
        if (!row) throw new Error("Home layout row is no longer available.");
        return row;
      });
    }
    const byKey = new Map(scoped.map(row => [getWorkbenchThreadDisplayKey(row.entry), row]));
    return projectWorkbenchThreadDisplaySection(scoped.map(row => row.entry), selection.order, section).map(entry => {
      const row = byKey.get(getWorkbenchThreadDisplayKey(entry));
      if (!row) throw new Error("Project layout row is no longer available.");
      return row;
    });
  };
  const updated = Object.fromEntries(SECTIONS.map(section => [section, sectionRows(section).map(row => member(row, section))])) as
    Record<Section, Member[]>;
  const sections = new Map(scoped.map(row => [rowIdentity(row), getWorkbenchThreadDisplaySection(row.entry)]));
  const placed = placeSections(previousMembers, updated, prior => {
    const identity = memberIdentity(prior);
    return sections.has(identity) ? sections.get(identity) ?? null : undefined;
  });
  return {
    kind: "saveLayout", scope: selection.scope, logicalProjectId: selection.logicalProjectId,
    expectedRevision: snapshot.revision,
    members: placed.map((member, position) => ({ ...member, position })),
  };
}

export function editPresentationProjectOrder(
  snapshot: PresentationSnapshot, logicalProjectId: LogicalProjectId, rows: readonly WorkbenchLogicalThreadRow[],
  intent: Parameters<WorkbenchControls["updatePresentationProjectLayout"]>[1],
) {
  const scoped = rows.filter(row => row.logicalProjectId === logicalProjectId);
  const current = projectLogicalThreadDisplayOrder(logicalProjectId, scoped, snapshot);
  return moveWorkbenchThreadDisplayItem(scoped.map(row => row.entry), current, intent.section, intent.sourceKey, intent.beforeKey);
}

export function editPresentationHomeOrder(
  snapshot: PresentationSnapshot, rows: readonly WorkbenchLogicalThreadRow[], intent: WorkspaceHomeLayoutIntent,
): LayoutSelection[] {
  const projectIds = [...new Set(rows.map(row => row.logicalProjectId))];
  const list = projectWorkbenchHomeThreadList({
    projects: projectIds.map(projectId => ({
      projectId, entries: rows.filter(row => row.logicalProjectId === projectId).map(row => row.entry),
    })),
  }, projectLogicalHomeDisplayOrder(rows, snapshot));
  if (!rows.some(row => getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry) === intent.sourceKey)) {
    throw new Error("The home layout source is no longer available.");
  }
  const entries = rows.flatMap(row => {
    const section = getWorkbenchThreadDisplaySection(row.entry);
    return section ? [{ key: getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), section }] : [];
  });
  const order = moveWorkbenchHomeThreadDisplayItem(entries, list.displayOrder, intent.section, [intent.sourceKey], intent.beforeKey);
  if (!order) throw new Error("The home position is no longer available.");
  return [{ scope: "home", logicalProjectId: null, order }];
}
