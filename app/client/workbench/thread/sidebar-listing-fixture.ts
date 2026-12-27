/*
 * Exports:
 * - sidebarThread/SIDEBAR_SETTLED/SIDEBAR_WORKING: a lean sidebar thread row for tests, and lifecycles to give it.
 * - sidebarListing: the listing the app server publishes for some rows, placed by the shared server projection;
 *   settled unless told it is still loading its query.
 * - sidebarKey: a row's placement key.
 */
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchLogicalThreadRow, WorkbenchThreadListing } from "workbench-shared/types";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import { projectWorkbenchThreadMembership } from "workbench-shared/workbench/project/workbench-project-projection";
import { getWorkbenchHomeThreadKey } from "workbench-shared/workbench/thread/home-thread-display-order";
import {
  WorkbenchThreadSidebarThreadRowSchema, type WorkbenchThreadSidebarRow,
} from "workbench-shared/workbench/thread/thread-sidebar-row";

type ThreadRow = Extract<WorkbenchThreadSidebarRow, { entryKind: "thread" }>;

const LOGICAL_PROJECT = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000001");
const LOCATION = { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002"), projectId: ProjectIdSchema.parse("project") };
const PRESENTATION: PresentationSnapshot = {
  revision: 1, daemons: [], projects: [], locations: [], defaults: [], recentLaunches: [], drafts: [], members: [],
  divergences: [], sourceMappings: [], hiddenLocations: [],
};

type Lifecycle = ThreadRow["lifecycle"];
export const SIDEBAR_SETTLED: Lifecycle = { kind: "completed", reason: "userCompleted", settled: true };
export const SIDEBAR_WORKING: Lifecycle = { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } };

export function sidebarThread(index: number, overrides: {
  lifecycle?: Lifecycle; metadata?: ThreadRow["metadata"]; title?: string;
} = {}): ThreadRow {
  const row = WorkbenchThreadSidebarThreadRowSchema.parse({
    entryKind: "thread", provider: "codex", title: `Thread ${index}`, activityAt: 1_000_000 - index * 1_000,
    threadId: `00000000-0000-4000-8001-${index.toString(16).padStart(12, "0")}`,
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "completed", reason: "userCompleted", settled: false },
    ...overrides,
  });
  if (row.entryKind !== "thread") throw new Error("A sidebar thread fixture must be a thread.");
  return row;
}

export function sidebarKey(entry: WorkbenchThreadSidebarRow) {
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  return getWorkbenchHomeThreadKey(LOGICAL_PROJECT, entry) as string;
}

export function sidebarListing(entries: readonly WorkbenchThreadSidebarRow[], settledLimit = 50,
  { settled = true }: { settled?: boolean } = {}): WorkbenchThreadListing {
  const rows: WorkbenchLogicalThreadRow[] = entries.map(entry => ({
    logicalProjectId: LOGICAL_PROJECT, location: LOCATION, hostname: "local", rootPath: "/project", entry,
  }));
  const membership = projectWorkbenchThreadMembership(rows, PRESENTATION, { settledLimit });
  const listed = new Set(membership.members.map(member => member.homeKey));
  return {
    members: Object.fromEntries(membership.members.map(member => [member.key, member])),
    rows: rows.filter(row => listed.has(sidebarKey(row.entry))),
    placement: membership.placement,
    archivedCount: 0,
    status: { listed: true, loading: false, error: "", settled },
  };
}
