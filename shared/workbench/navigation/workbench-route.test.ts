/*
 * Exports: none.
 * Tests: the flagged tab list, a view's dock groups (percent-encoded flags too) and every tab shape round-trip (new-task tabs with their own folder), old shapes rewrite to it; stats tabs survive href round trips and selection changes; draft folder changes survive new-to-saved promotion without accepting another route intent; the new project view survives href round trips.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DraftIdSchema, LogicalProjectIdSchema, ProjectIdSchema, DaemonIdSchema } from "../identity";
import {
  createFileRoute, createHomeRoute, createHomeThreadRoute, createLogicalThreadRoute, createNewProjectRoute, createProjectSelectionRoute, createSettingsRoute,
  createStatsRoute, createThreadRoute, createToggledProjectSelectionRoute, createWorkbenchHref, formatVisDockTab, formatWorkbenchRouteDock, isSameDraftRouteIntent, parseVisDockTab, parseWorkbenchRouteDock,
  isSameWorkbenchRoute, parseWorkbenchRouteFromPath, salvageWorkbenchPath, withFileDestination, withFileTabs, withProjectSelection,
} from "./workbench-route";

test("a file tab swaps to its folder index and back, keeping its folder", () => {
  const file = parseWorkbenchRouteFromPath("/a/@/*/file/%2Blab/*/docs/notes.md");
  const index = withFileDestination(file, "docs/notes.md", true);
  const href = createWorkbenchHref(index);
  assert.equal(href, "/a/@/*/index/%2Blab/*/docs/notes.md");
  const reopened = parseWorkbenchRouteFromPath(href);
  assert.equal(reopened.fileIndex, true);
  assert.equal(isSameWorkbenchRoute(reopened, file), false);
  assert.equal(createWorkbenchHref(withFileDestination(reopened, "docs/other.md")), "/a/@/*/file/%2Blab/*/docs/other.md");
});

test("a new-task tab names its own folder, with or without a home folder, and only new-task tabs may", () => {
  for (const path of [
    "/a/@/*/thread/a/new",
    "/a/@/*/thread/a/noisybox/dxlint/*/new",
    "/a/*/%2Blab/@/*/thread/a/%2Blab/*/folder/00000000-0000-4000-8000-000000000010/new",
  ]) {
    const route = parseWorkbenchRouteFromPath(path);
    assert.equal(route.threadTarget?.kind, "new", path);
    assert.equal(createWorkbenchHref(route), path);
  }
  assert.deepEqual(parseWorkbenchRouteFromPath("/a/@/*/thread/a/noisybox/dxlint/*/new").threadFolderAddress, ["noisybox", "dxlint"]);
  assert.equal(isSameWorkbenchRoute(parseWorkbenchRouteFromPath("/a/@/*/thread/a/x/*/new"),
    parseWorkbenchRouteFromPath("/a/@/*/thread/a/y/*/new")), false);
  for (const path of ["/a/@/*/thread/a/x/*/new/00000000-0000-4000-8000-000000000001", "/a/@/*/thread/a/x/*/thread-1", "/a/@/*/thread/a/*/new"]) {
    assert.equal(parseWorkbenchRouteFromPath(path).view, "invalid", path);
  }
});

test("a broken url salvages its valid tabs, then its selection and folder, then home", () => {
  const valid = (path: string) => parseWorkbenchRouteFromPath(path).view !== "invalid";
  // An unflagged tab list reads as its one active tab.
  assert.equal(salvageWorkbenchPath("/workbench/@/file/workbench/*/notes.md", valid), "/workbench/@/*/file/workbench/*/notes.md");
  // Broken tabs drop out; a surviving active tab stays active, else the first survivor takes over.
  assert.equal(salvageWorkbenchPath("/a/+/b/@/stats/nope/+/file/x.md/+/*/settings", valid), "/a/+/b/@/file/x.md/+/*/settings");
  assert.equal(salvageWorkbenchPath("/a/+/b/@/*/stats/nope/+/~/file/x.md/+/settings", valid), "/a/+/b/@/*/file/x.md/+/settings");
  assert.equal(salvageWorkbenchPath("/a/*/%2Blab/@/*/stats/nope", valid), "/a/*/%2Blab/@/");
  assert.equal(salvageWorkbenchPath("/a/+/a/@/*/stats", valid), "/");
});

