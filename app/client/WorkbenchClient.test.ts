/* No production exports. Protect independent local-folder rendering, draft-preserving registration and applied launch identity. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExplorerSnapshot, WorkbenchLogicalThreadRow, WorkbenchProjectOption } from "workbench-shared/types";
import type { WorkspaceProjectReference, WorkspaceProjects } from "workbench-shared/workbench/workspace/workspace-observation";
import type { PresentationDraftInput, PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import { projectWorkbenchThreadMembership } from "workbench-shared/workbench/project/workbench-project-projection";
import { DaemonIdSchema, DraftIdSchema, LogicalProjectIdSchema, ProjectIdSchema, ProjectIdentityKeySchema, WorkbenchThreadIdSchema, type LogicalProjectId, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { createHomeRoute, createLogicalExistingThreadRoute, createLogicalProjectRoute, createLogicalThreadRoute, createProjectSelectionRoute, createSettingsRoute, withProjectSelection, type WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { createWorkspaceClientFixture } from "./workbench/app/workspace-client-fixture";
import WorkbenchClientStateController from "./workbench/state/WorkbenchClientStateController";
import { WorkbenchClient } from "./WorkbenchClient";

const daemonId = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
const blockedId = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002");
const logicalId = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
const project: WorkbenchProjectOption = {
  id: ProjectIdSchema.parse("local://C:/git/app/bak"), kind: "git", name: "bak",
  rootPath: "C:/git/app/bak", relativePath: "bak", lastCommitTimeMs: null,
  roots: [{ id: "root", isPrimary: true, name: "bak", rootPath: "C:/git/app/bak", relativePath: "" }],
};
const location = { daemonId, projectId: project.id };
const noLayout = {
  revision: 0, daemons: [], projects: [], locations: [], defaults: [], drafts: [],
  members: [], divergences: [], sourceMappings: [],
} as unknown as PresentationSnapshot;
type ObservedSocket = Awaited<ReturnType<ReturnType<typeof createWorkspaceClientFixture>["open"]>>;
async function providePresentation(socket: ObservedSocket, data: PresentationSnapshot = noLayout) {
  const presentation = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "presentation");
  await socket.observation(presentation, { kind: "presentation", phase: "current", failure: null, data });
}
type RowSelection = WorkspaceProjectReference[] | null;
/**
 * Rows observe once, then retarget that subscription as the selection changes. Resolves the observe request
 * (where values publish) once a row selection after `after` matches `accept`.
 */
async function rowsRequest(socket: ObservedSocket, after: number, accept: (projects: RowSelection) => boolean) {
  const selected = (query: { kind: string; projects?: RowSelection }) => query.kind === "projectThreads" && accept(query.projects ?? null);
  const asked = await Promise.race([
    socket.request("workspace/observe", after, request => selected(request.params.query)),
    socket.request("workspace/retarget", after, request => "query" in request.params && selected(request.params.query)),
  ]);
  if (!("query" in asked.params)) throw new Error("Row selections retarget with a whole query.");
  const observed = socket.sent.findLast(request => request.method === "workspace/observe"
    && request.params.subscriptionId === asked.params.subscriptionId);
  assert.ok(observed?.method === "workspace/observe");
  return { observed, asked, query: asked.params.query };
}
async function openProjectHome(client: ReturnType<typeof WorkbenchClient>, route: WorkbenchRoute) {
  const result = await client.navigation.applyRoute(route);
  assert.equal(result.ok, true);
  assert.ok(result.canonicalRoute);
  return client.navigation.applyRoute(result.canonicalRoute);
}
/** The app server's membership for these rows, as the browser receives it. */
const membership = (rows: WorkbenchLogicalThreadRow[]) => ({ ...projectWorkbenchThreadMembership(rows, noLayout), projects: [] });
const memberTitles = (client: ReturnType<typeof WorkbenchClient>) =>
  Object.values(client.threadSidebar.getListing?.().members ?? {}).map(member => member.title);
function facts(registered: boolean): WorkspaceProjects {
  return {
    projects: registered ? [{
      id: logicalId, label: "bak", matchKey: "local://C:/git/app/bak",
      locations: [{ target: location, daemonId, hostname: "local", name: "bak",
        rootPath: project.rootPath, project }],
    }] : [],
    observedProjects: registered ? [] : [{
      identityKey: ProjectIdentityKeySchema.parse("local://C:/git/app/bak"),
      locations: [{ location, hostname: "local", project }], registrationFailure: null,
    }],
    summaries: {}, navigation: [],
    sources: [
      { daemonId, hostname: "local", connection: "current", generation: 1, failure: null },
      { daemonId: blockedId, hostname: "blocked", connection: "connecting", generation: 0, failure: null },
    ],
    catalogues: [
      { daemonId, phase: "current", failure: null },
      { daemonId: blockedId, phase: "pending", failure: null },
    ],
  };
}

test("default and empty project list routes do not invent a browsed folder", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  for (const selected of [null, []] as const) {
    const result = await client.navigation.applyRoute(createProjectSelectionRoute(selected));
    assert.equal(result.ok, true);
    assert.equal(result.canonicalRoute, undefined);
    assert.deepEqual(client.navigation.getSnapshot().route.selectedProjectIds, selected);
  }
  assert.equal(socket.sent.some(item => item.method === "workspace/observe"
    && item.params.query.kind === "projectTree"), false);
});

test("file routes do not wait for sidebar metadata or narrow the selected projects", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const second = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000004");
  const route: WorkbenchRoute = {
    ...createProjectSelectionRoute([logicalId, second]), view: "file", filePath: "notes.md",
    fileTabs: [{ filePath: "notes.md", folderAddress: ["elsewhere"] }], fileTabIndex: 0,
  };
  assert.equal((await client.navigation.applyRoute(route)).ok, true);
  assert.deepEqual(client.navigation.getSnapshot().route.selectedProjectIds, [logicalId, second]);
  assert.equal(socket.sent.some(item => item.method === "workspace/observe"
    && item.params.query.kind === "projectTree"), false);
});

