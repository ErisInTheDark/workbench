/*
 * Exports:
 * - projectLogicalProjects: build display identities from app-owned projects and daemon-qualified catalogs; this app's
 *   hidden folders move to `hiddenLocations`, folders a connected daemon stopped cataloguing drop out, and identities
 *   left without folders are not listed, so every downstream projection sees only live visible folders.
 * - isDaemonProject: whether a logical project is a daemon's own workspace, holding its chats.
 * - isDaemonOwnedProject: whether a logical project's folders are each daemon's own and can't be hidden.
 * - preferredLogicalLaunchLocation: choose a project's last used launch target without changing its combined view.
 * - preferredSelectedLaunchTarget: choose the newest accepted thread's available selected project and folder.
 * - preferredTaskLaunchTarget: the same choice skipping daemon projects, for new tasks.
 * - projectLogicalSummaries/LogicalProjectSummary: combine source-qualified thread summaries and the app's pinned rows without rewriting ids.
 * - projectLogicalGroups: combine daemon placement and app drafts into ordered cross-daemon project groups.
 * - projectLogicalThreadRows/projectLogicalThreadDisplayOrder/projectLogicalHomeDisplayOrder/projectLogicalPinnedDisplayOrder: retain sources and app-owned layouts.
 * - projectPresentationDraftRow: one listed presentation draft as a sidebar row; in-flight launches stand in for their thread.
 * - WorkbenchProjectedThreadRow/projectWorkspaceThreadMember/materializeWorkspaceThreadRow: rows as sidebar members and back.
 * - projectWorkbenchThreadMembership: members, combined home placement keys and saved folders for listed projects.
 */
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchLogicalProject, WorkbenchLogicalProjectSummary, WorkbenchLogicalThreadRow, WorkbenchProjectOption } from "workbench-shared/types";
import type { DaemonId, LogicalProjectId, ProjectId } from "workbench-shared/workbench/identity";
import type { WorkspaceProjectGroups } from "workbench-shared/workbench/workspace/workspace-observation";
import type { ProjectLocationReference, WorkbenchProjectLocationsPayload } from "workbench-shared/workbench/project/project-location";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import type {
  WorkbenchProjectThreadSummaries, WorkbenchProjectThreadSummaryCounts,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarRowSnapshot } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { WorkbenchDraftLaunchStage } from "workbench-shared/workbench/thread/thread-launch";
import {
  createDraftTitle, createWorkbenchPinnedThreadSummaryEntry, WorkbenchThreadDraftSchema, type DraftReferenceKind,
} from "workbench-shared/workbench/thread/thread-state";
import { getThreadSidebarGroup } from "workbench-shared/workbench/thread/thread-state";
import {
  compareThreadSidebarEntries, getWorkbenchThreadDisplayKey, getWorkbenchThreadDisplaySection,
  type WorkbenchThreadDisplayOrder,
} from "workbench-shared/workbench/thread/thread-display-order";
import { getWorkbenchThreadFolderKey } from "workbench-shared/workbench/thread/thread-display-order";
import { DraftIdSchema, FolderIdSchema } from "workbench-shared/workbench/identity";
import { getProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import {
  getWorkbenchHomeThreadKey, projectWorkbenchHomeThreadList, partitionSnoozedThreadItems,
  type WorkbenchHomeThreadDisplayItem, type WorkbenchHomeThreadDisplayOrder,
} from "workbench-shared/workbench/thread/home-thread-display-order";
import { sidebarRowKey, type WorkbenchThreadSidebarRow } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { ThreadSnooze } from "workbench-shared/workbench/thread/thread-snooze";
import ThreadPlacement from "workbench-shared/workbench/thread/thread-placement";
import type {
  WorkspaceThreadMember, WorkspaceThreadPlacementItem, WorkspaceThreadRows,
} from "workbench-shared/workbench/workspace/workspace-observation";

/** Each reference kind once, in first-seen order. */
function draftReferenceKinds(references: readonly { kind: DraftReferenceKind }[]) {
  return [...new Set(references.map(({ kind }) => kind))];
}

function projectDisplayLocations(project: WorkbenchLogicalProject) {
  return [
    ...project.locations.map(location => ({
      target: location.target, hostname: location.hostname, rootPath: location.rootPath,
      observedOnly: false,
    })),
    ...(project.observedLocations ?? []).map(location => ({
      target: { daemonId: location.daemonId, projectId: location.projectId },
      hostname: location.hostname, rootPath: location.rootPath, observedOnly: true,
    })),
  ];
}

export function projectLogicalHomeDisplayOrder(
  rows: readonly WorkbenchLogicalThreadRow[],
  presentation: PresentationSnapshot,
): WorkbenchHomeThreadDisplayOrder {
  const byThread = new Map<string, WorkbenchLogicalThreadRow>(rows.flatMap(row => row.entry.entryKind === "draft" ? [] : [[
    `${row.location.daemonId}/${row.location.projectId}/${row.entry.threadId}`, row,
  ] as const]));
  const byDraft = new Map<string, WorkbenchLogicalThreadRow>(rows.flatMap(row => row.entry.entryKind === "draft"
    ? [[row.entry.draft.draftId, row] as const] : []));
  const members = presentation.members.filter(member => member.scope === "home")
    .sort((left, right) => left.position - right.position)
    .flatMap(member => {
      const row = member.kind === "draft" ? byDraft.get(member.draftId ?? "")
        : member.thread ? byThread.get(
          `${member.thread.location.daemonId}/${member.thread.location.projectId}/${member.thread.threadId}`,
        ) : null;
      const section = row && getWorkbenchThreadDisplaySection(row.entry);
      return row && section ? [{ key: getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), section }] : [];
    });
  const order: WorkbenchHomeThreadDisplayOrder = {};
  for (const section of ["pinned", "snoozed", "settled"] as const) {
    const keys = members.filter(member => member.section === section).map(member => member.key);
    if (keys.length) order[section] = Object.fromEntries(keys.map((key, index) => [
      key, { above: keys.slice(0, index), below: keys.slice(index + 1) },
    ]));
  }
  return order;
}

