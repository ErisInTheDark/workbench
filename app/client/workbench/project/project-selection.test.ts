/*
 * No exports. Protect project selection tiers (server groups win while current, listed facts fill in otherwise) and
 * submodule folders staying out of listing and thread starts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchLogicalProject, WorkbenchLogicalThreadRow, WorkbenchProjectOption } from "workbench-shared/types";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { resolveProjectSelection, type ProjectSelectionFacts } from "./project-selection";

const daemonId = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
function logical(index: number): WorkbenchLogicalProject {
  const target = { daemonId, projectId: ProjectIdSchema.parse(`p${index}`) };
  return {
    id: LogicalProjectIdSchema.parse(`00000000-0000-4000-8000-00000000010${index}`), matchKey: `local://p${index}`, label: `p${index}`,
    locations: [{ target, daemonId, hostname: "local", name: `p${index}`, rootPath: `/p${index}`,
      project: { id: target.projectId, kind: "git", name: `p${index}`, rootPath: `/p${index}`, relativePath: `p${index}`,
        lastCommitTimeMs: null, roots: [] } }],
  };
}
const [first, second] = [logical(1), logical(2)];
function row(project: WorkbenchLogicalProject, archived: boolean): WorkbenchLogicalThreadRow {
  return {
    logicalProjectId: project.id, location: project.locations[0].target, hostname: "local", rootPath: "/",
    entry: { entryKind: "thread", title: "t", activityAt: 1,
      provider: "codex", threadId: WorkbenchThreadIdSchema.parse(`${project.label}-thread`),
      metadata: { archived, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false } },
  } as WorkbenchLogicalThreadRow;
}
function facts(overrides: Partial<ProjectSelectionFacts>): ProjectSelectionFacts {
  return {
    route: { selectedProjectIds: null, logical: undefined }, logicalProjects: [first, second], physicalProjects: [],
    groups: { phase: "pending", data: null }, logicalSummaries: {}, rows: [], rowsLoading: false,
    sidebars: { projects: [] }, summaries: { projects: [] }, presentationMode: true, browseLocation: null, attachedDaemonId: null,
    ...overrides,
  };
}
function daemonProject(owner: string, index: number): WorkbenchLogicalProject {
  const project = logical(index);
  const target = { daemonId: DaemonIdSchema.parse(owner), projectId: ProjectIdSchema.parse("daemon") };
  return { ...project, matchKey: `daemon://${owner}`,
    locations: [{ ...project.locations[0], target, daemonId: target.daemonId, project: { ...project.locations[0].project!, id: target.projectId, kind: "daemon" } }] };
}

test("the attached daemon's chat project stays selected even when the route chose other projects", () => {
  const otherDaemon = "00000000-0000-4000-8000-000000000002";
  const here = daemonProject(daemonId, 3);
  const there = daemonProject(otherDaemon, 4);
  const selection = resolveProjectSelection(facts({
    logicalProjects: [first, second, here, there], attachedDaemonId: daemonId,
    route: { selectedProjectIds: [first.id], logical: undefined },
  }));
  assert.deepEqual(selection.selectionProjectIds, [first.id, here.id]);
  assert.deepEqual(selection.chatProject?.location, here.locations[0].target);
  assert.equal(selection.createProjectId, "p1");
  assert.equal(resolveProjectSelection(facts({ logicalProjects: [first, here], attachedDaemonId: null })).chatProject, null);
});

test("current groups decide the default selection over listed rows", () => {
  const selection = resolveProjectSelection(facts({
    groups: { phase: "current", data: { orderedProjectIds: [second.id, first.id], unarchivedProjectIds: [second.id], unsettledProjectIds: [] } },
    rows: [row(first, false)],
  }));
  assert.deepEqual(selection.selectionProjectIds, [second.id]);
  assert.deepEqual(selection.orderedProjectIds, [second.id, first.id]);
  assert.equal(selection.createProjectId, "p2");
});

test("without current groups, unarchived listed rows decide the default selection and a loading list is pending", () => {
  const selection = resolveProjectSelection(facts({ rows: [row(first, false), row(second, true)], rowsLoading: true }));
  assert.deepEqual(selection.selectionProjectIds, [first.id]);
  assert.deepEqual(selection.orderedProjectIds, [first.id, second.id]);
  assert.equal(selection.pending, true);
  assert.equal(resolveProjectSelection(facts({ route: { selectedProjectIds: [second.id], logical: undefined }, rowsLoading: true })).pending, false);
});

test("projects living only in submodule folders stay unlisted, and new threads start in a project's other folders", () => {
  const nestedIn = (project: WorkbenchLogicalProject): WorkbenchLogicalProject => ({
    ...project, locations: project.locations.map(location => ({ ...location, project: { ...location.project!, nestedIn: "/wrapper" } })),
  });
  const vendored = nestedIn(logical(3));
  const elsewhereId = ProjectIdSchema.parse("p2-elsewhere");
  const elsewhere = { ...second.locations[0], target: { daemonId, projectId: elsewhereId }, project: { ...second.locations[0].project!, id: elsewhereId } };
  const shared = { ...second, locations: [...nestedIn(second).locations, elsewhere] };
  const selection = resolveProjectSelection(facts({
    logicalProjects: [first, shared, vendored], route: { selectedProjectIds: [shared.id], logical: undefined },
  }));
  assert.deepEqual(selection.displayedLogicalProjects?.map(({ id }) => id), [first.id, shared.id]);
  assert.equal(selection.createProjectId, elsewhereId);
});

test("folder mode selects physical projects from their sidebars when no logical project exists", () => {
  const physical = first.locations[0].project as WorkbenchProjectOption;
  const selection = resolveProjectSelection(facts({
    logicalProjects: [], physicalProjects: [physical], presentationMode: false,
    sidebars: { projects: [{ projectId: physical.id, revision: 1, freshness: "fresh", error: null,
      entries: [row(first, false).entry] }] },
  }));
  assert.equal(selection.displayedLogicalProjects, undefined);
  assert.deepEqual(selection.selectionProjectIds, [physical.id]);
  assert.equal(selection.createProjectId, physical.id);
});