test("project home opens at the preferred folder and keeps a transient draft identity when its project changes", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const secondId = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000004");
  const secondProject = {
    ...project,
    id: ProjectIdSchema.parse("local://C:/git/app/other"),
    name: "other",
    relativePath: "other",
    rootPath: "C:/git/app/other",
  };
  const latestProject = {
    ...secondProject,
    id: ProjectIdSchema.parse("local://C:/git/app/other-worktree"),
    relativePath: "other-worktree",
    rootPath: "C:/git/app/other-worktree",
  };
  const secondLocation = { daemonId, projectId: secondProject.id };
  const latestLocation = { daemonId, projectId: latestProject.id };
  const data = facts(true);
  data.projects.push({
    id: secondId, label: "other", matchKey: "local://C:/git/app/other",
    locations: [
      { target: secondLocation, daemonId, hostname: "local", name: "other",
        rootPath: secondProject.rootPath, project: secondProject },
      { target: latestLocation, daemonId, hostname: "local", name: "other-worktree",
        rootPath: latestProject.rootPath, project: latestProject },
    ],
  });
  const projects = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data });
  const presentation = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "presentation");
  await socket.observation(presentation, { kind: "presentation", phase: "current", failure: null, data: {
    revision: 3,
    daemons: [{ id: daemonId, hostname: "local" }],
    projects: [
      { id: logicalId, matchKey: "local://C:/git/app/bak", label: "bak" },
      { id: secondId, matchKey: "local://C:/git/app/other", label: "other" },
    ],
    locations: [
      { target: location, logicalProjectId: logicalId, identityKey: "local://C:/git/app/bak",
        name: "bak", rootPath: project.rootPath },
      { target: secondLocation, logicalProjectId: secondId, identityKey: "local://C:/git/app/other",
        name: "other", rootPath: secondProject.rootPath },
      { target: latestLocation, logicalProjectId: secondId, identityKey: "local://C:/git/app/other",
        name: "other-worktree", rootPath: latestProject.rootPath },
    ],
    defaults: [], members: [], divergences: [], sourceMappings: [],
    drafts: [],
    recentLaunches: [{
      logicalProjectId: secondId,
      target: latestLocation,
      revision: 3,
    }],
  } });

  const selected = [logicalId, secondId];
  const result = await client.navigation.applyRoute(createProjectSelectionRoute(selected));
  assert.equal(result.ok, true);
  assert.deepEqual(result.canonicalRoute?.selectedProjectIds, selected);
  assert.equal(result.canonicalRoute?.threadTarget?.kind, "new");
  assert.equal(result.canonicalRoute?.logical?.threadOwnerProjectId, secondId);
  assert.deepEqual(result.canonicalRoute?.logical?.location, latestLocation);

  assert.ok(result.canonicalRoute);
  assert.equal((await client.navigation.applyRoute(result.canonicalRoute)).ok, true);
  const draft = client.threadRuntime.getSnapshot().currentThread;
  assert.ok(draft?.isDraft);
  assert.deepEqual(client.draftLocationFor(draft.id), latestLocation);

  const moved = createLogicalThreadRoute(logicalId, logicalId, location, { kind: "new" });
  assert.equal((await client.navigation.applyRoute(moved)).ok, true);
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, draft.id);
  assert.deepEqual(client.draftLocationFor(draft.id), location);
  assert.equal(client.presentationClient.draft(draft.id), null);
});

/** A second logical project, "other", with one folder on the fixture daemon. */
function withOtherProject(data: ReturnType<typeof facts>) {
  const otherId = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000004");
  const otherProject = {
    ...project, id: ProjectIdSchema.parse("local://C:/git/app/other"), name: "other", relativePath: "other", rootPath: "C:/git/app/other",
  };
  const otherLocation = { daemonId, projectId: otherProject.id };
  data.projects.push({
    id: otherId, label: "other", matchKey: "local://C:/git/app/other",
    locations: [{ target: otherLocation, daemonId, hostname: "local", name: "other", rootPath: otherProject.rootPath, project: otherProject }],
  });
  return { otherId, otherLocation };
}

test("placing a new task moves it before any route names the folder, keeping its identity", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const { otherId, otherLocation } = withOtherProject(data);
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data });
  await providePresentation(socket);
  assert.equal((await client.navigation.applyRoute(createLogicalThreadRoute(logicalId, logicalId, location, { kind: "new" }))).ok, true);
  const draft = client.threadRuntime.getSnapshot().currentThread;
  assert.ok(draft?.isDraft);

  await assert.rejects(client.controls.placeDraft(DraftIdSchema.parse(draft.id), logicalId, otherLocation), /does not belong/u);
  const placed = await client.controls.placeDraft(DraftIdSchema.parse(draft.id), otherId, null);
  assert.deepEqual(placed, { location: otherLocation, saved: false });
  assert.deepEqual(client.draftLocationFor(draft.id), otherLocation, "saves made before the route lands go to the new folder");
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, draft.id);

  assert.equal((await client.navigation.applyRoute(createLogicalThreadRoute(null, otherId, otherLocation, { kind: "new" }))).ok, true);
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, draft.id, "the route finds the draft already placed");
  assert.deepEqual(client.draftLocationFor(draft.id), otherLocation);
});

test("placing a durable draft sends only presentation input fields", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const { otherId: destinationLogicalId, otherLocation: destination } = withOtherProject(data);
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data });
  const draftId = DraftIdSchema.parse("40000000-0000-4000-8000-000000000002");
  const stored = {
    id: draftId,
    logicalProjectId: logicalId,
    target: location,
    prompt: "project switch browser validation",
    references: [],
    selection: { kind: "custom" as const, settings: {
      agentPath: null,
      harness: "codex" as const,
      model: "model",
      reasoningEffort: null,
      serviceTier: null,
      contextWindowTokens: null,
    } },
    updatedAt: 3,
    revision: 3,
    phase: "unsent" as const,
    pinned: false,
    snoozed: false,
    launchId: null,
    acceptedThreadId: null,
    attachments: [],
  };
  await providePresentation(socket, { ...noLayout, revision: 3, drafts: [stored] });
  const writes: PresentationDraftInput[] = [];
  context.mock.method(client.presentationClient, "putDraft", async (draft: PresentationDraftInput) => {
    writes.push(draft);
    return noLayout;
  });
  assert.deepEqual(await client.controls.placeDraft(draftId, destinationLogicalId, destination), { location: destination, saved: true });

  assert.equal(writes.length, 1);
  const { updatedAt, ...input } = writes[0]!;
  assert.equal(typeof updatedAt, "number");
  assert.deepEqual(input, {
    id: draftId,
    logicalProjectId: destinationLogicalId,
    target: destination,
    prompt: stored.prompt,
    references: [],
    selection: stored.selection,
  });
});