export function projectLogicalPinnedDisplayOrder(
  rows: readonly WorkbenchLogicalThreadRow[],
  presentation: PresentationSnapshot,
): WorkbenchThreadDisplayOrder {
  const byThread = new Map<string, WorkbenchLogicalThreadRow>(rows.flatMap(row => row.entry.entryKind === "draft" ? [] : [[
    `${row.location.daemonId}/${row.location.projectId}/${row.entry.threadId}`, row,
  ] as const]));
  const byDraft = new Map<string, WorkbenchLogicalThreadRow>(rows.flatMap(row => row.entry.entryKind === "draft"
    ? [[row.entry.draft.draftId, row] as const] : []));
  const members = presentation.members.filter(member => member.scope === "pinned")
    .sort((left, right) => left.position - right.position)
    .flatMap(member => {
      const row = member.kind === "draft" ? byDraft.get(member.draftId ?? "")
        : member.thread ? byThread.get(
          `${member.thread.location.daemonId}/${member.thread.location.projectId}/${member.thread.threadId}`,
        ) : null;
      return row && getThreadSidebarGroup(row.entry) === "pinned" ? [{
        folderId: member.folderId,
        key: getProjectQualifiedThreadDisplayKey(row.logicalProjectId, getWorkbenchThreadDisplayKey(row.entry)),
      }] : [];
    });
  const folders = presentation.folders.filter(folder => folder.scope === "pinned").flatMap(folder => {
    const threadKeys = members.filter(member => member.folderId === folder.id).map(member => member.key);
    return threadKeys.length ? [{
      folderId: FolderIdSchema.parse(folder.id), section: "pinned" as const,
      title: folder.title, threadKeys,
    }] : [];
  });
  const keys = members.map(member => {
    const folder = folders.find(candidate => candidate.threadKeys.includes(member.key));
    return folder ? getWorkbenchThreadFolderKey(folder.folderId) : member.key;
  }).filter((key, index, all) => all.indexOf(key) === index);
  return {
    ...(folders.length ? { folders } : {}),
    ...(keys.length ? { pinned: Object.fromEntries(keys.map((key, index) => [
      key, { above: keys.slice(0, index), below: keys.slice(index + 1) },
    ])) } : {}),
  };
}

