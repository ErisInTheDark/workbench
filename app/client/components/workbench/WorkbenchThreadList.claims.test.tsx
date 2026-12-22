/*
 * Exports:
 * - No production exports; rendered regression checks protect claim, draft and feedback status, settlement, priority ordering, and compatible sidebar drag and reference drop targets.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  WorkbenchLogicalProject, WorkbenchLogicalThreadRow, WorkbenchProjectOption,
} from "workbench-shared/types";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import { getWorkbenchHomeThreadKey } from "workbench-shared/workbench/thread/home-thread-display-order";
import { projectWorkbenchThreadMembership } from "workbench-shared/workbench/project/workbench-project-projection";
import WorkbenchClientStateController from "../../workbench/state/WorkbenchClientStateController";
import { writeGlobalWorkbenchSetting } from "../../workbench/state/workbench-settings";
import ThreadSidebarClient from "../../workbench/thread/ThreadSidebarClient";
import {
  WorkbenchThreadSidebarEntrySchema,
  type WorkbenchProjectThreadSidebars,
  type WorkbenchProjectThreadSummaries,
  type WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-state";
import ThreadStore, { EMPTY_THREAD_STORE_STATE, type ThreadStoreActions } from "../../workbench/thread/ThreadStore";
import WorkbenchClientStateProvider from "./WorkbenchClientStateProvider";
import { WorkbenchClientStateContext } from "./workbench-client-state-context";
import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import WorkbenchComposerDraftPresenceProvider from "./WorkbenchComposerDraftPresenceProvider";
import WorkbenchClientProvider from "./WorkbenchClientProvider";
import WorkbenchSidebarPreferencesProvider from "./WorkbenchSidebarPreferencesProvider";
import WorkbenchThreadList from "./WorkbenchThreadList";
import WorkbenchThreadListItem from "./WorkbenchThreadListItem";
import ThreadTooltipContent from "./WorkbenchThreadTooltipContent";
import WorkbenchContextMenuContext, { type WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import WorkbenchThreadStatusCounts from "./WorkbenchThreadStatusCounts";
import WorkbenchDragProvider from "./drag/WorkbenchDragProvider";
import WorkbenchDragController from "../../workbench/layout/WorkbenchDragController";
import type { WorkbenchDragPayload } from "../../workbench/layout/workbench-drag";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

const fixtureIdentityValues = {
  ProjectId: {
    "alpha": fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
    "beta": fixtureIdentitySchemas.ProjectIdSchema.parse("beta"),
    "other": fixtureIdentitySchemas.ProjectIdSchema.parse("other"),
    "project": fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  },
  WorkbenchThreadId: {
    "alpha-pinned": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("alpha-pinned"),
    "beta-pinned": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("beta-pinned"),
    "remote-pin": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("remote-pin"),
    "source": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("source"),
  },
  WorkbenchTurnId: {
    "turn-one": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-one"),
    "turn-remote": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-remote"),
  },
};

type ThreadEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread"; pendingQuestionnaire?: null }>;

function createThreadEntry({
  claimedPaths,
  proposalStatus = null,
  stashedPaths,
  threadId,
  title,
}: {
  claimedPaths?: string[];
  proposalStatus?: "committed" | "proposed" | null;
  stashedPaths?: string[];
  threadId: string;
  title: string;
}): ThreadEntry {
  const gitArc: ThreadEntry["gitArc"] = stashedPaths && !claimedPaths?.length ? {
    checkpointCommit: "a".repeat(40),
    claimedPaths: [],
    intentDescription: "Protect the focused sidebar presentation.",
    intentName: "sidebar claim",
    phase: "stashed",
    proposals: proposalStatus ? [{ proposalId: "proposal-one", status: proposalStatus }] : [],
    stashedPaths,
    updatedAt: "2026-08-20T00:00:00.000Z",
  } : claimedPaths ? {
    checkpointCommit: "a".repeat(40),
    claimedPaths,
    intentDescription: "Protect the focused sidebar presentation.",
    intentName: "sidebar claim",
    phase: claimedPaths.length ? "active" : "resolved",
    proposals: proposalStatus ? [{ proposalId: "proposal-one", status: proposalStatus }] : [],
    ...(stashedPaths?.length ? { stashedPaths } : {}),
    updatedAt: "2026-08-20T00:00:00.000Z",
  } as ThreadEntry["gitArc"] : undefined;
  return {
    activityAt: 1_723_456_789_000,
    entryKind: "thread",
    ...(gitArc ? { gitArc } : {}),
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { agent: { agentStatus: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["turn-one"] }, kind: "completed", reason: "agentCompleted", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title,
  };
}

type FolderSidebars = NonNullable<ComponentProps<typeof WorkbenchThreadList>["folderSidebars"]>;

function folderSidebars(sidebars: WorkbenchProjectThreadSidebars, homeDisplayOrder: FolderSidebars["homeDisplayOrder"] = {},
  current?: FolderSidebars["current"]): FolderSidebars {
  return { sidebars, homeDisplayOrder, homeDisplayOrderSupported: true, ...(current ? { current } : {}) };
}

function createActions(): ComponentProps<typeof WorkbenchThreadList>["actions"] {
  return {
    autoFocusFolderId: null,
    error: "",
    getThreadContextMenu: () => ({ id: "home-thread-menu", items: [], label: "Thread actions" }),
    getThreadContextMenuFor: () => null,
    getPendingThreadContextMenu: () => ({ id: "pending-thread-menu", items: [], label: "Thread actions" }),
    onAction: () => undefined,
    onActionFor: () => undefined,
    onAutoFocusFolderComplete: () => undefined,
    onHomeMove: () => undefined,
    onMove: () => undefined,
    onProjectFolderDrop: () => undefined,
    onRenameFolder: async (_folderId, title) => title,
    onSetPriority: () => undefined,
    onSnoozeUntil: () => undefined,
    onHomeFolder: () => undefined,
    onRenameHomeFolder: async (_folderId, title) => title,
    getHomeFolderContextMenu: folder => ({ id: `home-folder:${folder.folderId}`, items: [], label: "Folder actions" }),
    reportError: () => undefined,
  };
}

/** A drag provider whose controller reports `payload` as the drag in progress. */
function withActiveDrag(payload: WorkbenchDragPayload | null, list: ReactElement) {
  const controller = new WorkbenchDragController();
  if (payload) Object.assign(controller, { getActivitySnapshot: () => ({ active: true, label: "", payload }) });
  return createElement(WorkbenchDragProvider, { children: list, controller });
}