test("settings keeps zero, one or many selected logical projects without browsing a physical folder", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  for (const selected of [[], [logicalId], [logicalId, "another-project"]]) {
    const route = withProjectSelection(createSettingsRoute(""), selected);
    assert.equal((await client.navigation.applyRoute(route)).ok, true);
    assert.deepEqual(client.navigation.getSnapshot().route.selectedProjectIds, selected);
  }
  assert.equal(socket.sent.some(item => item.method === "workspace/observe"
    && item.params.query.kind === "projectTree"), false);
});

test("multi-project git follows the url folder and can change or clear it without narrowing projects", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const snapshots: ExplorerSnapshot[] = [];
  const client = WorkbenchClient({ workspace: fixture.workspace,
    onExplorerStateChange: snapshot => snapshots.push(snapshot) });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const secondId = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000004");
  const secondLocation = { daemonId: blockedId, projectId: ProjectIdSchema.parse("local://C:/git/app/other") };
  const data = facts(true);
  data.projects.push({
    id: secondId, label: "other", matchKey: "local://C:/git/app/other",
    locations: [{ target: secondLocation, daemonId: blockedId, hostname: "other", name: "other",
      rootPath: "C:/git/app/other", project: { ...project, id: secondLocation.projectId,
        name: "other", relativePath: "other", rootPath: "C:/git/app/other" } }],
  });
  const projects = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data });
  const route = { ...createProjectSelectionRoute([logicalId, secondId]), view: "git" as const };
  for (const [folderAddress, expected] of [
    [["bak"], location], [["other"], secondLocation], [null, null], [["bak"], location],
  ] as const) {
    const addressed = { ...route, folderAddress: folderAddress ? [...folderAddress] : null };
    assert.equal((await client.navigation.applyRoute(client.projectNavigator.resolveRoute(addressed))).ok, true);
    await Promise.resolve();
    assert.deepEqual(snapshots.at(-1)?.browseLocation, expected);
    assert.deepEqual(client.navigation.getSnapshot().route.selectedProjectIds, [logicalId, secondId]);
    assert.equal(client.navigation.getSnapshot().error, null);
  }
  const trees = socket.sent.filter(item => item.method === "workspace/observe"
    && item.params.query.kind === "projectTree");
  assert.deepEqual(trees.map(item => item.method === "workspace/observe"
    && item.params.query.kind === "projectTree" ? item.params.query.location : null),
  [location, secondLocation, location]);
});

test("default and empty project selections can open Git without inventing a folder", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const snapshots: ExplorerSnapshot[] = [];
  const client = WorkbenchClient({ workspace: fixture.workspace,
    onExplorerStateChange: snapshot => snapshots.push(snapshot) });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  for (const selected of [null, []]) {
    const route = { ...createProjectSelectionRoute(selected), view: "git" as const };
    assert.equal((await client.navigation.applyRoute(route)).ok, true);
    await Promise.resolve();
    assert.equal(snapshots.at(-1)?.browseLocation, null);
  }
  const homeFolderGit = { ...createProjectSelectionRoute(null), view: "git" as const, folderAddress: ["bak"] };
  assert.equal((await client.navigation.applyRoute(homeFolderGit)).ok, true);
  await Promise.resolve();
  assert.deepEqual(snapshots.at(-1)?.browseLocation, location);
  assert.equal(client.navigation.getSnapshot().route.selectedProjectIds, null);
});

test("mounted project navigation keeps its identity while project facts change", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const navigator = client.projectNavigator;
  const route = createLogicalProjectRoute(logicalId);
  assert.equal(navigator.href(route), undefined);

  const query = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  assert.equal(client.projectNavigator, navigator);
  assert.equal(navigator.href(route), "/bak/@/");

  const renamed = facts(true);
  renamed.projects[0] = { ...renamed.projects[0]!, matchKey: "remote://github.com/team/renamed",
    locations: [] };
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data: renamed }, 2);
  assert.equal(client.projectNavigator, navigator);
  assert.equal(navigator.href(route), "/renamed/@/");
});

