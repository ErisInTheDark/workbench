/*
 * No production exports. Rendered regression checks protect logical-project label usefulness; short names stay as short
 * as collisions allow.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkbenchLogicalProject } from "workbench-shared/types";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import { presentationProjectLabel } from "workbench-shared/workbench/project/project-match-key";
import { projectLogicalProjects } from "workbench-shared/workbench/project/workbench-project-projection";
import WorkbenchProjectLabel from "./WorkbenchProjectLabel";

const daemonId = DaemonIdSchema.parse("4f29787d-5a30-4c4c-9d1f-224913a3468c");
const projectId = ProjectIdSchema.parse("b597a4b6-7af9-41f1-83ea-a53aed6f3b0a");

function project(name: string, displayPath: string, matchKey: string): WorkbenchLogicalProject {
  return {
    id: LogicalProjectIdSchema.parse("b12f7e1e-81b6-4c30-bdc0-f83475981003"),
    matchKey, label: name, displayName: name, displayPath,
    locations: [{
      target: { daemonId, projectId }, daemonId, hostname: "tower-of-floof",
      name, rootPath: `C:/git/${name}`, displayPath, project: null,
    }],
  };
}

test("project rows omit a folder address that repeats the visible project name", () => {
  for (const matchKey of ["local://C:/git/bak", "remote://example.test/workbench"]) {
    const name = matchKey.startsWith("local://") ? "bak" : "workbench";
    const html = renderToStaticMarkup(createElement(WorkbenchProjectLabel, {
      project: project(name, name, matchKey),
    }));
    assert.equal((html.match(new RegExp(`>${name}<`, "gu")) ?? []).length, 1);
  }

  const distinct = renderToStaticMarkup(createElement(WorkbenchProjectLabel, {
    project: project("workbench", "+convex-lab", "remote://example.test/workbench"),
  }));
  assert.match(distinct, />\+convex-lab</u);
});

test("short names grow only when another project shares the name", () => {
  const secondDaemon = DaemonIdSchema.parse("502902c0-9512-40be-bb06-c65d86ef2029");
  const identities = [
    { key: "local://home/noisyb/git/ext/discord/secret-santa/.git", daemonId: secondDaemon, rootPath: "/home/noisyb/git/ext/discord/secret-santa" },
    { key: "remote://github.com/ErisInTheDark/kitsui", daemonId, rootPath: "C:/git/kitsui" },
    { key: "remote://github.com/fluff4me/kitsui", daemonId: secondDaemon, rootPath: "/home/noisyb/git/kitsui" },
  ];
  const projects = projectLogicalProjects({
    revision: 1, daemons: [{ id: daemonId, hostname: "tower-of-floof" }, { id: secondDaemon, hostname: "noisybox" }],
    projects: identities.map((identity, index) => ({
      id: LogicalProjectIdSchema.parse(`b12f7e1e-81b6-4c30-bdc0-f8347598100${index}`),
      matchKey: identity.key, label: presentationProjectLabel(identity.key, identity.rootPath),
    })),
    locations: identities.map((identity, index) => ({
      target: { daemonId: identity.daemonId, projectId: ProjectIdSchema.parse(`b597a4b6-7af9-41f1-83ea-a53aed6f3b0${index}`) },
      logicalProjectId: LogicalProjectIdSchema.parse(`b12f7e1e-81b6-4c30-bdc0-f8347598100${index}`),
      identityKey: identity.key, name: identity.rootPath.split("/").at(-1)!, rootPath: identity.rootPath,
    })),
    defaults: [], members: [], divergences: [], sourceMappings: [], drafts: [],
  }, new Map());
  assert.deepEqual(projects.map(WorkbenchProjectLabel.shortName), ["secret-santa", "ErisInTheDark/kitsui", "fluff4me/kitsui"]);
});