/** Rows here prove indicators render, so no status hides any by default. Memory writes apply synchronously. */
function showingEveryDetail(controller: WorkbenchClientStateController) {
  void writeGlobalWorkbenchSetting(controller, "threadDetailsHidden", []);
  return controller;
}

function renderThreads(
  entries: ThreadEntry[],
  activeDragPayload: WorkbenchDragPayload | null = null,
  displayOrder: FolderSidebars["homeDisplayOrder"] = {},
  options: {
    attachedDaemonId?: string;
    logicalThreads?: readonly WorkbenchLogicalThreadRow[];
    /** App state at a schema version that stores composer references. */
    referencesSupported?: boolean;
  } = {},
) {
  const clientState = showingEveryDetail(new WorkbenchClientStateController({ mode: "memory" }));
  if (options.referencesSupported) {
    const snapshot = { ...clientState.getSnapshot(), schemaVersion: appStateReleases.composerDraftReferences.version };
    Object.assign(clientState, { getSnapshot: () => snapshot });
  }
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const threadSidebar = new ThreadSidebarClient({ onChange: () => {}, remove: async () => {}, move: async () => {} });
  threadSidebar.acceptListing({
    members: {}, rows: options.logicalThreads ?? [], archivedCount: 0, status: { listed: true, loading: false, error: "", settled: true },
  });
  return renderToStaticMarkup(createElement(WorkbenchClientStateContext.Provider, { value: clientState }, createElement(
    WorkbenchSidebarPreferencesProvider,
    {
      children: createElement(
        WorkbenchClientProvider,
        {
          client: { controls: null, mounted: options.logicalThreads ? { threadSidebar, threadOwnerFor: () => null } as never : null },
          children: createElement(
            WorkbenchContextMenuContext.Provider,
            { value: { closeContextMenu: () => undefined, openContextMenu: () => undefined, refreshContextMenu: () => undefined } },
            withActiveDrag(activeDragPayload, createElement(WorkbenchThreadList, {
              actions: createActions(),
              attachedDaemonId: options.attachedDaemonId,
              canCreateThread: true,
              currentTarget: null,
              folderSidebars: folderSidebars(
                { projects: [{ projectId, entries, displayOrder, error: null, freshness: "fresh", revision: 1 }] },
                {}, { entries, displayOrder },
              ),
              getThreadHref: () => "/agent/thread/thread-one",
              onCreateThread: () => undefined,
              projectId,
              projects: [],
              selectedOwnerProjectId: projectId,
              selectedProjectIds: [projectId],
            })),
          ),
        },
      ),
      projectId,
    },
  )));
}

test("dragged references target writable threads other than their source", () => {
  const entry = createThreadEntry({ threadId: "feedback-target", title: "Feedback target" });
  const daemonId = fixtureIdentitySchemas.DaemonIdSchema.parse("00000000-0000-4000-8000-000000000111");
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const logicalProjectId = fixtureIdentitySchemas.LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000112");
  const payload: WorkbenchDragPayload = {
    reference: {
      kind: "feedback" as const, id: 7, daemonId, category: "bug" as const, title: "Stats action fails",
      author: "GPT-5.5 high", thread: "Fix stats", createdAt: 1_760_050_000_000, report: "The stats action fails.",
    },
    type: "reference",
  };
  const todo = (sourceThreadId: string): WorkbenchDragPayload => ({
    reference: { kind: "todo", id: 3, required: false, createdAt: 1_760_050_000_000, text: "Follow up" },
    sourceThreadId,
    type: "reference",
  });
  const row = (observedOnly: boolean): WorkbenchLogicalThreadRow => ({
    entry,
    hostname: "test",
    location: { daemonId, projectId },
    logicalProjectId,
    observedOnly,
    rootPath: "C:/repo",
  });
  const render = (observedOnly: boolean) => renderThreads([entry], payload, {}, {
    attachedDaemonId: daemonId,
    logicalThreads: [row(observedOnly)],
    referencesSupported: true,
  });

  const target = /data-thread-reference-drop-target="true"/u;
  assert.match(render(false), target);
  assert.doesNotMatch(render(true), target);
  // App state too old to store composer references cannot take feedback into a draft...
  const oldAppState = (drag: WorkbenchDragPayload) => renderThreads([entry], drag, {}, {
    attachedDaemonId: daemonId, logicalThreads: [row(false)],
  });
  assert.doesNotMatch(oldAppState(payload), target);
  // ...but a todo becomes the thread's own todo, which needs no draft storage; it is never offered back to its own thread.
  assert.match(oldAppState(todo("elsewhere")), target);
  assert.doesNotMatch(oldAppState(todo("feedback-target")), target);
});

function renderHomeThreads({
  activeDragPayload = null,
  displayOrder = {},
  projectThreadSidebars,
  projects,
  selectedProjectIds = projects.map(project => project.id),
}: {
  activeDragPayload?: WorkbenchDragPayload | null;
  displayOrder?: FolderSidebars["homeDisplayOrder"];
  projectThreadSidebars: WorkbenchProjectThreadSidebars;
  projects: WorkbenchProjectOption[];
  selectedProjectIds?: string[];
}) {
  const actions = createActions();
  return renderToStaticMarkup(createElement(
    WorkbenchSidebarPreferencesProvider,
    {
      children: createElement(WorkbenchClientProvider, {
        client: { controls: null, mounted: null },
        children: createElement(
        WorkbenchContextMenuContext.Provider,
        { value: { closeContextMenu: () => undefined, openContextMenu: () => undefined, refreshContextMenu: () => undefined } },
        withActiveDrag(activeDragPayload, createElement(WorkbenchThreadList, {
          actions,
          createTarget: { location: null, project: projects[0]! },
          folderSidebars: folderSidebars(projectThreadSidebars, displayOrder),
          currentTarget: null,
          onCreateThread: () => undefined,
          projects,
          selectedOwnerProjectId: "",
          selectedProjectIds,
        })),
        ),
      }),
      projectId: "",
    },
  ));
}