test("project row selections retarget one subscription without blanking or refetching visible threads", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const secondId = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000004");
  const secondLocation = { daemonId, projectId: ProjectIdSchema.parse("local://C:/git/app/other") };
  const data = facts(true);
  data.projects.push({
    ...data.projects[0]!, id: secondId, label: "other", matchKey: "local://C:/git/app/other",
    locations: [{ ...data.projects[0]!.locations[0]!, target: secondLocation,
      name: "other", rootPath: "C:/git/app/other",
      project: { ...project, id: secondLocation.projectId, name: "other",
        relativePath: "other", rootPath: "C:/git/app/other" } }],
  });
  const projects = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data });
  await providePresentation(socket);

  assert.equal((await openProjectHome(client, createLogicalProjectRoute(logicalId))).ok, true);
  const { observed: rows } = await rowsRequest(socket, 0, projects => projects?.length === 1);
  const firstRow = {
    logicalProjectId: logicalId, location, hostname: "local", rootPath: project.rootPath,
    entry: {
      entryKind: "thread" as const, title: "first", activityAt: 1,
      provider: "codex" as const, threadId: WorkbenchThreadIdSchema.parse("first"),
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false },
    },
  } satisfies WorkbenchLogicalThreadRow;
  await socket.observation(rows, { kind: "projectThreads", phase: "current", failure: null,
    data: membership([firstRow]) });
  await Promise.resolve();
  assert.deepEqual(memberTitles(client), ["first"]);

  const beforeAdd = socket.sent.length;
  const select = async (ids: LogicalProjectId[], revision: number, payload: Parameters<typeof socket.observation>[1]) => {
    const offset = socket.sent.length;
    const route = createLogicalProjectRoute(logicalId);
    assert.equal((await client.navigation.applyRoute(ids.length > 1 ? withProjectSelection(route, ids) : route)).ok, true);
    const { asked } = await rowsRequest(socket, offset, projects => projects?.length === ids.length);
    assert.equal(asked.method, "workspace/retarget", "a selection change retargets the held rows");
    assert.equal(asked.params.subscriptionId, rows.params.subscriptionId);
    await socket.observation(rows, payload, revision);
    await Promise.resolve();
  };
  // The app keeps rows it already holds while the added project loads.
  await select([logicalId, secondId], 2, { kind: "projectThreads", phase: "stale", failure: null, data: membership([firstRow]) });
  assert.deepEqual(memberTitles(client), ["first"]);
  const secondRow = {
    ...firstRow, logicalProjectId: secondId, location: secondLocation, rootPath: "C:/git/app/other",
    entry: { ...firstRow.entry, title: "second",
      provider: "codex" as const, threadId: WorkbenchThreadIdSchema.parse("second") },
  } satisfies WorkbenchLogicalThreadRow;
  await socket.observation(rows, { kind: "projectThreads", phase: "current", failure: null,
    data: membership([firstRow, secondRow]) }, 3);
  await Promise.resolve();
  assert.deepEqual(memberTitles(client), ["first", "second"]);
  await select([logicalId], 4, { kind: "projectThreads", phase: "current", failure: null, data: membership([firstRow]) });
  assert.deepEqual(memberTitles(client), ["first"]);
  assert.equal(socket.sent.slice(beforeAdd).some(item => item.method === "workspace/release"
    || item.method === "workspace/observe" && item.params.query.kind === "projectThreads"), false,
  "no selection change throws held rows away to fetch them again");

  await socket.observation(rows, { kind: "projectThreads", phase: "failed", failure: "project rows unavailable",
    data: membership([]) }, 5);
  await Promise.resolve();
  assert.deepEqual(memberTitles(client), []);
  assert.match(client.threadSidebar.getListing?.().status.error ?? "", /project rows unavailable/);
  assert.deepEqual(warnings, []);
});

test("the default project list keeps row demand on every project while composing or browsing a folder", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  const offset = socket.sent.length;
  const draft = createLogicalThreadRoute(null, logicalId, location, { kind: "new" });
  for (const route of [draft, { ...draft, folderAddress: ["bak"] }, { ...createHomeRoute(), folderAddress: ["bak"] }]) {
    await client.navigation.applyRoute(route);
  }
  const scoped = socket.sent.slice(offset).flatMap(item =>
    (item.method === "workspace/observe" || item.method === "workspace/retarget") && "query" in item.params
      && item.params.query.kind === "projectThreads" && item.params.query.projects !== null ? [item.params.query] : []);
  assert.deepEqual(scoped, []);
});

test("an older app broadens row demand only when project groups are unavailable", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  await providePresentation(socket);
  assert.equal((await openProjectHome(client, createLogicalProjectRoute(logicalId))).ok, true);
  await rowsRequest(socket, 0, projects => projects?.length === 1);
  const groups = await socket.request("workspace/observe", 0,
    request => request.params.query.kind === "projectGroups");
  const offset = socket.sent.length;
  socket.fail(groups, "Unknown query kind");
  const { query: fallback } = await rowsRequest(socket, offset, projects => projects === null);
  assert.ok(fallback.kind === "projectThreads");
  assert.equal(fallback.projects, null);
  assert.ok(warnings.some(message => message.includes("Workspace query failed")));
});

test("a no-remote folder opens a draft while another source and unrelated app queries remain pending", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = socket.sent.find(item => item.method === "workspace/observe" && item.params.query.kind === "projects");
  assert.ok(query?.method === "workspace/observe");
  await socket.observation(query, { kind: "projects", phase: "stale", failure: null, data: facts(true) });
  const route = createLogicalThreadRoute(null, logicalId, location, { kind: "new" });
  assert.equal((await client.navigation.applyRoute(route)).ok, true);
  assert.equal(client.navigation.getSnapshot().route.logical?.projectId, null);
  const draft = client.threadRuntime.getSnapshot().currentThread;
  assert.ok(draft?.isDraft);
  assert.equal(draft.cwd, project.rootPath);
  assert.deepEqual(client.draftLocationFor(draft.id), location);
  assert.equal(client.navigation.getSnapshot().error, null);
  const tree = socket.sent.find(item => item.method === "workspace/observe" && item.params.query.kind === "projectTree");
  assert.ok(tree?.method === "workspace/observe");
  assert.deepEqual(tree.params.query, { kind: "projectTree", location });

  const reading = client.controls.listModels("codex");
  const models = await socket.request("workspace/command", 0, request => request.params.method === "models/list"
    && request.params.params?.provider === "codex");
  socket.reply(models, { data: [] });
  await reading;
  const next = facts(true);
  next.sources[0]!.generation++;
  const offset = socket.sent.length;
  await socket.observation(query, { kind: "projects", phase: "stale", failure: null, data: next }, 2);
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, draft.id);
  const refreshed = client.controls.listModels("codex");
  const reloaded = await socket.request("workspace/command", offset, request => request.params.method === "models/list"
    && request.params.params?.provider === "codex");
  socket.reply(reloaded, { data: [] });
  await refreshed;
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, draft.id);
});

test("new-thread views warm opencode on their own daemon before provider selection", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  assert.equal((await client.navigation.applyRoute(createLogicalThreadRoute(logicalId, logicalId, location, { kind: "new" }))).ok, true);
  const warming = await socket.request("workspace/command", 0, request => request.params.method === "models/list"
    && request.params.params?.provider === "opencode");
  assert.deepEqual(warming.params.scope, { kind: "installation", daemonId });
  socket.event({ kind: "threadEvent", notification: { method: "models/updated", params: {} }, harness: "opencode", daemonId });
  socket.reply(warming, { data: [] });
  await Promise.resolve();
  assert.equal(warnings.some(message => message.includes("warm OpenCode models")), false);
  const beforeReconnect = socket.sent.length;
  const reconnected = facts(true);
  reconnected.sources[0]!.generation++;
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: reconnected }, 2);
  const warmingAgain = await socket.request("workspace/command", beforeReconnect,
    request => request.params.method === "models/list" && request.params.params?.provider === "opencode");
  assert.deepEqual(warmingAgain.params.scope, { kind: "installation", daemonId });
  socket.reply(warmingAgain, { data: [] });
});

