/* No production exports. Protect partial layout writes, home ordering, and threads keeping their spot in sections they leave. */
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

/** Layout positions for `rows` in order; legacy ones carry no section, as layouts saved before sections were stored. */
function snapshot(rows: WorkbenchLogicalThreadRow[], scope: "project" | "home" = "project"): PresentationSnapshot {
  return {
    revision: 1, daemons: [], projects: [], locations: [], defaults: [], drafts: [], divergences: [], sourceMappings: [],
    members: rows.map((row, position) => ({
      id: `30000000-0000-4000-8000-${String(position).padStart(12, "0")}`,
      scope, logicalProjectId: scope === "project" ? row.logicalProjectId : null,
      kind: "thread", draftId: null, thread: {
        location: row.location, threadId: row.entry.entryKind === "draft" ? "" : row.entry.threadId,
      }, position,
    })),
  };
}

function withMetadata(source: WorkbenchLogicalThreadRow, metadata: { pinned: boolean; snoozed: boolean }): WorkbenchLogicalThreadRow {
  if (source.entry.entryKind !== "thread") throw new Error("Expected a thread row.");
  return { ...source, entry: { ...source.entry, metadata: { archived: false, ...metadata } } };
}

/** The pinned home section's thread titles, as the sidebar reads the stored layout. */
function pinnedTitles(rows: WorkbenchLogicalThreadRow[], state: PresentationSnapshot) {
  return projectWorkbenchHomeThreadList({ projects: [{ projectId: project, entries: rows.map(row => row.entry) }] },
    projectLogicalHomeDisplayOrder(rows, state)).pinnedItems.map(item => item.entry.entry.title);
}

/** Saves a home move as the app server does, and installs the write. */
function moveHome(state: PresentationSnapshot, rows: WorkbenchLogicalThreadRow[], source: number, before: number | null) {
  const key = (index: number) => getWorkbenchHomeThreadKey(project, rows[index]!.entry);
  const selections = editPresentationHomeOrder(state, rows, {
    sourceKey: key(source), section: "pinned", beforeKey: before === null ? null : key(before),
  });
  return install(state, selections.map(selection => createPresentationLayoutMutation(state, rows, selection)));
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
  assert.deepEqual(mutation.members.slice(0, 2), state.members.slice(0, 2), "hidden members stay as they were");
  const observed = mutation.members.slice(2);
  assert.deepEqual(observed.map(member => [member.section, member.thread?.threadId]),
    ["snoozed", "settled", "pinned"].map(section => [section, state.members[2]!.thread?.threadId]),
    "the observed one records its section and keeps its spot in the others");
  assert.equal(observed.find(member => member.section === "pinned")?.id, state.members[2]!.id);
});

test("a pinned thread snoozed during a home move comes back to its pinned spot", () => {
  const rows = [row(1), row(2), row(3), row(4)];
  let state = snapshot(rows, "home");
  assert.deepEqual(pinnedTitles(rows, state), ["thread 1", "thread 2", "thread 3", "thread 4"]);
  const snoozed = rows.map((item, index) => index === 1 ? withMetadata(item, { pinned: true, snoozed: true }) : item);
  state = moveHome(state, snoozed, 3, 2);
  assert.deepEqual(pinnedTitles(snoozed, state), ["thread 1", "thread 4", "thread 3"]);
  assert.deepEqual(pinnedTitles(rows, state), ["thread 1", "thread 2", "thread 4", "thread 3"], "waking returns it to its spot");
  state = moveHome(state, rows, 0, null);
  assert.deepEqual(pinnedTitles(rows, state), ["thread 2", "thread 4", "thread 3", "thread 1"]);
});

test("a thread unpinned and pinned again returns to the spot it was saved at", () => {
  const rows = [row(1), row(2), row(3)];
  let state = moveHome(snapshot(rows, "home"), rows, 2, null);
  assert.ok(state.members.every(member => member.section), "saving leaves no null-section positions for threads in a section");
  assert.equal(new Set(state.members.map(member => member.id)).size, state.members.length, "every position keeps its own id");
  const unpinned = rows.map((item, index) => index === 0 ? withMetadata(item, { pinned: false, snoozed: false }) : item);
  state = moveHome(state, unpinned, 2, 1);
  assert.deepEqual(pinnedTitles(unpinned, state), ["thread 3", "thread 2"]);
  assert.deepEqual(pinnedTitles(rows, state), ["thread 1", "thread 3", "thread 2"]);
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