export function projectLogicalThreadDisplayOrder(
  logicalProjectId: LogicalProjectId,
  rows: readonly WorkbenchLogicalThreadRow[],
  presentation: PresentationSnapshot,
): WorkbenchThreadDisplayOrder {
  const candidates = rows.filter(row => row.logicalProjectId === logicalProjectId);
  const byThread = new Map<string, WorkbenchLogicalThreadRow>(candidates.flatMap(row => row.entry.entryKind === "draft" ? [] : [[
    `${row.location.daemonId}/${row.location.projectId}/${row.entry.threadId}`, row,
  ] as const]));
  const byDraft = new Map<string, WorkbenchLogicalThreadRow>(candidates.flatMap(row => row.entry.entryKind === "draft"
    ? [[row.entry.draft.draftId, row] as const] : []));
  const members = presentation.members
    .filter(member => member.scope === "project" && member.logicalProjectId === logicalProjectId)
    .sort((left, right) => left.position - right.position)
    .flatMap(member => {
      const row = member.kind === "draft" ? byDraft.get(member.draftId ?? "")
        : member.thread ? byThread.get(
          `${member.thread.location.daemonId}/${member.thread.location.projectId}/${member.thread.threadId}`,
        ) : null;
      const section = row && getWorkbenchThreadDisplaySection(row.entry);
      return row && section ? [{
        folderId: member.folderId, key: getWorkbenchThreadDisplayKey(row.entry), section,
      }] : [];
    });
  const folders: NonNullable<WorkbenchThreadDisplayOrder["folders"]> = [];
  for (const folder of presentation.folders.filter(folder =>
    folder.scope === "project" && folder.logicalProjectId === logicalProjectId)) {
    const owned = members.filter(member => member.folderId === folder.id);
    const section = owned[0]?.section;
    const threadKeys = owned.filter(member => member.section === section).map(member => member.key);
    if (section && threadKeys.length) folders.push({
      folderId: FolderIdSchema.parse(folder.id), section, title: folder.title, threadKeys,
    });
  }
  const order: WorkbenchThreadDisplayOrder = folders.length ? { folders } : {};
  for (const section of ["pinned", "snoozed", "settled"] as const) {
    const keys = members.filter(member => member.section === section).flatMap(member => {
      const folder = folders.find(folder => folder.threadKeys.includes(member.key));
      return [folder ? getWorkbenchThreadFolderKey(folder.folderId) : member.key];
    }).filter((key, index, all) => all.indexOf(key) === index);
    if (keys.length) order[section] = Object.fromEntries(keys.map((key, index) => [
      key, { above: keys.slice(0, index), below: keys.slice(index + 1) },
    ]));
  }
  return order;
}

export function projectLogicalThreadRows(
  projects: readonly WorkbenchLogicalProject[],
  sources: ReadonlyMap<DaemonId, { projects: readonly Pick<WorkbenchThreadSidebarRowSnapshot, "projectId" | "entries">[] }>,
  presentation: PresentationSnapshot,
  /** Draft ids whose launch the app is running right now, with that launch's stage. */
  inFlight: ReadonlyMap<string, WorkbenchDraftLaunchStage>,
): WorkbenchLogicalThreadRow[] {
  const listedDrafts = presentation.drafts.filter(draft => draft.phase === "unsent" || draft.phase === "submitting");
  const stage = (draft: PresentationSnapshot["drafts"][number]) =>
    draft.phase === "submitting" ? inFlight.get(draft.id) ?? null : null;
  const launching = (draft: PresentationSnapshot["drafts"][number]) => stage(draft) !== null;
  // A launching draft stands in for the thread its launch created until the launch is accepted.
  const launchingIds = new Set(listedDrafts.flatMap(draft => launching(draft) && draft.launchId ? [draft.launchId] : []));
  const placement = ThreadPlacement.from(presentation);
  const materialized = projects.flatMap(project => projectDisplayLocations(project).flatMap(location =>
    (sources.get(location.target.daemonId)?.projects.find(sidebar =>
      sidebar.projectId === location.target.projectId)?.entries ?? [])
      .filter(entry => entry.entryKind !== "draft" && !(entry.entryKind === "thread" && entry.launchId && launchingIds.has(entry.launchId)))
      .map(entry => ({
        logicalProjectId: project.id, location: location.target,
        hostname: location.hostname, rootPath: location.rootPath,
        entry: placement.apply(entry),
        ...(location.observedOnly ? { observedOnly: true } : {}),
      })),
  ));
  // A reservation no launch is running for is an orphan its launch owner resolves; until then it is a plain draft.
  const drafts = listedDrafts.map(draft => projectPresentationDraftRow(draft, projects, stage(draft)));
  return [...materialized, ...drafts].sort((left, right) => compareThreadSidebarEntries(left.entry, right.entry)
    || left.location.daemonId.localeCompare(right.location.daemonId)
    || left.location.projectId.localeCompare(right.location.projectId));
}

/** One listed presentation draft as a sidebar row in its logical project; a launching one stands in for its thread. */
export function projectPresentationDraftRow(
  draft: PresentationSnapshot["drafts"][number],
  projects: readonly Pick<WorkbenchLogicalProject, "id" | "locations">[],
  /** The stage of a launch the app is running for this draft, or null when none is. */
  launch: WorkbenchDraftLaunchStage | null,
): WorkbenchLogicalThreadRow {
  const location = projects.find(project => project.id === draft.logicalProjectId)?.locations.find(item =>
    item.target.daemonId === draft.target.daemonId && item.target.projectId === draft.target.projectId);
  const legacy = WorkbenchThreadDraftSchema.parse({
    attachments: draft.attachments.map(item => ({
      id: item.id,
      kind: item.kind ?? "image",
      url: item.kind === "projectFile" ? ""
        : `/api/workbench-presentation/drafts/${encodeURIComponent(draft.id)}/attachments/${encodeURIComponent(item.id)}`,
    })),
    clientUpdatedAt: draft.updatedAt, composerSettings: draft.selection.settings, createdAt: draft.updatedAt,
    draftId: draft.id, profileId: draft.selection.kind === "profile" ? draft.selection.profileId : null,
    projectId: draft.target.projectId, prompt: draft.prompt, updatedAt: draft.updatedAt,
    ...(draft.references?.length ? { referenceKinds: draftReferenceKinds(draft.references) } : {}),
    ...(launch ? { launching: true } : {}),
    ...(launch === "uploading" ? { uploading: true } : {}),
  });
  return {
    logicalProjectId: draft.logicalProjectId, location: draft.target,
    hostname: location?.hostname ?? draft.target.daemonId,
    rootPath: location?.rootPath ?? draft.target.projectId,
    entry: {
      activityAt: draft.updatedAt, title: createDraftTitle(draft.prompt),
      draft: legacy, entryKind: "draft", metadata: {
        archived: false, pinned: draft.pinned, snoozed: draft.snoozed,
      },
    },
  };
}