test("observed unsettled opencode threads warm their source but settled and codex rows do not", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  await providePresentation(socket);
  const home = await client.navigation.applyRoute(createLogicalProjectRoute(logicalId));
  assert.equal(home.ok, true);
  assert.ok(home.canonicalRoute);
  const { observed: rows } = await rowsRequest(socket, 0, projects => projects?.length === 1);
  const base = {
    logicalProjectId: logicalId, location, hostname: "local", rootPath: project.rootPath,
    entry: {
      entryKind: "thread" as const, title: "thread", activityAt: 1,
      provider: "codex" as const, threadId: WorkbenchThreadIdSchema.parse("thread"),
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false },
    },
  } satisfies WorkbenchLogicalThreadRow;
  await socket.observation(rows, { kind: "projectThreads", phase: "current", failure: null,
    data: membership([base, { ...base, entry: { ...base.entry,
      provider: "opencode", threadId: WorkbenchThreadIdSchema.parse("settled"),
      lifecycle: { kind: "completed", reason: "providerInactive", settled: true } } }]) });
  await Promise.resolve();
  assert.equal(socket.sent.some(request => request.method === "workspace/command"
    && request.params.method === "models/list" && request.params.params?.provider === "opencode"), false);
  await socket.observation(rows, { kind: "projectThreads", phase: "current", failure: null,
    data: membership([{ ...base, entry: { ...base.entry,
      provider: "opencode", threadId: WorkbenchThreadIdSchema.parse("unsettled") } }]) }, 2);
  const warming = await socket.request("workspace/command", 0, request => request.params.method === "models/list"
    && request.params.params?.provider === "opencode");
  assert.deepEqual(warming.params.scope, { kind: "installation", daemonId });
  socket.reply(warming, { data: [] });
});

test("a registered offline folder can open a draft without claiming live explorer metadata", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  data.projects[0]!.locations[0]!.project = null;
  data.sources[0]!.connection = "connecting";
  data.catalogues[0]!.phase = "pending";
  await socket.observation(query, { kind: "projects", phase: "stale", failure: null, data });
  const result = await client.navigation.applyRoute(createLogicalThreadRoute(logicalId, logicalId, location, { kind: "new" }));
  assert.equal(result.ok, true);
  const draft = client.threadRuntime.getSnapshot().currentThread;
  assert.ok(draft?.isDraft);
  assert.equal(draft.cwd, project.rootPath);
  assert.deepEqual(client.draftLocationFor(draft.id), location);
  assert.equal(client.draftContextFor(draft.id)?.daemonId, daemonId);
  assert.deepEqual(client.draftContextFor(draft.id)?.project.roots, []);
  const tree = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projectTree");
  assert.deepEqual(tree.params.query, { kind: "projectTree", location });
});

const browsedProjectIds = (socket: ObservedSocket) => socket.sent.flatMap(item =>
  item.method === "workspace/observe" && item.params.query.kind === "projectTree" ? [item.params.query.location.projectId] : []);

test("a multi-folder project browses its own folder, never a sibling worktree", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const other = { daemonId, projectId: ProjectIdSchema.parse("other-folder") };
  data.projects[0]!.locations[0]!.displayPath = "workbench";
  data.projects[0]!.locations.push({
    target: other, daemonId, hostname: "local", name: "convex-lab",
    rootPath: "C:/git/web/workbench/.workbench/worktrees/convex-lab",
    displayPath: "+convex-lab", project: { ...project, id: other.projectId, name: "convex-lab" },
  });
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data });
  await providePresentation(socket);

  assert.equal((await openProjectHome(client, createLogicalProjectRoute(logicalId))).ok, true);
  assert.deepEqual(new Set(browsedProjectIds(socket)), new Set([location.projectId]),
    "An omitted folder address implies the project's own folder, never a sibling worktree");

  assert.equal((await openProjectHome(client, createLogicalProjectRoute(logicalId, location))).ok, true);
  assert.ok(browsedProjectIds(socket).includes(location.projectId));
});

test("a preferred draft destination does not become a multi-folder browse selection", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  data.projects[0]!.locations.push({
    target: { daemonId, projectId: ProjectIdSchema.parse("other-folder") },
    daemonId, hostname: "local", name: "convex-lab",
    rootPath: "C:/git/web/workbench/.workbench/worktrees/convex-lab",
    project: null,
  });
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data });

  assert.equal((await client.navigation.applyRoute(
    createLogicalThreadRoute(logicalId, logicalId, null, { kind: "new" }),
  )).ok, true);
  const draft = client.threadRuntime.getSnapshot().currentThread;
  assert.ok(draft?.isDraft);
  assert.deepEqual(client.draftLocationFor(draft.id), location);
  assert.equal(client.navigation.getSnapshot().route.logical?.location, null);
  assert.ok(!browsedProjectIds(socket).includes(ProjectIdSchema.parse("other-folder")));
});

test("a thread owner uses its projected folder label", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  data.projects[0]!.locations[0]!.displayPath = "workbench";
  data.projects[0]!.locations.push({
    target: { daemonId, projectId: ProjectIdSchema.parse("other-folder") },
    daemonId, hostname: "local", name: "convex-lab",
    rootPath: "C:/git/web/workbench/.workbench/worktrees/convex-lab",
    displayPath: "+convex-lab", project: null,
  });
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data });
  const threadId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  const route = createLogicalExistingThreadRoute(logicalId,
    { kind: "provider", threadId });
  assert.equal((await client.navigation.applyRoute(route)).pending, true);
  const owner = await socket.request("workspace/observe", 0, request => request.params.query.kind === "threadOwner");
  await socket.observation(owner, { kind: "threadOwner", phase: "current", failure: null, data: {
    phase: "current", identity: { threadId, projectId: project.id, provider: "codex" },
    location, logicalProjectId: logicalId,
  } });
  const opening = client.navigation.applyRoute(route);
  const read = await socket.request("workspace/observe", 0, request => request.params.query.kind === "thread");
  assert.equal(client.threadOwnerFor(threadId)?.displayPath, "workbench");
  assert.ok(!browsedProjectIds(socket).includes(ProjectIdSchema.parse("other-folder")));
  await client.navigation.applyRoute(createHomeRoute());
  await socket.observation(read, { kind: "thread", phase: "failed", failure: "source read unavailable",
    data: null, runtime: {}, owner: { phase: "unavailable", failure: "source read unavailable" } });
  await opening;
  for (const request of socket.sent) {
    if (request.method === "workspace/command" && request.params.method === "questionnaires/pending/read") {
      socket.reply(request, { data: [] });
    }
  }
});

