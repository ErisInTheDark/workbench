/* No production exports. Protect partial layout writes and home ordering. */
import assert from "node:assert/strict";
import test from "node:test";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchLogicalThreadRow } from "workbench-shared/types";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { getWorkbenchHomeThreadKey, projectWorkbenchHomeThreadList } from "workbench-shared/workbench/thread/home-thread-display-order";
import { getWorkbenchThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-order";
import { projectLogicalHomeDisplayOrder } from "workbench-shared/workbench/project/workbench-project-projection";
import { createPresentationLayoutMutation, editPresentationHomeOrder, editPresentationProjectOrder } from "./workbench-presentation-layout";

const project = LogicalProjectIdSchema.parse("10000000-0000-4000-8000-000000000001");
const other = LogicalProjectIdSchema.parse("10000000-0000-4000-8000-000000000002");
const daemonId = DaemonIdSchema.parse("10000000-0000-4000-8000-000000000003");

function row(index: number, logicalProjectId = project): WorkbenchLogicalThreadRow {
  return {
    logicalProjectId, hostname: "source", rootPath: "C:/source",
    location: { daemonId, projectId: ProjectIdSchema.parse(logicalProjectId) },
    entry: {
      entryKind: "thread", provider: "codex", threadId: WorkbenchThreadIdSchema.parse(
        `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      ), activityAt: index, title: `thread ${index}`,
      metadata: { archived: false, pinned: true, snoozed: false },
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
    },
  };
}

function snapshot(rows: WorkbenchLogicalThreadRow[]): PresentationSnapshot {
  return {
    revision: 1, daemons: [], projects: [], locations: [], defaults: [], drafts: [], divergences: [], sourceMappings: [],
    members: rows.map((row, position) => ({
      id: `30000000-0000-4000-8000-${String(position).padStart(12, "0")}`,
      scope: "project", logicalProjectId: row.logicalProjectId,
      kind: "thread", draftId: null, thread: {
        location: row.location, threadId: row.entry.entryKind === "draft" ? "" : row.entry.threadId,
      }, position,
    })),
  };
}

function install(state: PresentationSnapshot, mutations: ReturnType<typeof createPresentationLayoutMutation>[]) {
  return {
    ...state,
    members: mutations.reduce((members, mutation) => [
      ...members.filter(member => member.scope !== mutation.scope || member.logicalProjectId !== mutation.logicalProjectId),
      ...mutation.members,
    ], state.members),
  };
}

test("editing a partial project preserves hidden members and stable identities", () => {
  const rows = [row(1), row(2), row(3)];
  const state = snapshot(rows);
  const visible = [rows[2]!];
  const order = editPresentationProjectOrder(state, project, visible, {
    kind: "move", section: "pinned", sourceKey: getWorkbenchThreadDisplayKey(visible[0]!.entry), beforeKey: null,
  });
  assert.ok(order);
  const mutation = createPresentationLayoutMutation(state, visible, { scope: "project", logicalProjectId: project, order });
  assert.deepEqual(mutation.members, state.members);
});

test("a home move places a thread before another project's thread", () => {
  const rows = [row(1), row(2), row(3, other)];
  const state = snapshot(rows);
  const sourceKey = getWorkbenchHomeThreadKey(other, rows[2]!.entry);
  const selections = editPresentationHomeOrder(state, rows, {
    sourceKey, section: "pinned", beforeKey: getWorkbenchHomeThreadKey(project, rows[0]!.entry),
  });
  const next = install(state, selections.map(selection => createPresentationLayoutMutation(state, rows, selection)));
  const list = projectWorkbenchHomeThreadList({ projects: [project, other].map(projectId => ({
    projectId, entries: rows.filter(row => row.logicalProjectId === projectId).map(row => row.entry),
  })) }, projectLogicalHomeDisplayOrder(rows, next));
  assert.equal(list.pinnedItems[0]?.entry.threadKey, sourceKey);
});