/** A projected row, including observed-only rows outside any logical project. */
export type WorkbenchProjectedThreadRow = Omit<WorkbenchLogicalThreadRow, "logicalProjectId"> & {
  logicalProjectId: LogicalProjectId | null;
};

/** A row's listing: location plus the basics shown before its summary lands. */
export function projectWorkspaceThreadMember(row: WorkbenchProjectedThreadRow): WorkspaceThreadMember {
  const { entry } = row;
  return {
    key: `${row.logicalProjectId ?? "observed"}/${row.location.daemonId}/${row.location.projectId}/${sidebarRowKey(entry)}`,
    homeKey: row.logicalProjectId ? getWorkbenchHomeThreadKey(row.logicalProjectId, entry) : null,
    logicalProjectId: row.logicalProjectId, location: row.location, hostname: row.hostname, rootPath: row.rootPath,
    ...(row.observedOnly ? { observedOnly: true } : {}),
    title: entry.title, activityAt: entry.activityAt,
    ref: entry.entryKind === "draft"
      ? {
        kind: "draft", draftId: entry.draft.draftId,
        ...(entry.draft.launching ? { launching: true } : {}), ...(entry.draft.uploading ? { uploading: true } : {}),
      }
      : { kind: "thread", threadId: entry.threadId, provider: entry.provider },
  };
}

/**
 * The sidebar for every listed logical project: members, the combined home list as placement keys, and the saved
 * folders context menus offer. Runs the same projections the browser used to run over full rows; orders stay here.
 */
export function projectWorkbenchThreadMembership(
  rows: readonly WorkbenchProjectedThreadRow[],
  presentation: PresentationSnapshot,
  /** A browser's settled page. Present, only placed threads are listed and subagents fold into their parent. */
  { settledLimit }: { settledLimit?: number } = {},
): Pick<WorkspaceThreadRows, "members" | "placement" | "folders"> {
  const logical = rows.filter((row): row is WorkbenchLogicalThreadRow => row.logicalProjectId !== null);
  const byProject = new Map<LogicalProjectId, WorkbenchLogicalThreadRow[]>();
  for (const row of logical) {
    const projectRows = byProject.get(row.logicalProjectId);
    if (projectRows) projectRows.push(row);
    else byProject.set(row.logicalProjectId, [row]);
  }
  const projectOrders = new Map([...byProject].map(([projectId, projectRows]) =>
    [projectId, projectLogicalThreadDisplayOrder(projectId, projectRows, presentation)] as const));
  const list = projectWorkbenchHomeThreadList({
    projects: [...byProject].map(([projectId, projectRows]) => ({
      projectId, entries: projectRows.map(row => row.entry), displayOrder: projectOrders.get(projectId),
    })),
  }, projectLogicalHomeDisplayOrder(logical, presentation));
  const item = (value: WorkbenchHomeThreadDisplayItem): WorkspaceThreadPlacementItem => value.itemKind === "folder"
    ? { kind: "folder", projectId: value.projectId, folder: value.folder, keys: value.threadKeys }
    : { kind: "thread", key: value.entry.threadKey };
  const snoozed = partitionSnoozedThreadItems(list.snoozedItems);
  const placement = {
    main: list.mainEntries.map(entry => entry.threadKey),
    archived: list.archivedEntries.map(entry => entry.threadKey),
    pinned: list.pinnedItems.map(item),
    snoozed: snoozed.snoozedItems.map(item),
    working: snoozed.workingEntries.map(entry => entry.threadKey),
    settled: list.settledItems.map(item),
  };
  return {
    ...(settledLimit === undefined
      ? { members: rows.map(projectWorkspaceThreadMember), placement }
      : listedMembership(rows, placement, settledLimit)),
    folders: {
      pinned: projectLogicalPinnedDisplayOrder(logical, presentation).folders ?? [],
      projects: Object.fromEntries([...projectOrders].map(([projectId, order]) => [projectId, order.folders ?? []])),
    },
  };
}