test("stats tabs round-trip through their href, keep through selection changes, and default to usage", () => {
  for (const tab of ["usage", "workspaces", "tools"] as const) {
    const route = withProjectSelection(createStatsRoute(null, tab), ["alpha"]);
    const parsed = parseWorkbenchRouteFromPath(createWorkbenchHref(route));
    assert.equal(parsed.statsTab ?? "usage", tab);
    assert.equal(isSameWorkbenchRoute(parsed, route), true);
    assert.equal(createToggledProjectSelectionRoute(route, ["alpha"], "beta", ["alpha", "beta"]).statsTab ?? "usage", tab);
  }
  assert.equal(createWorkbenchHref(createStatsRoute(null, "usage")), "/@/*/stats");
  assert.equal(isSameWorkbenchRoute(createStatsRoute(null, "tools"), createStatsRoute(null)), false);
  assert.equal(parseWorkbenchRouteFromPath("/@/stats/nope").view, "invalid");
});

test("after the route marker the path is the flagged tab list, and it round-trips with selection and folder", () => {
  const route = {
    ...withProjectSelection(createHomeThreadRoute("workbench", "8995"), ["secret-santa", "babblebox"]),
    folderAddress: ["babblebox"],
    tabStrip: { tabs: ["thread/zoomie-lint/c6c7", "thread/workbench/8995", "settings"], preview: 1 },
  };
  const href = createWorkbenchHref(route);
  assert.equal(href, "/secret-santa/+/babblebox/*/babblebox/@/thread/zoomie-lint/c6c7/+/*~/thread/workbench/8995/+/settings");
  const parsed = parseWorkbenchRouteFromPath(href);
  assert.equal(parsed.view, "thread");
  assert.equal(parsed.threadOwnerProjectId, "workbench");
  assert.equal(parsed.threadTarget?.kind === "provider" && parsed.threadTarget.threadId, "8995");
  assert.deepEqual(parsed.selectedProjectIds, ["secret-santa", "babblebox"]);
  assert.deepEqual(parsed.folderAddress, ["babblebox"]);
  assert.deepEqual(parsed.tabStrip, route.tabStrip);
  assert.equal(createWorkbenchHref(parsed), href);

  const settings = parseWorkbenchRouteFromPath("/@/thread/zoomie-lint/c6c7/+/~*/settings");
  assert.equal(settings.view, "settings");
  assert.deepEqual(settings.tabStrip, { tabs: ["thread/zoomie-lint/c6c7", "settings"], preview: 1 });
  assert.equal(parseWorkbenchRouteFromPath("/@/*/settings/+/*/git").view, "invalid", "one tab is active");
});

test("dock groups survive the browser percent-encoding their flag, and any view may carry a dock", () => {
  const encoded = parseWorkbenchRouteFromPath("/workbench/@/settings/+/*/thread/workbench/8995/+/%3E/file/docs/plan.md/+/%3e*/git");
  assert.deepEqual(encoded.tabStrip, { tabs: ["settings", "thread/workbench/8995"], preview: null }, "dock tabs never join the shell strip");
  assert.deepEqual(encoded.dock, { strip: { tabs: ["file/docs/plan.md", "git"], preview: null }, focus: "git" });

  const file = parseWorkbenchRouteFromPath("/workbench/@/*/file/workbench/*/docs/plan.md/+/>*/settings");
  assert.equal(file.view, "file");
  assert.deepEqual(file.dock, { strip: { tabs: ["settings"], preview: null }, focus: "settings" });
  assert.equal(createWorkbenchHref(file), "/workbench/@/*/file/workbench/*/docs/plan.md/+/>*/settings");
});