test("logical thread eyebrows use each thread's daemon-qualified location", () => {
  const desktop = fixtureIdentitySchemas.DaemonIdSchema.parse("00000000-0000-4000-8000-000000000101");
  const laptop = fixtureIdentitySchemas.DaemonIdSchema.parse("00000000-0000-4000-8000-000000000102");
  const logicalProjectId = fixtureIdentitySchemas.LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000103");
  const emptyProjectId = fixtureIdentitySchemas.LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000104");
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("workbench");
  const locations: WorkbenchLogicalProject["locations"] = [
    {
      target: { daemonId: laptop, projectId }, daemonId: laptop, hostname: "laptop",
      name: "workbench", rootPath: "/srv/wb", displayPath: "laptop:/wb", project: null,
    },
    {
      target: { daemonId: desktop, projectId }, daemonId: desktop, hostname: "desktop",
      name: "workbench", rootPath: "/home/wb", displayPath: "desktop:/wb", project: null,
    },
  ];
  const project: WorkbenchLogicalProject = {
    id: logicalProjectId, matchKey: "remote://example.test/workbench",
    label: "example/workbench", displayName: "workbench", displayPath: "laptop:/wb", locations,
  };
  const emptyProject: WorkbenchLogicalProject = {
    id: emptyProjectId, matchKey: "local://empty", label: "empty",
    displayName: "empty", displayPath: null, locations: [],
  };
  const rows: WorkbenchLogicalThreadRow[] = locations.map((location, index) => ({
    entry: createThreadEntry({
      threadId: index ? "desktop-thread" : "laptop-thread",
      title: index ? "Desktop thread" : "Laptop thread",
    }),
    hostname: location.hostname,
    location: location.target,
    logicalProjectId,
    rootPath: location.rootPath,
  }));
  const presentation: PresentationSnapshot = {
    revision: 1,
    daemons: [{ id: desktop, hostname: "desktop" }, { id: laptop, hostname: "laptop" }],
    projects: [
      { id: logicalProjectId, matchKey: project.matchKey, label: project.label },
      { id: emptyProjectId, matchKey: emptyProject.matchKey, label: emptyProject.label },
    ],
    locations: locations.map(location => ({
      target: location.target, logicalProjectId, identityKey: project.matchKey,
      name: location.name, rootPath: location.rootPath,
    })),
    defaults: [], drafts: [], folders: [], members: [], divergences: [], sourceMappings: [],
  };
  // The app server places logical rows; the list renders that placement.
  const membership = projectWorkbenchThreadMembership(rows, presentation);
  const threadSidebar = new ThreadSidebarClient({ onChange: () => {}, remove: async () => {}, move: async () => {} });
  threadSidebar.acceptListing({
    placement: membership.placement,
    members: Object.fromEntries(membership.members.flatMap(member => member.homeKey ? [[member.homeKey, member]] : [])),
    rows, archivedCount: 0, status: { listed: true, loading: false, error: "", settled: true },
  });
  const html = renderToStaticMarkup(createElement(
    WorkbenchSidebarPreferencesProvider,
    {
      children: createElement(WorkbenchClientProvider, {
        client: { controls: null, mounted: { threadSidebar, threadOwnerFor: () => null } as never },
        children: createElement(
          WorkbenchContextMenuContext.Provider,
          { value: { closeContextMenu: () => undefined, openContextMenu: () => undefined, refreshContextMenu: () => undefined } },
          createElement(WorkbenchDragProvider, null, createElement(WorkbenchThreadList, {
            actions: createActions(),
            currentTarget: null,
            logicalProjects: [project, emptyProject],
            onCreateThread: () => undefined,
            presentation,
            projects: [project, emptyProject],
            selectedOwnerProjectId: "",
            selectedProjectIds: [logicalProjectId, emptyProjectId],
          })),
        ),
      }),
      projectId: "",
    },
  ));
  const visibleText = html.replace(/<[^>]+>/gu, "");
  assert.match(visibleText, /workbenchlaptop:\/wbLaptop thread/u);
  assert.match(visibleText, /workbenchdesktop:\/wbDesktop thread/u);
});

function renderThreadItem(
  entry: ThreadEntry,
  contextMenu: WorkbenchContextMenuDefinition | null = null,
  project?: WorkbenchProjectOption,
  { showPinPriorityIcon = false }: { showPinPriorityIcon?: boolean } = {},
) {
  return renderToStaticMarkup(createElement(
    WorkbenchContextMenuContext.Provider,
    { value: { closeContextMenu: () => undefined, openContextMenu: () => undefined, refreshContextMenu: () => undefined } },
    createElement(WorkbenchThreadListItem, {
      contextMenu,
      entry,
      href: "/agent/thread/thread-one",
      ...(project ? { project } : {}),
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
      showActions: true,
      showPinPriorityIcon,
    }),
  ));
}

function renderThreadItemWithFacts(entry: WorkbenchThreadSidebarEntry, facts: { addressedFeedbackCount?: number }) {
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const summary = entry.entryKind === "draft" ? null : {
    projectId,
    summary: { facts, row: entry },
  };
  return renderToStaticMarkup(createElement(
    WorkbenchClientProvider,
    {
      client: {
        controls: null,
        mounted: {
          threadSidebar: null,
          threadSummaries: {
            get: () => summary,
            subscribe: () => () => undefined,
          },
        } as never,
      },
      children: createElement(
        WorkbenchContextMenuContext.Provider,
        { value: { closeContextMenu: () => undefined, openContextMenu: () => undefined, refreshContextMenu: () => undefined } },
        createElement(WorkbenchThreadListItem, {
          entry,
          href: "/agent/thread/thread-one",
          projectId,
        }),
      ),
    },
  ));
}