const placementKeys = (items: readonly WorkspaceThreadPlacementItem[]) =>
  items.flatMap(entry => entry.kind === "thread" ? [entry.key] : entry.keys);

/**
 * Only what the sidebar shows crosses to the browser: settled threads up to the page it asked for, and no subagent
 * rows. A parent carries its direct subagents' active claims instead, which its badge and tooltip read.
 */
function listedMembership(
  rows: readonly WorkbenchProjectedThreadRow[],
  placement: WorkspaceThreadRows["placement"],
  settledLimit: number,
): Pick<WorkspaceThreadRows, "members" | "placement"> {
  const settled: WorkspaceThreadPlacementItem[] = [];
  let shown = 0;
  for (const entry of placement.settled) {
    if (shown >= settledLimit) break;
    settled.push(entry);
    shown += placementKeys([entry]).length;
  }
  const listed = new Set([
    ...placement.main, ...placement.archived, ...(placement.working ?? []),
    ...placementKeys(placement.pinned), ...placementKeys(placement.snoozed), ...placementKeys(settled),
  ]);
  const members = rows.flatMap(row => {
    if (row.entry.entryKind === "subagent") return [];
    const member = projectWorkspaceThreadMember(row);
    if (member.homeKey !== null && !listed.has(member.homeKey)) return [];
    const claims = row.entry.entryKind === "thread" ? row.entry.subagentClaims : undefined;
    return [claims?.length ? { ...member, subagentClaims: claims } : member];
  });
  return {
    members,
    placement: { ...placement, settled, settledCount: placementKeys(placement.settled).length },
  };
}

/** A member as a sidebar row once its detail is known: the thread's summary row, or the draft's presentation row. */
export function materializeWorkspaceThreadRow(
  member: WorkspaceThreadMember,
  entry: WorkbenchThreadSidebarRow,
): WorkbenchProjectedThreadRow {
  return {
    logicalProjectId: member.logicalProjectId, location: member.location,
    hostname: member.hostname, rootPath: member.rootPath, entry,
    ...(member.observedOnly ? { observedOnly: true } : {}),
  };
}

export type LogicalProjectSummary = WorkbenchLogicalProjectSummary;

export function preferredLogicalLaunchLocation(
  project: WorkbenchLogicalProject,
  presentation: PresentationSnapshot,
): ProjectLocationReference | null {
  const available = (target: ProjectLocationReference) => project.locations.some(location =>
    location.project !== null
    && location.target.daemonId === target.daemonId && location.target.projectId === target.projectId);
  const latest = [
    ...(presentation.recentLaunches ?? []).filter(item => item.logicalProjectId === project.id
      && available(item.target)),
    ...presentation.defaults.filter(item => available(item.target)),
    ...presentation.drafts.filter(item => item.logicalProjectId === project.id
      && item.phase !== "deleted" && item.phase !== "importing"
      && available(item.target)),
  ]
    .sort((left, right) => right.revision - left.revision
      || left.target.daemonId.localeCompare(right.target.daemonId)
      || left.target.projectId.localeCompare(right.target.projectId))[0];
  return latest?.target ?? project.locations.find(location => location.project)?.target
    ?? project.locations[0]?.target ?? null;
}

export function preferredSelectedLaunchTarget(
  projects: readonly WorkbenchLogicalProject[],
  selectedProjectIds: readonly string[],
  presentation: Pick<PresentationSnapshot, "recentLaunches"> | null | undefined,
) {
  const selectedProjects = selectedProjectIds.flatMap(id => {
    const project = projects.find(candidate => candidate.id === id);
    return project ? [project] : [];
  });
  const selectedProjectsById = new Map(selectedProjects.map(project => [project.id, project]));
  const accepted = [...presentation?.recentLaunches ?? []]
    .sort((left, right) => right.revision - left.revision
      || left.target.daemonId.localeCompare(right.target.daemonId)
      || left.target.projectId.localeCompare(right.target.projectId));
  for (const launch of accepted) {
    const project = selectedProjectsById.get(launch.logicalProjectId);
    const location = project?.locations.find(item => item.project !== null
      && item.target.daemonId === launch.target.daemonId && item.target.projectId === launch.target.projectId);
    if (project && location) return { project, location: location.target };
  }
  for (const project of selectedProjects) {
    const location = project.locations.find(item => item.project)?.target;
    if (location) return { project, location };
  }
  return null;
}

/** Tasks never launch in daemon projects, which hold chats, so a recent chat cannot become the next task's target. */
export function preferredTaskLaunchTarget(
  projects: readonly WorkbenchLogicalProject[],
  selectedProjectIds: readonly string[],
  presentation: Pick<PresentationSnapshot, "recentLaunches"> | null | undefined,
) {
  return preferredSelectedLaunchTarget(projects.filter(project => !isDaemonProject(project.matchKey)), selectedProjectIds, presentation);
}