test("a thread's dock rides after the shell tabs as flagged groups and round-trips", () => {
  const session = { sessionId: "0d9c2b7e-4f3a-4c1d-9e8b-1a2b3c4d5e6f", path: ".workbench/vis/thread stage.tsx" };
  const vis = formatVisDockTab(session);
  const route = {
    ...withProjectSelection(createHomeThreadRoute("workbench", "8995"), ["workbench"]),
    tabStrip: { tabs: ["settings", "thread/workbench/8995"], preview: null },
    dock: { strip: { tabs: ["file/docs/plan.md", vis, "git"], preview: 1 }, focus: vis },
  };
  const href = createWorkbenchHref(route);
  assert.equal(href, "/workbench/@/settings/+/*/thread/workbench/8995/+/>/file/docs/plan.md/+/>*~/vis/0d9c2b7e-4f3a-4c1d-9e8b-1a2b3c4d5e6f/.workbench/vis/thread%20stage.tsx/+/>/git");
  const parsed = parseWorkbenchRouteFromPath(href);
  assert.equal(parsed.view, "thread");
  assert.deepEqual(parsed.tabStrip, route.tabStrip, "dock tabs never join the shell strip");
  assert.deepEqual(parsed.dock, route.dock);
  assert.deepEqual(parseVisDockTab(parsed.dock!.focus!), session);
  assert.equal(parseVisDockTab("file/docs/plan.md"), null);
  assert.equal(parseVisDockTab("vis/.workbench/vis/thread%20stage.tsx"), null, "a vis tab names its session");
  const encoded = parseWorkbenchRouteFromPath(`/*/workbench/@/*~/thread/workbench/8995/+/%3E*/${vis}`);
  assert.deepEqual(encoded.dock, { strip: { tabs: [vis], preview: null }, focus: vis }, "as the browser writes it");
  assert.equal(createWorkbenchHref(parsed), href);
  assert.deepEqual(parseWorkbenchRouteDock(formatWorkbenchRouteDock(route.dock)), route.dock, "a saved dock reads back as the url wrote it");
  assert.equal(parseWorkbenchRouteDock("*/git"), null);

  assert.equal(parseWorkbenchRouteFromPath("/@/*/thread/workbench/8995").dock, undefined, "a url without dock groups names no dock");
  assert.equal(parseWorkbenchRouteFromPath("/@/*/thread/workbench/8995/+/>*/git/+/>*/settings").view, "invalid", "one focused dock tab");
  assert.equal(parseWorkbenchRouteFromPath("/@/*/thread/workbench/8995/+/>/git/+/>/git").view, "invalid", "no repeated dock tab");
});

test("every tab names its whole destination without a nested route marker, and a lone tab is still marked active", () => {
  const cases: Array<[ReturnType<typeof createFileRoute>, string]> = [
    [withProjectSelection(createThreadRoute("workbench", "x"), ["workbench"]), "/workbench/@/*/thread/workbench/x"],
    [createHomeThreadRoute("github.com/team/repo", { kind: "new" }), "/@/*/thread/github.com%2Fteam%2Frepo/new"],
    [createHomeThreadRoute("repo", { kind: "subagent", parentThreadId: "p", threadId: "c" } as never), "/@/*/thread/repo/p/sub/c"],
    [createSettingsRoute(""), "/@/*/settings"],
    [createStatsRoute(null, "tools"), "/@/*/stats/tools"],
    [withFileTabs(createFileRoute("", "icons/star.svg"), [{ filePath: "icons/star.svg", folderAddress: ["+convex-lab"] }], 0),
      "/@/*/file/%2Bconvex-lab/*/icons/star.svg"],
  ];
  for (const [route, href] of cases) {
    assert.equal(createWorkbenchHref(route), href);
    const parsed = parseWorkbenchRouteFromPath(href);
    assert.equal(parsed.view, route.view, href);
    assert.equal(createWorkbenchHref(parsed), href);
  }
  assert.equal(parseWorkbenchRouteFromPath("/@/*/file/%2Bconvex-lab/*/icons/star.svg").filePath, "icons/star.svg");
  assert.equal(createWorkbenchHref(createProjectSelectionRoute(["a"])), "/a/@/");
});

