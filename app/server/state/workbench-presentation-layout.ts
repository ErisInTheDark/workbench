/*
 * Exports:
 * - createPresentationLayoutMutation: build authoritative scoped layout writes while retaining unobserved members.
 * - editPresentationProjectOrder: apply a semantic move to current facts.
 * - editPresentationHomeOrder: prepare home ordering from authoritative facts.
 */
import { randomUUID } from "node:crypto";
import type { PresentationMutation, PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchControls, WorkbenchLogicalThreadRow } from "workbench-shared/types";
import type { LogicalProjectId } from "workbench-shared/workbench/identity";
import {
  getWorkbenchThreadDisplayKey, getWorkbenchThreadDisplaySection, moveWorkbenchThreadDisplayItem,
  projectWorkbenchThreadDisplaySection, type WorkbenchThreadDisplayOrder,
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

function retainUnobserved<Value>(
  previous: readonly Value[], updated: readonly Value[], isObserved: (value: Value) => boolean,
): Value[] {
  const remaining = [...updated];
  const result: Value[] = [];
  for (const prior of previous) {
    if (!isObserved(prior)) result.push(prior);
    else if (remaining.length) result.push(remaining.shift()!);
  }
  return [...result, ...remaining];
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
  const previousByKey = new Map(previousMembers.map(member => [memberIdentity(member), member]));
  const members: Layout["members"] = [];
  const add = (row: WorkbenchLogicalThreadRow) => {
    members.push({
      id: previousByKey.get(rowIdentity(row))?.id ?? randomUUID(),
      scope: selection.scope, logicalProjectId: selection.logicalProjectId,
      position: members.length, kind: row.entry.entryKind === "draft" ? "draft" : "thread",
      draftId: row.entry.entryKind === "draft" ? row.entry.draft.draftId : null,
      thread: row.entry.entryKind === "draft" ? null : { location: row.location, threadId: row.entry.threadId },
    });
  };
  if (selection.scope === "home") {
    const entries = scoped.flatMap(row => {
      const section = getWorkbenchThreadDisplaySection(row.entry);
      return section ? [{ key: getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), section, row }] : [];
    });
    const byKey = new Map(entries.map(entry => [entry.key, entry.row]));
    for (const section of ["pinned", "snoozed", "settled"] as const) {
      for (const key of resolveWorkbenchHomeThreadSectionKeys(entries, selection.order, section)) {
        const row = byKey.get(key);
        if (!row) throw new Error("Home layout row is no longer available.");
        add(row);
      }
    }
  } else {
    const byKey = new Map(scoped.map(row => [getWorkbenchThreadDisplayKey(row.entry), row]));
    for (const section of ["pinned", "snoozed", "settled"] as const) {
      for (const entry of projectWorkbenchThreadDisplaySection(scoped.map(row => row.entry), selection.order, section)) {
        const row = byKey.get(getWorkbenchThreadDisplayKey(entry));
        if (!row) throw new Error("Project layout row is no longer available.");
        add(row);
      }
    }
  }
  const observed = new Set(scoped.map(rowIdentity));
  const retainedMembers = retainUnobserved(previousMembers, members, member => observed.has(memberIdentity(member)));
  return {
    kind: "saveLayout", scope: selection.scope, logicalProjectId: selection.logicalProjectId,
    expectedRevision: snapshot.revision,
    members: retainedMembers.map((member, position) => ({ ...member, position })),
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
