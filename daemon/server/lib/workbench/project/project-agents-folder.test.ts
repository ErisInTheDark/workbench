/*
 * No production exports. Tests protect the gitignored `.agents.local` overlay: local skills replace
 * same-named `.agents` ones, and tombstones hide a name at every skill layer.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

async function write(root: string, relativePath: string, content: string) {
  const filePath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

async function createFixture(context: { after: (callback: () => Promise<void>) => void }) {
  const temporary = await WorkbenchTemporaryDirectory.create("project-agents-folder-");
  const previousLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
  context.after(async () => {
    if (previousLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
    else process.env.WORKBENCH_LIBRARY_ROOT = previousLibraryRoot;
    await temporary.dispose();
  });
  process.env.WORKBENCH_LIBRARY_ROOT = path.join(temporary.path, "library");
  return {
    home: path.join(temporary.path, "home"),
    library: process.env.WORKBENCH_LIBRARY_ROOT,
    project: path.join(temporary.path, "project"),
  };
}

test("local skills replace project skills and tombstones hide a skill from every layer", async (context) => {
  const roots = await createFixture(context);
  const { listProjectSkillsFromRoot } = await import("./project-agents-folder");
  const { listActiveWorkbenchSkillDefinitions, locateWorkbenchSkill } = await import("../../workbench-library");
  await Promise.all([
    write(roots.project, ".agents/skills/shared/SKILL.md", "---\nname: shared\n---\nproject shared\n"),
    write(roots.project, ".agents.local/skills/shared/SKILL.md", "---\nname: renamed\n---\nlocal shared\n"),
    write(roots.project, ".agents/skills/kept/SKILL.md", "---\nname: kept\n---\nproject kept\n"),
    write(roots.project, ".agents.local/skills/Gone.tombstone", ""),
    write(roots.project, ".agents.local/skills/gone/SKILL.md", "---\nname: gone\n---\nlocal gone\n"),
    write(roots.project, ".agents/skills/gone/SKILL.md", "---\nname: gone\n---\nproject gone\n"),
    write(roots.library, "skills/gone/SKILL.md", "---\nname: gone\n---\nlibrary gone\n"),
  ]);

  const projectSkills = await listProjectSkillsFromRoot(roots.project);
  const active = await listActiveWorkbenchSkillDefinitions(projectSkills, roots.home);
  const fixtureBodies = active.filter(skill => ["gone", "kept", "renamed", "shared"].includes(skill.name))
    .map(skill => skill.content.split("\n").at(-1));
  assert.deepEqual(fixtureBodies.sort(), ["local shared", "project kept"]);

  const copies = async (name: string) => {
    const location = await locateWorkbenchSkill(name, projectSkills, roots.home);
    return { hidden: location.hidden, sources: location.layers.filter(layer => layer.path).map(layer => layer.source) };
  };
  const shared = await locateWorkbenchSkill("Shared", projectSkills, roots.home);
  assert.equal(shared.layers.find(layer => layer.path)?.path, active.find(skill => skill.name === "renamed")?.path);
  assert.deepEqual(await copies("shared"), { hidden: false, sources: ["local overlay", "project"] });
  assert.deepEqual(await copies("gone"), { hidden: true, sources: ["local overlay", "project", "user library"] });
  assert.deepEqual(await copies("absent"), { hidden: false, sources: [] });
});