/**
 * Pinned rows come from the app's own watch on pinned threads, since daemons no longer know pins; `pinnedRows` must
 * already carry the app's placement.
 */
export function projectLogicalSummaries(
  projects: readonly WorkbenchLogicalProject[],
  sources: ReadonlyMap<DaemonId, WorkbenchProjectThreadSummaries>,
  presentation: Pick<PresentationSnapshot, "drafts" | "threadSnoozes">,
  pinnedRows: ReadonlyMap<string, { location: ProjectLocationReference; row: WorkbenchThreadSidebarRow }> = new Map(),
): Map<LogicalProjectId, LogicalProjectSummary> {
  const result = new Map<LogicalProjectId, LogicalProjectSummary>();
  const snoozes = ThreadSnooze.byThread(presentation.threadSnoozes);
  for (const project of projects) {
    const counts: WorkbenchProjectThreadSummaryCounts = {
      completed: 0, needsAttention: 0, needsAttentionActive: 0,
      proposedCommit: 0, stopped: 0, waiting: 0, working: 0,
    };
    const pinnedThreads: LogicalProjectSummary["pinnedThreads"] = [];
    const unsettledThreads: LogicalProjectSummary["unsettledThreads"] = [];
    let lastThreadUpdateAt: number | null = null;
    const locations = projectDisplayLocations(project);
    for (const { location, row } of pinnedRows.values()) {
      const entry = row.entryKind === "thread" ? createWorkbenchPinnedThreadSummaryEntry(row) : null;
      if (entry && locations.some(candidate => candidate.target.daemonId === location.daemonId
        && candidate.target.projectId === location.projectId)) pinnedThreads.push({ location, entry });
    }
    for (const location of locations) {
      const summary = sources.get(location.target.daemonId)?.projects.find(
        item => item.projectId === location.target.projectId,
      );
      if (!summary) continue;
      if (summary.lastThreadUpdateAt !== null) {
        lastThreadUpdateAt = Math.max(lastThreadUpdateAt ?? 0, summary.lastThreadUpdateAt);
      }
      // Snoozed threads only count while they need attention, and then never as active attention.
      for (const entry of summary.unsettledThreads) {
        const status = !snoozes.has(entry.threadId) ? entry.status
          : entry.status === "needsAttention" || entry.status === "needsAttentionActive" ? "needsAttention" : null;
        if (!status) continue;
        counts[status] = (counts[status] ?? 0) + 1;
        unsettledThreads.push({ location: location.target, entry: status === entry.status ? entry : { ...entry, status } });
      }
    }
    for (const draft of presentation.drafts) {
      if (draft.logicalProjectId !== project.id || draft.phase !== "unsent" || !draft.pinned || draft.snoozed
        || !project.locations.some(location => location.target.daemonId === draft.target.daemonId
          && location.target.projectId === draft.target.projectId)) continue;
      pinnedThreads.push({ location: draft.target, entry: {
        entryKind: "draft", draftId: DraftIdSchema.parse(draft.id), activityAt: draft.updatedAt,
        hasImages: draft.attachments.some(item => (item.kind ?? "image") === "image"),
        fileCount: draft.attachments.filter(item => item.kind === "file" || item.kind === "projectFile").length,
        title: createDraftTitle(draft.prompt),
        ...(draft.references?.length ? { referenceKinds: draftReferenceKinds(draft.references) } : {}),
        metadata: { archived: false, pinned: true, snoozed: false }, status: "draft",
      } });
    }
    pinnedThreads.sort((left, right) => right.entry.activityAt - left.entry.activityAt
      || left.location.daemonId.localeCompare(right.location.daemonId));
    unsettledThreads.sort((left, right) => right.entry.activityAt - left.entry.activityAt
      || left.location.daemonId.localeCompare(right.location.daemonId));
    result.set(project.id, { counts, lastThreadUpdateAt, pinnedThreads, unsettledThreads });
  }
  return result;
}

export function projectLogicalGroups(
  projects: readonly WorkbenchLogicalProject[],
  summaries: Readonly<Record<string, WorkbenchLogicalProjectSummary>>,
  placement: ReadonlyMap<DaemonId, ReadonlySet<ProjectId>>,
  presentation: Pick<PresentationSnapshot, "drafts">,
): WorkspaceProjectGroups {
  const orderedProjectIds = projects.map(project => project.id);
  const unsettledProjectIds = projects.flatMap(project =>
    summaries[project.id]?.unsettledThreads.length ? [project.id] : []);
  const unsettled = new Set(unsettledProjectIds);
  const unarchivedProjectIds = projects.flatMap(project => {
    // Each daemon's own project is a standing entry point, visible before it has any threads.
    if (isDaemonProject(project.matchKey)) return [project.id];
    const hasDaemonWork = projectDisplayLocations(project).some(location =>
      placement.get(location.target.daemonId)?.has(location.target.projectId));
    const hasAppDraft = presentation.drafts.some(draft =>
      draft.logicalProjectId === project.id && draft.phase === "unsent");
    return hasDaemonWork || hasAppDraft || unsettled.has(project.id) ? [project.id] : [];
  });
  return { orderedProjectIds, unsettledProjectIds, unarchivedProjectIds };
}