async function renderThreadItemWithComposerDraft(
  entry: ThreadEntry,
  value: { attachments: Array<{ id: string; url: string }>; text: string; updatedAt: number },
  rowProjectId = "project",
) {
  const controller = showingEveryDetail(new WorkbenchClientStateController({ mode: "memory" }));
  await controller.put({
    daemonRegistrationId: "memory",
    kind: "composerDraft",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    threadId: entry.threadId,
    value,
  });
  return renderToStaticMarkup(createElement(
    WorkbenchClientStateProvider,
    {
      children: createElement(
        WorkbenchComposerDraftPresenceProvider,
        {
          children: createElement(
            WorkbenchContextMenuContext.Provider,
            { value: { closeContextMenu: () => undefined, openContextMenu: () => undefined, refreshContextMenu: () => undefined } },
            createElement(WorkbenchThreadListItem, {
              entry,
              href: "/agent/thread/thread-one",
              projectId: fixtureIdentitySchemas.ProjectIdSchema.parse(rowProjectId),
            }),
          ),
        },
      ),
      controller,
    },
  ));
}

test("thread rows render counts only for active file claims", () => {
  const claimedHtml = renderThreads([createThreadEntry({
    claimedPaths: ["src/one.ts", "src/two.ts", "src/three.ts"],
    threadId: "claimed",
    title: "Claimed work",
  })]);
  assert.match(claimedHtml, /aria-label="Claimed work, Done, 3 claimed files,/u);
  assert.match(claimedHtml, /aria-label="3 claimed files"[^>]*data-role="thread-file-claim"/u);

  const unclaimedHtml = renderThreads([createThreadEntry({ threadId: "planned", title: "Planned work" })]);
  assert.doesNotMatch(unclaimedHtml, /data-role="thread-file-claim"|claimed files/u);
});

test("stashed arcs show the archive icon count and retained paths instead of live claims", () => {
  const html = renderThreads([createThreadEntry({
    stashedPaths: ["src/one.ts", "src/two.ts"],
    threadId: "stashed",
    title: "Stashed work",
  })]);
  assert.match(html, /aria-label="Stashed work, Done, 2 stashed files,/u);
  assert.match(html, /aria-label="2 stashed files"[^>]*data-role="thread-file-stash"/u);
  assert.doesNotMatch(html, /data-role="thread-file-claim"/u);

  const mixedHtml = renderThreads([createThreadEntry({
    claimedPaths: ["src/live-one.ts", "src/live-two.ts", "src/live-three.ts"],
    stashedPaths: ["src/saved-one.ts", "src/saved-two.ts"],
    threadId: "mixed",
    title: "Mixed work",
  })]);
  assert.match(mixedHtml, /aria-label="Mixed work, Done, 3 claimed files, 2 stashed files,/u);
  assert.match(mixedHtml, /aria-label="3 claimed files"[^>]*data-role="thread-file-claim"/u);
  assert.match(mixedHtml, /aria-label="2 stashed files"[^>]*data-role="thread-file-stash"/u);
});

test("thread tooltip hides stashed paths but keeps active claim links leased from the thread observation", () => {
  const projectId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const observed = createThreadEntry({ claimedPaths: ["src/one.ts"], stashedPaths: ["src/saved.ts"], threadId: "thread", title: "Thread" });
  const target = { kind: "provider" as const, harness: "codex" as const, threadId: observed.threadId };
  const store = new ThreadStore(projectId, target, publish => {
    publish({ summary: { ...EMPTY_THREAD_STORE_STATE.summary, status: "ready", entry: observed } });
    return { feed: "observed", actions: {} as ThreadStoreActions, acquire: () => () => {}, dispose: () => {} };
  });
  const props = {
    activityAt: Date.UTC(2026, 7, 20),
    claimCount: 1,
    claimsTarget: target,
    Icon: () => null,
    projectId,
    snoozed: false,
    status: "Completed",
    statusClassName: "",
    title: "Thread",
  };
  const render = (stashed: boolean) => renderToStaticMarkup(createElement(WorkbenchClientProvider, {
    client: { controls: null, mounted: { threadSidebar: null, threadOwnerFor: () => null, getThreadStore: () => store } as never },
    children: createElement(ThreadTooltipContent, { ...props, stashed }),
  }));
  assert.doesNotMatch(render(true), /data-project-file-relative-path=/u);
  const active = render(false);
  assert.match(active, /data-project-file-relative-path="src\/one.ts"/u);
  assert.doesNotMatch(active, /src\/saved.ts/u);
});

test("thread rows show non-empty composer drafts alongside Git work", async () => {
  const draftValue = { attachments: [], text: "send this later", updatedAt: 1 };
  const draftHtml = await renderThreadItemWithComposerDraft(
    createThreadEntry({ threadId: "drafted", title: "Drafted work" }),
    draftValue,
  );
  assert.match(draftHtml, /data-role="thread-composer-draft"/u);

  const attachmentHtml = await renderThreadItemWithComposerDraft(
    createThreadEntry({ threadId: "attached", title: "Attached work" }),
    { attachments: [{ id: "image-one", url: "data:image/png;base64,AA==" }], text: " ", updatedAt: 1 },
  );
  assert.match(attachmentHtml, /data-role="thread-composer-draft"/u);

  const emptyHtml = await renderThreadItemWithComposerDraft(
    createThreadEntry({ threadId: "empty", title: "Empty work" }),
    { attachments: [], text: " ", updatedAt: 1 },
  );
  assert.doesNotMatch(emptyHtml, /thread-composer-draft|unsent draft/u);

  const claimedHtml = await renderThreadItemWithComposerDraft(
    createThreadEntry({ claimedPaths: ["src/claimed.ts"], threadId: "claimed-draft", title: "Claimed draft" }),
    draftValue,
  );
  assert.match(claimedHtml, /data-role="thread-file-claim"/u);
  assert.match(claimedHtml, /data-role="thread-composer-draft"/u);

  const otherProjectHtml = await renderThreadItemWithComposerDraft(
    createThreadEntry({ threadId: "drafted", title: "Other project work" }),
    draftValue,
    "other-project",
  );
  assert.doesNotMatch(otherProjectHtml, /thread-composer-draft|unsent draft/u);
});

test("thread rows count stacked proposals and order every work indicator", async () => {
  const entry = createThreadEntry({
    claimedPaths: ["src/live-one.ts", "src/live-two.ts"],
    stashedPaths: ["src/saved.ts"],
    threadId: "stacked-proposals",
    title: "Stacked proposals",
  });
  const proposedIds = ["proposal-one", "proposal-two", "proposal-three"];
  const proposalIds = ["proposal-accepted", ...proposedIds];
  const withProposals: ThreadEntry = {
    ...entry,
    gitArc: {
      ...entry.gitArc!,
      proposals: proposalIds.map(proposalId => ({
        proposalId,
        status: proposalId === "proposal-accepted" ? "committed" as const : "proposed" as const,
      })),
      stackLayers: [{
        layerId: "layer-one",
        proposalIds,
        sealedAt: "2026-08-20T00:00:00.000Z",
        title: "Mixed proposals",
      }],
    },
  };
  const html = await renderThreadItemWithComposerDraft(
    withProposals,
    { attachments: [], text: "send this later", updatedAt: 1 },
  );
  const roles = ["thread-composer-draft", "thread-git-proposal", "thread-file-claim", "thread-file-stash"];
  const roleIndexes = roles.map(role => html.indexOf(`data-role="${role}"`));

  assert.equal(roleIndexes.every(index => index >= 0), true);
  assert.deepEqual(roleIndexes, [...roleIndexes].sort((left, right) => left - right));
  assert.match(html, /aria-label="3 proposals"[^>]*data-role="thread-git-proposal"/u);
  assert.match(html, /aria-label="Stacked proposals, Proposed commit, unsent draft, 3 proposals, 2 claimed files, 1 stashed file,/u);

  const compactHtml = renderThreadItem({
    ...withProposals,
    lifecycle: {
      kind: "completed",
      reason: "userCompleted",
      settled: true,
    },
  });
  assert.match(compactHtml, /aria-label="3 proposals"[^>]*data-role="thread-git-proposal"/u);
});

test("only completed parent thread rows show addressed feedback counts", () => {
  const completed = createThreadEntry({ threadId: "completed-feedback", title: "Completed feedback" });
  const working = {
    ...completed,
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("working-feedback"),
    lifecycle: {
      agent: { agentStatus: "working" as const, turnId: fixtureIdentityValues.WorkbenchTurnId["turn-one"] },
      kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const,
    },
  };
  const { metadata: _metadata, ...common } = completed;
  const subagent: WorkbenchThreadSidebarEntry = {
    ...common,
    entryKind: "subagent",
    createdAt: 1,
    cwd: "C:/workspace",
    directSubagentIndex: 0,
    name: "child",
    parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent"),
    pinned: false,
    profileId: "profile",
    profileName: "profile",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    updatedAt: 1,
  };

  assert.match(renderThreadItemWithFacts(completed, { addressedFeedbackCount: 3 }),
    /aria-label="3 addressed feedback reports"[^>]*data-role="thread-feedback"/u);
  assert.doesNotMatch(renderThreadItemWithFacts(working, { addressedFeedbackCount: 3 }), /data-role="thread-feedback"/u);
  assert.doesNotMatch(renderThreadItemWithFacts(subagent, { addressedFeedbackCount: 3 }), /data-role="thread-feedback"/u);
});

test("thread rows expose waiting as a neutral working-icon status", () => {
  const html = renderThreadItem({ ...createThreadEntry({ threadId: "waiting", title: "Waiting work" }), waitingFor: "other" });
  assert.match(html, /aria-label="Waiting work, Waiting,/u);
  assert.match(html, /data-thread-status-tone="waiting"/u);
  const snoozedAttention = renderThreadItem({
    ...createThreadEntry({ threadId: "waiting-attention", title: "Waiting attention" }),
    lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
    metadata: { archived: false, pinned: false, snoozed: true },
    waitingFor: "other",
  });
  assert.match(snoozedAttention, /data-thread-status-tone="waiting"/u);
});

test("thread rows project resolved Git arcs without treating them as live file claims", () => {
  const entry = createThreadEntry({ threadId: "resolved", title: "Resolved work" });
  const html = renderThreads([{ ...entry, gitArc: {
    checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "resolved",
    phase: "resolved", proposals: [{ proposalId: "proposal-one", status: "committed" }], updatedAt: "2026-08-20T00:00:00.000Z",
  } } as never]);
  assert.doesNotMatch(html, /claimed files/u);
  assert.doesNotMatch(html, /data-role="thread-git-proposal"|1 proposal/u);
  assert.match(html, /Done/u);
});

test("compact sidebar rows hide metadata only while a real action is available", () => {
  const entry = createThreadEntry({ threadId: "settled", title: "Settled work" });
  const html = renderThreadItem({
    ...entry,
    lifecycle: {
      agent: { agentStatus: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["turn-one"] },
      kind: "completed",
      reason: "agentCompleted",
      settled: true,
    },
  });
  assert.match(html, /aria-label="Restore"/u);
  assert.match(html, /group-hover\/thread-row:invisible/u);
});

test("thread state accepts phase-aware Git arc lifecycle state", () => {
  const entry = createThreadEntry({ threadId: "resolved-contract", title: "Resolved contract" });
  assert.equal(WorkbenchThreadSidebarEntrySchema.safeParse({
    ...entry,
    gitArc: {
      checkpointCommit: "a".repeat(40),
      claimedPaths: [],
      intentDescription: "",
      intentName: "resolved",
      phase: "resolved",
      proposals: [{ proposalId: "proposal-one", status: "committed" }],
      updatedAt: "2026-08-20T00:00:00.000Z",
    },
  }).success, true);
});

test("thread state projects inactive plan scope separately from live claims", () => {
  const entry = createThreadEntry({ threadId: "plan-contract", title: "Plan contract" });
  const parsed = WorkbenchThreadSidebarEntrySchema.safeParse({
    ...entry,
    gitArc: null,
    gitArcPlan: {
      checkpointCommit: "b".repeat(40),
      intentDescription: "Warn before activation.",
      intentName: "planned overlap",
      scopePaths: ["src/feature"],
      updatedAt: "2026-08-21T00:00:00.000Z",
    },
  });
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.success && parsed.data.entryKind === "thread" ? parsed.data.gitArc : undefined, null);
});

test("sidebar derives proposed status and live claim count from gitArc", () => {
  const entry = createThreadEntry({ threadId: "git-arc-sidebar", title: "Git arc sidebar" });
  const html = renderThreads([{ ...entry, gitArc: {
    checkpointCommit: "a".repeat(40), claimedPaths: ["src/one.ts", "src/two.ts"], intentDescription: "", intentName: "active",
    phase: "active", proposals: [{ proposalId: "proposal-one", status: "proposed" }], reloadScopes: ["server:mcp"], updatedAt: "2026-08-20T00:00:00.000Z",
  } } as never]);
  assert.match(html, /aria-label="Git arc sidebar, Proposed commit, 1 proposal, 2 claimed files,/u);
  assert.doesNotMatch(html, /3 claimed|runtime reload/u);
});

test("proposed commits replace the completed state", () => {
  const html = renderThreads([createThreadEntry({
    claimedPaths: ["src/one.ts", "src/two.ts"],
    proposalStatus: "proposed",
    threadId: "proposal",
    title: "Commit ready",
  })]);
  assert.match(html, /aria-label="Commit ready, Proposed commit, 1 proposal, 2 claimed files,/u);
});

test("hanging proposals without claims preserve presentation and expose settlement", () => {
  const html = renderThreadItem(createThreadEntry({
    claimedPaths: [],
    proposalStatus: "proposed",
    threadId: "proposal-only",
    title: "Commit still pending",
  }));
  assert.match(html, /Commit still pending, Proposed commit,/u);
  assert.match(html, /aria-label="Settle"/u);
});

test("live lifecycle presentation outranks a hanging proposed commit", () => {
  const proposed = createThreadEntry({
    claimedPaths: ["src/one.ts", "src/two.ts"],
    proposalStatus: "proposed",
    threadId: "proposal",
    title: "Commit ready",
  });
  const cases = [
    {
      entry: { ...proposed, lifecycle: { agent: { agentStatus: "working" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-two") }, kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const } },
      label: "Working",
    },
    {
      entry: { ...proposed, lifecycle: { kind: "needsAttention" as const, reason: "pendingInput" as const, requestKey: "questionnaire:one", settled: false as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-two") } },
      label: "Needs attention",
    },
    {
      entry: { ...proposed, lifecycle: { kind: "stopped" as const, reason: "userMarkedStopped" as const, settled: false as const } },
      label: "Stopped",
    },
  ];

  for (const { entry, label } of cases) {
    const html = renderThreads([entry]);
    assert.match(html, new RegExp(`aria-label="Commit ready, ${label}, 1 proposal, 2 claimed files,`, "u"));
    assert.doesNotMatch(html, /Proposed commit/u);
  }
});

test("thread rows expose explicit context-menu access", () => {
  const entry = createThreadEntry({ threadId: "menu", title: "Menu work" });
  const html = renderThreadItem(entry, {
    id: "thread:menu",
    items: [{ id: "open", label: "Open", onSelect: () => undefined }],
    label: "Thread actions for Menu work",
  });
  assert.match(html, /aria-label="More actions for Menu work"/u);
});

test("selected project pins stay in its thread list and other projects do not leak into combined pins", () => {
  const localPinned = {
    ...createThreadEntry({ threadId: "local-pin", title: "Local pin" }),
    lifecycle: { agent: { agentStatus: "working" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-local") }, kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const },
    metadata: { archived: false as const, pinned: true, snoozed: false },
  };
  const remotePinned = {
    ...createThreadEntry({ threadId: "remote-pin", title: "Remote pin" }),
    metadata: { archived: false as const, pinned: true, snoozed: false },
  };
  const projects: WorkbenchProjectOption[] = [{
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), kind: "git", lastCommitTimeMs: null, name: "Workbench", relativePath: "web/workbench",
    rootPath: "C:/git/web/workbench", roots: [{ id: "workbench", isPrimary: true, name: "workbench", relativePath: "web/workbench", rootPath: "C:/git/web/workbench" }],
  }, {
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("other"), kind: "git", lastCommitTimeMs: null, name: "Other", relativePath: "web/other",
    rootPath: "C:/git/web/other", roots: [{ id: "other", isPrimary: true, name: "other", relativePath: "web/other", rootPath: "C:/git/web/other" }],
  }];
  const projectThreadSidebars: WorkbenchProjectThreadSidebars = {
    projects: [
      { displayOrder: {}, entries: [localPinned], error: "", freshness: "fresh",
        projectId: fixtureIdentityValues.ProjectId["project"], revision: 1 },
      { displayOrder: {}, entries: [remotePinned], error: "", freshness: "fresh",
        projectId: fixtureIdentityValues.ProjectId["other"], revision: 1 },
    ],
  };
  const single = renderThreads([localPinned]);
  assert.match(single, /Local pin/u);
  assert.match(single, /data-role="thread-priority-icon" data-thread-priority="pinned"/u);
  const selected = renderHomeThreads({
    projectThreadSidebars, projects, selectedProjectIds: ["project"],
  });
  assert.match(selected, /Local pin/u);
  assert.doesNotMatch(selected, /Remote pin/u);
  const both = renderHomeThreads({ projectThreadSidebars, projects });
  assert.match(both, /Local pin/u);
  assert.match(both, /Remote pin/u);
});

test("project thread drag exposes group outcomes and folder targets only in folder-capable priorities", () => {
  const needsAttention = { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const };
  const pinned = {
    ...createThreadEntry({ threadId: "pinned-target", title: "Pinned target" }),
    lifecycle: needsAttention,
    metadata: { archived: false as const, pinned: true, snoozed: false },
  };
  const ungroupedPinned = {
    ...createThreadEntry({ threadId: "ungrouped-pinned-target", title: "Ungrouped pinned target" }),
    lifecycle: needsAttention,
    metadata: { archived: false as const, pinned: true, snoozed: false },
  };
  const main = {
    ...createThreadEntry({ threadId: "main-target", title: "Main target" }),
    lifecycle: needsAttention,
  };
  const snoozed = {
    ...createThreadEntry({ threadId: "snoozed-target", title: "Snoozed target" }),
    lifecycle: needsAttention,
    metadata: { archived: false as const, pinned: false, snoozed: true },
  };
  const html = renderThreads([pinned, ungroupedPinned, main, snoozed], {
    canWait: true,
    ownerProjectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    priorities: ["pinned", "main", "snoozed"],
    projectSourceKey: fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("thread:source"),
    section: "main",
    sourceKey: "thread:source",
    target: { kind: "provider", threadId: fixtureIdentityValues.WorkbenchThreadId["source"] },
    type: "thread-row",
  }, {
    folders: [{
      folderId: fixtureIdentitySchemas.FolderIdSchema.parse("00000000-0000-4000-8000-000000000202"),
      section: "pinned",
      threadKeys: ["thread:pinned-target"],
      title: "Pinned folder",
    }],
  });

  assert.match(html, /Pinned folder/u);
  assert.match(html, /data-thread-insertion-target="pinned"/u);
  assert.match(html, /data-thread-insertion-target="snoozed"/u);
  assert.doesNotMatch(html, /data-thread-priority-drop-target="main"/u);
  assert.doesNotMatch(html, /data-thread-priority-drop-target="pinned"/u);
  assert.match(html, /data-thread-priority-drop-target="snoozed"/u);
  assert.equal((html.match(/data-thread-drag-target="folder"/gu) ?? []).length, 3);
  assert.equal((html.match(/data-thread-drag-target="folder"[^>]*data-thread-drag-target-scope="folder"/gu) ?? []).length, 1);
  assert.equal((html.match(/data-thread-drag-target="dependent-snooze"/gu) ?? []).length, 3);
});

test("only home thread rows show pin while snooze keeps priority", () => {
  const pinnedEntry = {
    ...createThreadEntry({ threadId: "pinned", title: "Pinned" }),
    metadata: { archived: false as const, pinned: true, snoozed: false },
  };
  const projectPinnedHtml = renderThreadItem(pinnedEntry);
  const homePinnedHtml = renderThreadItem(pinnedEntry, null, undefined, { showPinPriorityIcon: true });
  const pinnedAndSnoozedHtml = renderThreadItem({
    ...createThreadEntry({ threadId: "pinned-snoozed", title: "Pinned and snoozed" }),
    metadata: { archived: false, pinned: true, snoozed: true },
  }, null, undefined, { showPinPriorityIcon: true });
  const ordinaryHtml = renderThreadItem(createThreadEntry({ threadId: "ordinary", title: "Ordinary" }));

  assert.doesNotMatch(projectPinnedHtml, /data-role="thread-priority-icon"/u);
  assert.match(homePinnedHtml, /data-role="thread-priority-icon" data-thread-priority="pinned"/u);
  assert.match(pinnedAndSnoozedHtml, /data-role="thread-priority-icon" data-thread-priority="snoozed"/u);
  assert.doesNotMatch(pinnedAndSnoozedHtml, /data-thread-priority="pinned"/u);
  assert.doesNotMatch(ordinaryHtml, /data-role="thread-priority-icon"/u);
});

test("a settled thread keeps its stored pin for restoring but shows no pin", () => {
  const html = renderThreadItem({
    ...createThreadEntry({ threadId: "settled-pinned", title: "Settled pinned" }),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: true, snoozed: false },
  }, null, undefined, { showPinPriorityIcon: true });

  assert.match(html, /aria-label="Restore"/u);
  assert.doesNotMatch(html, /data-thread-priority="pinned"/u);
  assert.doesNotMatch(html, /, pinned,/u);
});

test("home renders one combined priority list with project-owned folders and foreign drag blocking", () => {
  const projects: WorkbenchProjectOption[] = [{
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"), kind: "git", lastCommitTimeMs: null, name: "Alpha", relativePath: "web/alpha",
    rootPath: "C:/git/web/alpha", roots: [{ id: "alpha", isPrimary: true, name: "alpha", relativePath: "web/alpha", rootPath: "C:/git/web/alpha" }],
  }, {
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("beta"), kind: "git", lastCommitTimeMs: null, name: "Beta", relativePath: "web/beta",
    rootPath: "C:/git/web/beta", roots: [{ id: "beta", isPrimary: true, name: "beta", relativePath: "web/beta", rootPath: "C:/git/web/beta" }],
  }];
  const alphaPinned = { ...createThreadEntry({ threadId: "alpha-pinned", title: "Alpha pinned" }), metadata: { archived: false as const, pinned: true, snoozed: false } };
  const alphaMain = {
    ...createThreadEntry({ threadId: "alpha-main", title: "Alpha main" }),
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const },
  };
  const alphaSettled = {
    ...createThreadEntry({ threadId: "alpha-settled", title: "Alpha settled" }),
    lifecycle: { kind: "completed" as const, reason: "providerInactive" as const, settled: true as const },
  };
  const betaPinned = { ...createThreadEntry({ threadId: "beta-pinned", title: "Beta pinned" }), metadata: { archived: false as const, pinned: true, snoozed: false } };
  const betaSnoozed = {
    ...createThreadEntry({ threadId: "beta-snoozed", title: "Beta snoozed" }),
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const },
    metadata: { archived: false as const, pinned: false, snoozed: true },
  };
  const folderId = fixtureIdentitySchemas.FolderIdSchema.parse("00000000-0000-4000-8000-000000000303");
  const projectThreadSidebars: WorkbenchProjectThreadSidebars = {
    projects: [{
      displayOrder: { folders: [{ folderId, section: "pinned", threadKeys: ["thread:alpha-pinned"], title: "Alpha folder" }] },
      entries: [alphaPinned, alphaMain, alphaSettled],
      error: null,
      freshness: "fresh",
      projectId: fixtureIdentityValues.ProjectId["alpha"],
      revision: 1,
    }, {
      displayOrder: {},
      entries: [betaPinned, betaSnoozed],
      error: null,
      freshness: "fresh",
      projectId: fixtureIdentityValues.ProjectId["beta"],
      revision: 1,
    }],
  };
  const html = renderHomeThreads({
    activeDragPayload: {
      canWait: true,
      ownerProjectId: fixtureIdentitySchemas.ProjectIdSchema.parse("beta"),
      priorities: ["pinned", "main", "snoozed"],
      projectSourceKey: fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("thread:beta-pinned"),
      section: "pinned",
      sourceKey: "beta/codex%3Abeta-pinned",
      target: { kind: "provider", threadId: fixtureIdentityValues.WorkbenchThreadId["beta-pinned"] },
      type: "home-thread-row",
    },
    projectThreadSidebars,
    projects,
  });
  const alphaFolderIndex = html.indexOf("Alpha folder");
  const betaPinnedIndex = html.indexOf("Beta pinned");
  const mainIndex = html.indexOf("Alpha main");
  const snoozedIndex = html.indexOf("Beta snoozed");
  const settledIndex = html.indexOf("Settled threads");
  assert.equal(alphaFolderIndex >= 0, true);
  assert.equal(betaPinnedIndex >= 0, true);
  assert.equal(mainIndex > alphaFolderIndex && mainIndex > betaPinnedIndex, true);
  assert.equal(snoozedIndex > mainIndex, true);
  assert.equal(settledIndex > snoozedIndex, true);
  assert.doesNotMatch(html, /Pinned threads/u);
  assert.match(html, /data-role="thread-priority-icon" data-thread-priority="pinned"/u);
  assert.match(html, /Alpha[\s\S]*?web\/alpha[\s\S]*?Alpha folder/u);
  assert.match(html, /href="\/@\/\*~\/thread\/beta\/beta-pinned[?"]/u);
  assert.match(html, /data-thread-priority-drop-target="main"/u);
  assert.match(html, /data-thread-insertion-target="pinned"/u);
  assert.match(html, /data-thread-insertion-target="snoozed"/u);
  assert.doesNotMatch(html, /data-thread-priority-drop-target="pinned"/u);
  assert.match(html, /data-thread-priority-drop-target="snoozed"/u);
  assert.equal((html.match(/data-thread-drag-target="folder"/gu) ?? []).length, 1);
  assert.doesNotMatch(html, /data-thread-drag-target="folder"[^>]*data-thread-drag-target-scope="folder"/u);
  assert.equal((html.match(/data-thread-drag-target="dependent-snooze"/gu) ?? []).length, 2);
  assert.match(html, /data-thread-drag-target="dependent-snooze" data-thread-drag-target-project="alpha"/u);
  assert.match(html, /data-thread-drag-target="dependent-snooze" data-thread-drag-target-project="beta"/u);
});

test("only snoozed working threads appear beneath the working disclosure", () => {
  const working = {
    ...createThreadEntry({ threadId: "working-snoozed", title: "Background work" }),
    lifecycle: { kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const,
      agent: { agentStatus: "completed" as const } },
    metadata: { archived: false as const, pinned: false, snoozed: true },
  };
  const sleeping = {
    ...createThreadEntry({ threadId: "sleeping-idle", title: "Sleeping idle" }),
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const },
    metadata: { archived: false as const, pinned: false, snoozed: true },
  };
  const html = renderThreads([working, sleeping]);
  const workingHeading = html.indexOf("Working threads");
  const snoozedHeading = html.indexOf("Snoozed threads");
  assert.ok(workingHeading >= 0 && snoozedHeading > workingHeading);
  assert.ok(html.indexOf("Background work", workingHeading) < snoozedHeading);
  assert.ok(html.indexOf("Sleeping idle", snoozedHeading) > snoozedHeading);
  assert.equal(renderThreads([sleeping]).includes("Working threads"), false);
  assert.equal(renderThreads([{ ...working, metadata: { ...working.metadata, snoozed: false } }]).includes("Working threads"), false);
});

test("snoozed threads hide behind their disclosure by default in project and home lists", () => {
  const snoozed = {
    ...createThreadEntry({ threadId: "snoozed-hidden", title: "Snoozed hidden" }),
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const },
    metadata: { archived: false as const, pinned: false, snoozed: true },
  };
  const projects: WorkbenchProjectOption[] = [{
    id: fixtureIdentitySchemas.ProjectIdSchema.parse("beta"), kind: "git", lastCommitTimeMs: null, name: "Beta", relativePath: "web/beta",
    rootPath: "C:/git/web/beta", roots: [{ id: "beta", isPrimary: true, name: "beta", relativePath: "web/beta", rootPath: "C:/git/web/beta" }],
  }];
  for (const html of [
    renderThreads([createThreadEntry({ threadId: "main-hidden", title: "Main hidden" }), snoozed]),
    renderHomeThreads({
      projectThreadSidebars: {
        projects: [{
          displayOrder: {},
          entries: [snoozed],
          error: null,
          freshness: "fresh",
          projectId: fixtureIdentityValues.ProjectId["beta"],
          revision: 1,
        }],
      },
      projects,
    }),
  ]) {
    const summaryAt = html.indexOf("Snoozed threads");
    const rowAt = html.indexOf("Snoozed hidden");
    assert.equal(summaryAt >= 0 && rowAt > summaryAt, true, "snoozed rows render inside their disclosure");
    const detailsAt = html.lastIndexOf("<details", summaryAt);
    assert.equal(detailsAt >= 0, true);
    assert.doesNotMatch(html.slice(detailsAt, summaryAt), /\sopen(?:\s|>)/u);
  }
});

test("other-project status subtraction removes pins and clamps mixed-version underflow", () => {
  assert.deepEqual(WorkbenchThreadStatusCounts.subtractCounts(
    { completed: 1, needsAttention: 0, needsAttentionActive: 0, proposedCommit: 0, stopped: 0, waiting: 1, working: 1 },
    { completed: 2, needsAttention: 0, needsAttentionActive: 0, proposedCommit: 0, stopped: 0, waiting: 1, working: 1 },
  ), {
    completed: 0,
    needsAttention: 0,
    needsAttentionActive: 0,
    proposedCommit: 0,
    stopped: 0,
    waiting: 0,
    working: 0,
  });
});