test("old route shapes and the old tab query still open and rewrite to the tab list", () => {
  const legacy: Array<[string, string]> = [
    ["/workbench/@/thread/x", "/workbench/@/*/thread/workbench/x"],
    ["/a/+/b/@/thread/zoomie/@/c6", "/a/+/b/@/*/thread/zoomie/c6"],
    ["/a/@/pin/zoomie/@/thread/c6", "/a/@/*/thread/zoomie/c6"],
    ["/workbench/@/file/2/a.svg/+/%2Bconvex-lab/*/b.svg", "/workbench/@/file/a.svg/+/*/file/%2Bconvex-lab/*/b.svg"],
    ["/a/@/thread/workbench/@/8995?tab=thread%2Fzoomie%2F%40%2Fc6&tab=thread%2Fworkbench%2F%40%2F8995&preview=1",
      "/a/@/thread/zoomie/c6/+/*~/thread/workbench/8995"],
  ];
  for (const [old, canonical] of legacy) {
    const url = new URL(old, "http://workbench.local");
    assert.equal(createWorkbenchHref(parseWorkbenchRouteFromPath(url.pathname, url.search)), canonical, old);
  }
});

test("new project views, plain or copying a folder to a device, round-trip through their hrefs with and without a project selection", () => {
  const copy = createNewProjectRoute({ folderAddress: ["desk", "+wb-old"], device: "studio-pc" });
  for (const route of [createNewProjectRoute(), withProjectSelection(createNewProjectRoute(), ["alpha", "beta"]), copy,
    withProjectSelection(copy, ["alpha"])]) {
    const parsed = parseWorkbenchRouteFromPath(createWorkbenchHref(route));
    assert.equal(parsed.view, "new-project");
    assert.equal(isSameWorkbenchRoute(parsed, route), true);
  }
});

test("folder choice remains current through draft promotion, not unrelated navigation", () => {
  const project = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981001");
  const otherProject = LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981002");
  const draftId = DraftIdSchema.parse("00000000-0000-4000-8000-000000000001");
  const otherDraftId = DraftIdSchema.parse("00000000-0000-4000-8000-000000000002");
  const location = {
    daemonId: DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2029"),
    projectId: ProjectIdSchema.parse("workbench"),
  };
  const before = createLogicalThreadRoute(null, project, location, { kind: "new" });
  const promoted = createLogicalThreadRoute(null, project, null, { kind: "draft", draftId });
  assert.equal(isSameDraftRouteIntent(before, before, draftId), true);
  assert.equal(isSameDraftRouteIntent(before,
    createLogicalThreadRoute(null, project, location, { kind: "new" }), draftId), false);
  assert.equal(isSameDraftRouteIntent(before, promoted, draftId), true);
  assert.equal(isSameDraftRouteIntent(promoted,
    createLogicalThreadRoute(null, project, null, { kind: "draft", draftId }), draftId), true);
  assert.equal(isSameDraftRouteIntent(before,
    createLogicalThreadRoute(null, project, null, { kind: "draft", draftId: otherDraftId }), draftId), false);
  assert.equal(isSameDraftRouteIntent(before,
    createLogicalThreadRoute(null, otherProject, null, { kind: "draft", draftId }), draftId), false);
  assert.equal(isSameDraftRouteIntent(before, createHomeRoute(), draftId), false);
});