const otherFolder = ProjectIdSchema.parse("other-folder");
const threadOwnerRequests = (socket: ObservedSocket) => socket.sent.flatMap(request =>
  request.method === "workspace/observe" && request.params.query.kind === "threadOwner" ? [request] : []);
const ownerOf = (socket: ObservedSocket, threadId: string) => threadOwnerRequests(socket).find(request =>
  request.params.query.kind === "threadOwner" && request.params.query.threadId === threadId);
const landOwner = (socket: ObservedSocket, request: NonNullable<ReturnType<typeof ownerOf>>, threadId: WorkbenchThreadId, projectId: typeof project.id) =>
  socket.observation(request, { kind: "threadOwner", phase: "current", failure: null, data: {
    phase: "current", identity: { threadId, projectId, provider: "codex" },
    location: { daemonId, projectId }, logicalProjectId: logicalId,
  } });

test("a subagent is addressed through its own owner, never its parent's", async context => {
  context.mock.method(console, "warn", () => {});
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const state = new WorkbenchClientStateController({ mode: "memory" });
  const snapshot = state.getSnapshot();
  context.mock.method(state, "getSnapshot", () => ({ ...snapshot,
    registrations: [{ id: "child-registration", daemonId }] as unknown as typeof snapshot.registrations }));
  const client = WorkbenchClient({ workspace: fixture.workspace, clientStateController: state });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: facts(true) });
  const parentId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  const childId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  await client.navigation.applyRoute(createLogicalExistingThreadRoute(logicalId,
    { kind: "subagent", parentThreadId: parentId, threadId: childId }));

  const childOwner = ownerOf(socket, childId);
  assert.ok(childOwner, "the shown child's owner is looked up");
  await landOwner(socket, childOwner, childId, otherFolder);
  const parentOwner = ownerOf(socket, parentId);
  assert.ok(parentOwner);
  await landOwner(socket, parentOwner, parentId, project.id);

  assert.equal(client.threadOwnerFor(childId)?.projectId, otherFolder);
  assert.equal(client.threadOwnerFor(parentId)?.projectId, project.id);
  assert.deepEqual(client.threadDraftIdentityFor(childId), {
    daemonRegistrationId: "child-registration", projectId: otherFolder, threadId: childId,
  });
});

test("a thread owner lease holds until its last holder releases", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const threadId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  const releaseFirst = client.retainThreadOwner(threadId);
  const releaseSecond = client.retainThreadOwner(threadId);
  const request = ownerOf(socket, threadId);
  assert.ok(request);
  assert.equal(threadOwnerRequests(socket).length, 1, "holders share one lookup");
  await landOwner(socket, request, threadId, otherFolder);
  releaseFirst();
  releaseFirst();
  assert.equal(client.threadOwnerFor(threadId)?.projectId, otherFolder, "a repeated release does not drop another holder");
  releaseSecond();
  assert.equal(client.threadOwnerFor(threadId), null);
});

test("a thread's loaded summary locates it without an owner lookup or listed row", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const threadId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  assert.ok(client.threadSummaries);
  context.after(client.threadSummaries.subscribe(threadId, () => {}));
  const summaries = await socket.request("workspace/observe", 0, request => request.params.query.kind === "threadSummaries");
  await socket.observation(summaries, { kind: "threadSummaries", phase: "current", failure: null, data: {
    [threadId]: { location: { daemonId, projectId: otherFolder }, logicalProjectId: logicalId, summary: { facts: {}, row: {
      entryKind: "thread", title: "forwarded", activityAt: 1, provider: "codex", threadId,
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
    } } },
  } });
  assert.equal(ownerOf(socket, threadId), undefined);
  assert.equal(client.threadOwnerFor(threadId)?.projectId, otherFolder);
});

test("viewing a thread browses the thread's own folder over the folder the url last chose", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const other = { daemonId, projectId: ProjectIdSchema.parse("other-folder") };
  data.projects[0]!.locations.push({
    target: other, daemonId, hostname: "local", name: "convex-lab",
    rootPath: "C:/git/web/workbench/.workbench/worktrees/convex-lab",
    displayPath: "+convex-lab", project: { ...project, id: other.projectId, name: "convex-lab" },
  });
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data });
  const threadId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  const route = { ...createLogicalExistingThreadRoute(logicalId,
    { kind: "provider", threadId }), folderAddress: ["bak"] };
  assert.equal((await client.navigation.applyRoute(route)).pending, true);
  const owner = await socket.request("workspace/observe", 0, request => request.params.query.kind === "threadOwner");
  await socket.observation(owner, { kind: "threadOwner", phase: "current", failure: null, data: {
    phase: "current", identity: { threadId, projectId: other.projectId, provider: "codex" },
    location: other, logicalProjectId: logicalId,
  } });
  const opening = client.navigation.applyRoute(route);
  const read = await socket.request("workspace/observe", 0, request => request.params.query.kind === "thread");
  assert.equal(browsedProjectIds(socket).at(-1), other.projectId);
  await client.navigation.applyRoute(createHomeRoute());
  await socket.observation(read, { kind: "thread", phase: "failed", failure: "source read unavailable",
    data: null, runtime: {}, owner: { phase: "unavailable", failure: "source read unavailable" } });
  await opening;
  for (const request of socket.sent) {
    if (request.method === "workspace/command" && request.params.method === "questionnaires/pending/read") {
      socket.reply(request, { data: [] });
    }
  }
});