/** A daemon's own scratch workspace project, one per daemon. */
export function isDaemonProject(matchKey: string) {
  return matchKey.startsWith("daemon://");
}

/** Workbench Library and daemon projects hold each daemon's own Workbench folder; apps never hide them. */
export function isDaemonOwnedProject(matchKey: string) {
  return matchKey === "workbench-library" || isDaemonProject(matchKey);
}

export function projectLogicalProjects(
  presentation: PresentationSnapshot,
  catalogs: ReadonlyMap<DaemonId, readonly WorkbenchProjectOption[]>,
  observations: ReadonlyMap<DaemonId, {
    hostname: string;
    data: WorkbenchProjectLocationsPayload["data"];
  }> = new Map(),
): WorkbenchLogicalProject[] {
  const remotes = new Map<string, { path: string; parts: string[]; host: string }>();
  const suffixCounts = new Map<string, number>();
  for (const project of presentation.projects) {
    if (!project.matchKey.startsWith("remote://") || project.matchKey.startsWith("remote://file:")) continue;
    const address = project.matchKey.slice("remote://".length);
    const urlText = address.includes("://") ? address : `https://${address}`;
    if (!URL.canParse(urlText)) continue;
    const url = new URL(urlText);
    const remotePath = url.pathname.replace(/^\/+/u, "");
    if (!url.host || !remotePath) continue;
    const parts = remotePath.split("/").filter(Boolean);
    remotes.set(project.id, { path: remotePath, parts, host: url.host });
    for (let count = 1; count <= parts.length; count += 1) {
      const suffix = parts.slice(-count).join("/");
      suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
    }
  }
  const otherLabels = new Set(presentation.projects
    .filter(project => !remotes.has(project.id)).map(project => project.label));
  const localLabelCounts = new Map<string, number>();
  for (const project of presentation.projects.filter(item => !remotes.has(item.id))) {
    localLabelCounts.set(project.label, (localLabelCounts.get(project.label) ?? 0) + 1);
  }
  const hostLabels = new Map<string, number>();
  for (const remote of remotes.values()) {
    const label = `${remote.host}/${remote.path}`;
    hostLabels.set(label, (hostLabels.get(label) ?? 0) + 1);
  }
  const hostnames = new Map(presentation.daemons.map(daemon => [daemon.id, daemon.hostname]));
  const pathSuffixCounts = new Map<string, number>();
  const pathParts = (path: string) => {
    const parts = path.replace(/\\/gu, "/").split("/").filter(Boolean);
    const worktreeIndex = parts.findIndex((part, index) =>
      part === ".workbench" && parts[index + 1] === "worktrees" && index + 3 === parts.length);
    if (worktreeIndex >= 0) parts[parts.length - 1] = `+${parts[parts.length - 1]}`;
    return parts;
  };
  const displayLocationPath = (hostname: string, rootPath: string) => {
    const parts = pathParts(rootPath);
    const suffix = parts.map((_, index) => parts.slice(-(index + 1)).join("/"))
      .find(value => pathSuffixCounts.get(`${hostname.toLowerCase()}:/${value.toLowerCase()}`) === 1);
    return suffix ? `/${suffix}` : rootPath;
  };
  const catalogued = (target: ProjectLocationReference) => {
    const catalog = catalogs.get(target.daemonId);
    return catalog?.find(candidate => candidate.id === target.projectId) ?? null;
  };
  // A connected daemon no longer cataloguing a folder retired it; offline daemons keep their folders.
  const liveLocations = presentation.locations.filter(location =>
    !catalogs.has(location.target.daemonId) || catalogued(location.target));
  for (const location of liveLocations) {
    const hostname = hostnames.get(location.target.daemonId) ?? location.target.daemonId;
    const parts = pathParts(location.rootPath);
    for (let count = 1; count <= parts.length; count += 1) {
      const key = `${hostname.toLowerCase()}:/${parts.slice(-count).join("/").toLowerCase()}`;
      pathSuffixCounts.set(key, (pathSuffixCounts.get(key) ?? 0) + 1);
    }
  }
  const hiddenKeys = new Set((presentation.hiddenLocations ?? []).map(item =>
    `${item.logicalProjectId}/${item.target.daemonId}/${item.target.projectId}`));
  const hiddenByProject = new Map<string, NonNullable<WorkbenchLogicalProject["hiddenLocations"]>>();
  const hide = (logicalProjectId: string, location: NonNullable<WorkbenchLogicalProject["hiddenLocations"]>[number]) => {
    if (!hiddenKeys.has(`${logicalProjectId}/${location.daemonId}/${location.projectId}`)) return false;
    const entries = hiddenByProject.get(logicalProjectId) ?? [];
    entries.push(location);
    hiddenByProject.set(logicalProjectId, entries);
    return true;
  };
  const locations = new Map(presentation.projects.map(project => [project.id, [] as WorkbenchLogicalProject["locations"]]));
  for (const location of liveLocations) {
    const owner = locations.get(location.logicalProjectId);
    if (!owner) continue;
    const project = catalogued(location.target);
    const hostname = hostnames.get(location.target.daemonId) ?? location.target.daemonId;
    if (hide(location.logicalProjectId, {
      daemonId: location.target.daemonId, projectId: location.target.projectId, hostname, rootPath: location.rootPath,
    })) continue;
    owner.push({
      target: location.target,
      daemonId: location.target.daemonId,
      hostname,
      name: location.name,
      rootPath: location.rootPath,
      displayPath: displayLocationPath(hostname, location.rootPath),
      project,
    });
  }
  const observedByKey = new Map<string, NonNullable<WorkbenchLogicalProject["observedLocations"]>>();
  const registeredTargets = new Set(presentation.locations.map(location =>
    `${location.target.daemonId}/${location.target.projectId}`));
  for (const [daemonId, source] of observations) {
    for (const item of source.data) {
      if (registeredTargets.has(`${daemonId}/${item.project.id}`)) continue;
      const entries = observedByKey.get(item.identityKey) ?? [];
      entries.push({
        daemonId, projectId: item.project.id, hostname: source.hostname,
        rootPath: item.project.rootPath, project: item.project,
      });
      observedByKey.set(item.identityKey, entries);
    }
  }
  for (const entries of observedByKey.values()) {
    entries.sort((left, right) => left.hostname.localeCompare(right.hostname)
      || left.rootPath.localeCompare(right.rootPath)
      || left.daemonId.localeCompare(right.daemonId));
  }
  const listed = presentation.projects.flatMap((project): WorkbenchLogicalProject[] => {
    const remote = remotes.get(project.id);
    const withHost = remote ? `${remote.host}/${remote.path}` : "";
    const label = remote
      ? remote.parts.map((_, index) => remote.parts.slice(-(index + 1)).join("/"))
        .find(suffix => suffixCounts.get(suffix) === 1 && !otherLabels.has(suffix))
        ?? (hostLabels.get(withHost) === 1 && !otherLabels.has(withHost)
          ? withHost : project.matchKey.slice("remote://".length))
      : suffixCounts.has(project.label) || hostLabels.has(project.label)
        || (localLabelCounts.get(project.label) ?? 0) > 1
        ? project.matchKey : project.label;
    const projectLocations = (locations.get(project.id) ?? []).sort((left, right) =>
      left.hostname.localeCompare(right.hostname)
      || left.rootPath.localeCompare(right.rootPath)
      || left.daemonId.localeCompare(right.daemonId));
    const showDaemon = new Set(projectLocations.map(location => location.daemonId)).size > 1;
    // A daemon project's root is a hidden scratch folder; its host is its whole location.
    const daemonProject = isDaemonProject(project.matchKey);
    for (const location of projectLocations) {
      location.displayPath = daemonProject ? location.hostname
        : ProjectFolderAddress.displayPath(location.displayPath ?? location.rootPath, location.hostname, showDaemon);
    }
    const preferred = projectLocations.find(location => location.project) ?? projectLocations[0];
    const observed = (observedByKey.get(project.matchKey) ?? []).filter(location => !hide(project.id, {
      daemonId: location.daemonId, projectId: location.projectId, hostname: location.hostname, rootPath: location.rootPath,
    }));
    const hidden = hiddenByProject.get(project.id);
    // An identity whose folders all moved or retired has nothing left to show.
    if (!projectLocations.length && !observed.length && !hidden?.length) return [];
    return [{
      id: project.id,
      matchKey: project.matchKey,
      label,
      storedLabel: project.label,
      displayName: daemonProject ? project.label : remote?.parts.at(-1) ?? preferred?.name ?? project.label,
      displayPath: daemonProject ? null : preferred?.displayPath ?? null,
      locations: projectLocations,
      ...(observed.length ? { observedLocations: observed } : {}),
      ...(hidden?.length ? { hiddenLocations: hidden } : {}),
    }];
  });
  // A folder path only distinguishes projects that would otherwise read the same.
  const nameCounts = new Map<string, number>();
  for (const project of listed) {
    const name = project.displayName?.toLocaleLowerCase() ?? "";
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  return listed.map(project => (nameCounts.get(project.displayName?.toLocaleLowerCase() ?? "") ?? 0) > 1
    ? project : { ...project, displayPath: null });
}
