/*
 * Exports:
 * - listProjectSkillsFromRoot: project skill layers, the gitignored `.agents.local` overlay before `.agents`, plus tombstoned names.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parseFrontmatterBlock } from "../../workbench-library";
import { readSkillLayer, type WorkbenchProjectSkills } from "../skills/skill-discovery";

const PROJECT_FOLDER = ".agents";
const LOCAL_FOLDER = ".agents.local";
const TOMBSTONE_SUFFIX = ".tombstone";

async function readDirectoryEntries(directoryPath: string) {
  try {
    return await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function listTombstoneNames(directoryPath: string) {
  return new Set((await readDirectoryEntries(directoryPath))
    .filter(entry => entry.isFile() && entry.name.toLocaleLowerCase().endsWith(TOMBSTONE_SUFFIX))
    .map(entry => entry.name.slice(0, -TOMBSTONE_SUFFIX.length).toLocaleLowerCase()));
}

export async function listProjectSkillsFromRoot(rootDir: string): Promise<WorkbenchProjectSkills> {
  const [localSkills, hiddenNames, projectSkills] = await Promise.all([
    readSkillLayer("local overlay", rootDir, `${LOCAL_FOLDER}/skills`, parseFrontmatterBlock),
    listTombstoneNames(path.join(rootDir, LOCAL_FOLDER, "skills")),
    readSkillLayer("project", rootDir, `${PROJECT_FOLDER}/skills`, parseFrontmatterBlock),
  ]);
  return { layers: [localSkills, projectSkills], hiddenNames: [...hiddenNames] };
}