test("a new thread in another folder rewrites the url folder to the folder the sidebar shows", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const snapshots: ExplorerSnapshot[] = [];
  const client = WorkbenchClient({ workspace: fixture.workspace,
    onExplorerStateChange: snapshot => snapshots.push(snapshot) });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const other = { daemonId, projectId: ProjectIdSchema.parse("other-folder") };
  data.projects[0]!.locations.push({
    target: other, daemonId, hostname: "local", name: "convex-lab",
    rootPath: "C:/git/web/workbench/.workbench/worktrees/convex-lab",
    displayPath: "+convex-lab", project: { ...project, id: other.projectId, name: "convex-lab", relativePath: "convex-lab" },
  });
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data });
  const route = { ...createLogicalThreadRoute(logicalId, logicalId, other, { kind: "new" }), folderAddress: ["bak"] };
  const result = await client.navigation.applyRoute(client.projectNavigator.resolveRoute(route));
  assert.equal(result.ok, true);
  assert.ok(result.canonicalRoute);
  assert.deepEqual(client.projectNavigator.folderForRoute(result.canonicalRoute), other);
  assert.equal((await client.navigation.applyRoute(result.canonicalRoute)).ok, true);
  await Promise.resolve();
  assert.deepEqual(snapshots.at(-1)?.browseLocation, other);
});

test("a resolved existing thread starts its observation while catalogue metadata remains pending", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  data.projects[0]!.locations[0]!.project = null;
  data.catalogues[0]!.phase = "pending";
  await socket.observation(projects, { kind: "projects", phase: "stale", failure: null, data });
  const threadId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  const route = createLogicalExistingThreadRoute(logicalId,
    { kind: "provider", threadId });
  assert.equal((await client.navigation.applyRoute(route)).pending, true);
  const owner = await socket.request("workspace/observe", 0, request => request.params.query.kind === "threadOwner");
  await socket.observation(owner, { kind: "threadOwner", phase: "current", failure: null, data: {
    phase: "current", identity: { threadId, projectId: project.id, provider: "codex" },
    location, logicalProjectId: logicalId,
  } });
  const opening = client.navigation.applyRoute(route);
  const read = await socket.request("workspace/observe", 0, request => request.params.query.kind === "thread");
  const query = read.params.query;
  assert.ok(query.kind === "thread");
  const { settledSince, ...rest } = query;
  assert.deepEqual(rest, { kind: "thread", threadId });
  assert.equal(typeof settledSince, "number", "settled subagents stay out until the tab strip reveals them");
  await client.navigation.applyRoute(createHomeRoute());
  await socket.observation(read, { kind: "thread", phase: "failed", failure: "source read unavailable",
    data: null, runtime: {}, owner: { phase: "unavailable", failure: "source read unavailable" } });
  await opening;
  assert.equal(client.navigation.getSnapshot().route.view, "home");
  for (const request of socket.sent) {
    if (request.method === "workspace/command" && request.params.method === "questionnaires/pending/read") {
      socket.reply(request, { data: [] });
    }
  }
});

test("a thread viewed from another project keeps demand for its owning project rows", async context => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const ownerLogicalId = LogicalProjectIdSchema.parse(crypto.randomUUID());
  const ownerLocation = { daemonId: blockedId, projectId: ProjectIdSchema.parse("owner-folder") };
  data.projects.push({
    id: ownerLogicalId, label: "owner", matchKey: "local://owner",
    locations: [{ target: ownerLocation, daemonId: blockedId, hostname: "remote",
      name: "owner", rootPath: "/owner", project: null }],
  });
  await socket.observation(projects, { kind: "projects", phase: "stale", failure: null, data });
  const threadId = WorkbenchThreadIdSchema.parse(crypto.randomUUID());
  const route = createLogicalExistingThreadRoute(logicalId,
    { kind: "provider", threadId });
  assert.equal((await client.navigation.applyRoute(route)).pending, true);
  const owner = await socket.request("workspace/observe", 0, request => request.params.query.kind === "threadOwner");
  const ownerRowOffset = socket.sent.length;
  await socket.observation(owner, { kind: "threadOwner", phase: "current", failure: null, data: {
    phase: "current", identity: { threadId, projectId: ownerLocation.projectId, provider: "codex" },
    location: ownerLocation, logicalProjectId: ownerLogicalId,
  } });
  const opening = client.navigation.applyRoute(route);
  const { query: rows } = await rowsRequest(socket, ownerRowOffset, projects => projects?.length === 2);
  if (rows.kind !== "projectThreads") throw new Error("Expected owner row observation.");
  assert.deepEqual(rows.projects, [
    { kind: "logical", projectId: logicalId },
    { kind: "logical", projectId: ownerLogicalId },
  ]);
  const read = await socket.request("workspace/observe", ownerRowOffset, request => request.params.query.kind === "thread");
  await client.navigation.applyRoute(createHomeRoute());
  await socket.observation(read, { kind: "thread", phase: "failed", failure: "source read unavailable",
    data: null, runtime: {}, owner: { phase: "unavailable", failure: "source read unavailable" } });
  await opening;
  for (const request of socket.sent) {
    if (request.method === "workspace/command" && request.params.method === "questionnaires/pending/read") {
      socket.reply(request, { data: [] });
    }
  }
});

test("source-scoped renderers never reuse another daemon's provider model cache", async context => {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const query = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const data = facts(true);
  const remoteLocation = { daemonId: blockedId, projectId: project.id };
  data.projects[0]!.locations.push({ target: remoteLocation, daemonId: blockedId, hostname: "remote",
    name: project.name, rootPath: "C:/remote", project: { ...project, rootPath: "C:/remote" } });
  await socket.observation(query, { kind: "projects", phase: "current", failure: null, data });
  client.controls.createThreadDraftAt(location, "codex");
  const first = client.controls.listModels("codex");
  const a = await socket.request("workspace/command", 0, request => request.params.method === "models/list");
  assert.deepEqual(a.params.scope, { kind: "installation", daemonId });
  socket.reply(a, { data: [] });
  await first;
  const offset = socket.sent.length;
  client.controls.createThreadDraftAt(remoteLocation, "codex");
  const second = client.controls.listModels("codex");
  const b = await socket.request("workspace/command", offset, request => request.params.method === "models/list");
  assert.deepEqual(b.params.scope, { kind: "installation", daemonId: blockedId });
  socket.reply(b, { data: [] });
  await second;
});

