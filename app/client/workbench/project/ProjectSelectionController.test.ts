/* No exports. Protect the one project selection: readers hear only real changes, and the app's demand follows it. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchLogicalProject } from "workbench-shared/types";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import type { WorkspaceQuery } from "workbench-shared/workbench/workspace/workspace-observation";
import type { WorkspaceQueryHandle } from "../app/WorkbenchWorkspaceClient";
import type { ProjectSelectionFacts } from "./project-selection";
import ProjectSelectionController from "./ProjectSelectionController";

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
function facts(overrides: Partial<ProjectSelectionFacts> = {}): ProjectSelectionFacts {
  return {
    route: { selectedProjectIds: null, logical: undefined }, logicalProjects: [first, second], physicalProjects: [],
    groups: { phase: "current", data: { orderedProjectIds: [first.id, second.id], unarchivedProjectIds: [first.id, second.id], unsettledProjectIds: [] } },
    logicalSummaries: {}, rows: [], rowsLoading: false,
    sidebars: { projects: [] }, summaries: { projects: [] }, presentationMode: true, browseLocation: null,
    ...overrides,
  };
}

test("a refresh re-derives the one selection, notifies only when it changes, and moves the app's demand with it", () => {
  let current = facts();
  const demanded: Extract<WorkspaceQuery, { kind: "projectSelection" }>[] = [];
  const handle: WorkspaceQueryHandle<"projectSelection"> = {
    getSnapshot: () => ({ phase: "pending", failure: null, value: null }),
    retarget: query => { demanded.push(query); },
    signal: new AbortController().signal,
    subscribe: () => () => {},
    release: () => {},
  };
  const selection = new ProjectSelectionController({
    facts: () => current, attachedDaemonId: () => null,
    observe: query => { demanded.push(query); return handle; },
  });
  let heard = 0;
  selection.subscribe(() => { heard += 1; });
  assert.deepEqual(selection.getSnapshot().selectionProjectIds, [first.id, second.id]);

  selection.refresh();
  assert.equal(heard, 0, "unchanged facts are not news");
  assert.deepEqual(demanded.at(-1)?.projects.map(ref => ref.kind === "logical" && ref.projectId), [first.id, second.id]);

  current = facts({ route: { selectedProjectIds: [second.id], logical: undefined } });
  selection.refresh();
  assert.equal(heard, 1);
  assert.deepEqual(selection.getSnapshot().selectionProjectIds, [second.id]);
  assert.deepEqual(demanded.at(-1)?.projects, [{ kind: "logical", projectId: second.id }]);
});
