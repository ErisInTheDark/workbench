/*
 * No production exports. Protect concrete owner routing, links agreeing with opens, and repo display identity.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import { createProjectRoute, type WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchProjectNavigation from "../navigation/workbench-project-navigation";

import { FileActionContext, useFile, useFileActions, type FileActions, type FileOpenAction } from "./use-file";

test("file pills derive repo identity from the absolute target without rewriting opens", () => {
  const absolutePath = `/data/.cache/repos/mounts/github.com/openai/codex/${"a".repeat(40)}/src/file.ts`;
  let displayPrefix = "";
  const targets: Parameters<FileOpenAction>[0][] = [];
  const action: FileOpenAction = async target => { targets.push(target); return true; };
  function Harness() {
    const file = useFile({
      absolutePath, path: "file.ts", openPath: absolutePath,
      columnNumber: null, lineNumber: null, displayOptions: {}, projectId: null, targetType: "file",
    });
    displayPrefix = file.display.rootPrefix;
    file.open();
    return null;
  }
  renderToStaticMarkup(createElement(FileActionContext.Provider, { value: { link: () => null, open: action, route: () => null } }, createElement(Harness)));
  assert.equal(displayPrefix, "repo:codex:");
  assert.equal(targets[0]?.absolutePath, absolutePath);
  assert.equal(targets[0]?.path, absolutePath);
});

test("a sidebar Workbench file open preserves the selection in the generated URL", async () => {
  const daemonId = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
  const first = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000002");
  const second = LogicalProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
  const location = { daemonId, projectId: ProjectIdSchema.parse("folder") };
  const projects = [{
    id: first, label: "first", matchKey: "remote://github.com/team/first",
    locations: [{ target: location, daemonId, hostname: "local", name: "first", rootPath: "C:/first", project: null }],
  }, { id: second, label: "second", matchKey: "remote://github.com/team/second", locations: [] }];
  const navigator = new WorkbenchProjectNavigation([], [], projects);
  const current = navigator.readRoute("/first/+/second/@/");
  let href: string | undefined;
  const action: { current: FileActions | null } = { current: null };
  function Harness() {
    action.current = useFileActions({
      browseLocation: location, currentProjectId: location.projectId,
      defaultDaemon: null, selectedDaemon: null, logicalProjects: projects, route: current,
      hrefFor: route => navigator.href(route, current, "inherit"),
      onInvalidLocation: () => assert.fail("Valid file location rejected."),
      navigateToRoute: route => { href = navigator.href(route, current, "inherit"); },
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  assert.equal(await action.current?.open({ path: "notes.md" }), true);
  assert.ok(href);
  const reopened = navigator.readRoute(href);
  assert.deepEqual(reopened.selectedProjectIds, [first, second]);
  assert.deepEqual(navigator.fileLocationFor(reopened), location);
});

test("every project file links exactly where a click opens it inside Workbench; files outside projects link nowhere", async () => {
  const navigated: string[] = [];
  const action: { current: FileActions | null } = { current: null };
  const hrefOf = (route: WorkbenchRoute) => `/route/${route.projectId}/${route.filePath ?? ""}`;
  function Harness() {
    action.current = useFileActions({
      browseLocation: null, currentProjectId: "project",
      defaultDaemon: { nativeFiles: { open: async () => ({ ok: true }) } } as unknown as WorkbenchDaemonClient,
      hrefFor: hrefOf, logicalProjects: [], navigateToRoute: route => { navigated.push(hrefOf(route)); },
      onInvalidLocation: () => undefined, route: createProjectRoute("project"), selectedDaemon: null,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const actions = action.current;
  assert.ok(actions);
  const files = [{ path: "docs/a.md" }, { path: "src/panel.ts" }];
  const links = files.map(file => actions.link(file));
  for (const file of files) assert.equal(await actions.open(file), true);
  assert.deepEqual(links.map(link => link?.href), navigated);
  assert.deepEqual(links.map(link => link && hrefOf(link.route)), navigated);
  assert.equal(actions.link({ absolutePath: "C:/outside/a.md", path: "a.md" }), null);
  assert.equal(actions.link(files[0]!, { daemonId: "not-a-daemon-id", projectId: "project" }), null);
});

test("file actions use the rendering panel owner across navigation and external opens", async () => {
  const opened: Array<{ path: string; projectId?: string | null }> = [];
  const wrongDaemonOpens: string[] = [];
  const navigated: WorkbenchRoute[] = [];
  let invalidLocations = 0;
  const remoteDaemon = {
    nativeFiles: { open: async (target: { path: string; projectId?: string | null }) => {
      opened.push(target);
      return { ok: true };
    } },
  } as WorkbenchDaemonClient;
  const defaultDaemon = {
    nativeFiles: { open: async ({ path }: { path: string }) => {
      wrongDaemonOpens.push(path);
      return { ok: true };
    } },
  } as WorkbenchDaemonClient;
  const action: { current: FileActions | null } = { current: null };
  function Harness() {
    action.current = useFileActions({
      browseLocation: null,
      currentProjectId: "browse-project",
      defaultDaemon,
      hrefFor: () => undefined,
      logicalProjects: [],
      navigateToRoute: route => { navigated.push(route); },
      onInvalidLocation: () => { invalidLocations += 1; },
      route: createProjectRoute("browse-project"),
      selectedDaemon: null,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const open = action.current?.open;
  assert.ok(open);
  const scope = {
    daemon: remoteDaemon,
    daemonId: "b74d1692-0f0f-4d93-818e-76825d8fa12a",
    projectId: "panel-project",
  };

  assert.equal(await open({ path: "docs/panel.md" }, scope), true);
  assert.equal(navigated[0]?.logical?.location?.daemonId, scope.daemonId);
  assert.equal(navigated[0]?.logical?.location?.projectId, "panel-project");
  assert.equal(await open({ absolutePath: "C:/outside/panel.ts", path: "panel.ts" }, scope), true);
  assert.equal(opened[0]?.projectId, "panel-project");
  assert.equal(opened[0]?.path, "panel.ts");
  assert.equal(invalidLocations, 0);
  assert.equal(await open({ absolutePath: "C:/outside/unavailable.ts", path: "unavailable.ts" },
    { ...scope, daemon: null }), false);
  assert.deepEqual(wrongDaemonOpens, []);
  assert.equal(await open({ path: "docs/invalid.md" }, { ...scope, daemonId: "not-a-daemon-id" }), false);
  assert.equal(invalidLocations, 1);
  assert.equal(navigated.length, 1);
});