async function openRetainedDraft(context: TestContext) {
  const fixture = createWorkspaceClientFixture();
  const socket = await fixture.open();
  const client = WorkbenchClient({ workspace: fixture.workspace });
  context.after(() => { client.dispose(); fixture.dispose(); });
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  await socket.observation(projects, { kind: "projects", phase: "stale", failure: null, data: facts(true) });
  await client.navigation.applyRoute(createLogicalThreadRoute(logicalId, logicalId, location, { kind: "new" }));
  const draft = client.threadRuntime.getSnapshot().currentThread;
  assert.ok(draft?.isDraft);
  const presentation = await socket.request("workspace/observe", 0, request => request.params.query.kind === "presentation");
  await socket.observation(presentation, { kind: "presentation", phase: "current", failure: null, data: {
    revision: 1, projects: [{ id: logicalId, matchKey: "local://bak", label: "bak" }],
    daemons: [{ id: daemonId, hostname: "local" }],
    locations: [{ target: location, logicalProjectId: logicalId, identityKey: "local://bak", name: "bak", rootPath: project.rootPath }],
    defaults: [], members: [], divergences: [], sourceMappings: [],
    drafts: [{ id: draft.id, logicalProjectId: logicalId, target: location, prompt: "retained draft words",
      selection: { kind: "custom", settings: { agentPath: null, harness: "codex",
        model: "model", reasoningEffort: null, serviceTier: null, contextWindowTokens: null } },
      updatedAt: 1, revision: 1, phase: "unsent", pinned: false, snoozed: false,
      launchId: null, acceptedThreadId: null, attachments: [] }],
  } });
  return { socket, client, draft };
}

test("continuing creation replaces the draft once and retains its fresh identity through routing", async context => {
  const { client, draft } = await openRetainedDraft(context);
  await client.navigation.applyRoute(createLogicalThreadRoute(logicalId, logicalId, null, {
    kind: "draft", draftId: draft.id,
  }));
  const nextId = DraftIdSchema.parse(crypto.randomUUID());
  const route = client.controls.continueThreadCreation(draft.id, nextId);
  assert.ok(route);
  assert.equal(route.threadTarget?.kind, "new");
  assert.deepEqual(route.logical?.location, location);
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, nextId);
  assert.equal((await client.navigation.applyRoute(route)).ok, true);
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, nextId);
  assert.equal(client.controls.continueThreadCreation(draft.id, DraftIdSchema.parse(crypto.randomUUID())), null);
  const thirdId = DraftIdSchema.parse(crypto.randomUUID());
  const nextRoute = client.controls.continueThreadCreation(nextId, thirdId);
  assert.ok(nextRoute);
  await client.navigation.applyRoute(nextRoute);
  assert.equal(client.threadRuntime.getSnapshot().currentThread?.id, thirdId);
});

test("continuing creation cannot replace a newer selection", async context => {
  const { client, draft } = await openRetainedDraft(context);
  await client.navigation.applyRoute(createHomeRoute());
  assert.equal(client.controls.continueThreadCreation(draft.id, DraftIdSchema.parse(crypto.randomUUID())), null);
  assert.equal(client.navigation.getSnapshot().route.view, "home");
});

test("reopening a saved draft warms opencode on its original daemon", async context => {
  const { socket, client, draft } = await openRetainedDraft(context);
  const first = await socket.request("workspace/command", 0, request => request.params.method === "models/list"
    && request.params.params?.provider === "opencode");
  socket.reply(first, { data: [] });
  assert.equal((await client.navigation.applyRoute(createHomeRoute())).ok, true);
  const projects = await socket.request("workspace/observe", 0, request => request.params.query.kind === "projects");
  const changed = facts(true);
  changed.sources[0]!.generation++;
  await socket.observation(projects, { kind: "projects", phase: "current", failure: null, data: changed }, 2);
  const offset = socket.sent.length;
  assert.equal((await client.navigation.applyRoute(createLogicalThreadRoute(logicalId, logicalId, location, {
    kind: "draft", draftId: DraftIdSchema.parse(draft.id),
  }))).ok, true);
  const warmed = await socket.request("workspace/command", offset, request => request.params.method === "models/list"
    && request.params.params?.provider === "opencode");
  assert.deepEqual(warmed.params.scope, { kind: "installation", daemonId });
  socket.reply(warmed, { data: [] });
});

test("accepted draft launch settles without a thread read and cannot steal a newer route", async context => {
  const { socket, client, draft } = await openRetainedDraft(context);
  const launched: Array<{ id: string; harness: string }> = [];
  const offset = socket.sent.length;
  const launchContexts: Array<ReturnType<typeof client.threadContextFor>> = [];
  const sending = client.controls.sendThreadMessage(draft, [], {
    onThreadLaunched: identity => {
      launchContexts.push(client.threadContextFor(identity.id));
      launched.push(identity);
    },
  });
  const request = await socket.request("workspace/draft/launch", offset);
  await client.navigation.applyRoute(createHomeRoute());
  const threadId = crypto.randomUUID();
  socket.reply(request, { threadId });
  assert.equal(await sending, null);
  assert.deepEqual(launched, [{ id: threadId, harness: "codex" }]);
  assert.equal(launchContexts[0]?.daemonId, daemonId, "launch context exists before owner observations");
  assert.equal(launchContexts[0]?.project.id, location.projectId);
  assert.equal(client.navigation.getSnapshot().route.view, "home");
  assert.equal(socket.sent.slice(offset).some(item => item.method === "workspace/command"
    && (item.params.method === "thread/page/read" || item.params.method === "thread/reconcile")), false);
});

test("a launched draft routes with the identity the launch applied", async context => {
  const { socket, client, draft } = await openRetainedDraft(context);
  const launched: Array<{ id: string; harness: string }> = [];
  const offset = socket.sent.length;
  const sending = client.controls.sendThreadMessage(draft, [], {
    onThreadLaunched: identity => launched.push(identity),
  });
  const request = await socket.request("workspace/draft/launch", offset);
  const threadId = crypto.randomUUID();
  socket.reply(request, { threadId, harness: "opencode" });
  assert.equal(await sending, null);
  assert.deepEqual(launched, [{ id: threadId, harness: "opencode" }]);
});
