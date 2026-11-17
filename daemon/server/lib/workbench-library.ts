/*
 * Exports:
 * - WORKBENCH_LIBRARY_PROJECT_ID: stable project id for the external Workbench Library.
 * - workbenchLibraryRoot: absolute root for personal Workbench skills, agents, workflows, mechanics, and instructions.
 * - parseFrontmatterBlock: parse simple markdown frontmatter fields.
 * - stripWorkbenchInstructionFrontmatter: return body text without YAML metadata.
 * - ensureWorkbenchLibrary: create the library root as a Git repository with standard folders.
 * - isExcludedWorkbenchLibraryFile: test whether a library file is documentation or a template ignored by scanners.
 * - listWorkbenchLibrarySkills/listWorkbenchLibrarySkillDefinitions/listActiveWorkbenchSkillDefinitions: discover skills with source precedence;
 *   active skills can skip the instruction mirror.
 * - WorkbenchSkillLocation/locateWorkbenchSkill: every precedence layer's copy of one skill, for finding its editable source.
 * - listWorkbenchLibraryAgents/readWorkbenchLibraryAgentDefinition: discover and load library agent files.
 * - isAgentMarkdownFile/isAgentUserInvocable/getAgentNameFromFileName: agent file rules shared by library and project agents.
 * - listWorkbenchLibraryInstructions: discover cached universal Workbench instruction packs.
 * - WorkbenchLibraryBootstrapInstructionsOptions: controls duplicate instruction-pack filtering.
 * - buildWorkbenchLibraryBootstrapInstructions/buildWorkbenchSkillManifestInstructions/buildWorkbenchSkillCatalog/buildWorkbenchActivatedSkillCatalog: build skill catalogs and universal instructions;
 *   the activated catalog also returns each skill's rendered body.
 * - WorkbenchSkillCatalogEntry/readWorkbenchSkillCatalogEntry/listWorkbenchSkillCatalog: a skill's catalog name, trigger and content digest.
 * - formatWorkbenchSkillCatalogEntry: render a catalog entry's name and trigger for the instruction catalog.
 * - resolveWorkbenchActivatedSkills: canonical path and catalog name for each active skill selected by path.
 * - listActivatedSkillDefinitions: resolve active skill definitions by their canonical paths.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { WorkbenchAgentDefinition, WorkbenchAgentOption, WorkbenchSkillDefinition, WorkbenchSkillSummary } from "workbench-shared/types";
import { initGitRepository, resolveGitDirectory } from "./git";
import {
  normalizeWorkbenchLibraryPath,
  safeResolveWorkbenchLibraryPath,
  WORKBENCH_LIBRARY_PROJECT_ID,
  workbenchLibraryRoot,
} from "./workbench-library-paths";
import { ensureWorkbenchInstructionSourceFiles } from "./workbench/instructions/instruction-source";
import { createLibraryInstructionFileGeneration } from "./workbench/instructions/library-instruction-files";
import { renderWorkbenchSkillContent } from "./workbench/instructions/skill-rendering";
import {
  EMPTY_PROJECT_SKILLS,
  readSkillLayer,
  type WorkbenchProjectSkills,
  type WorkbenchSkillLayer,
  type WorkbenchSkillSource,
} from "./workbench/skills/skill-discovery";
import { formatSkillComponentHints } from "./workbench/skills/skill-components";
import { readWorkbenchSkillDirectoryName } from "workbench-shared/workbench/skill-paths";

export { WORKBENCH_LIBRARY_PROJECT_ID, workbenchLibraryRoot };

const libraryAgentPrefix = "library:";
const standardDirectories = ["skills", "agents", "instructions", "wb/workflows", "wb/mechanics"];
const TEMPLATE_FILE_SUFFIX = ".template.md";
const README_FILE_NAME = "README.md";

const readmeTemplate = `# Workbench Library

This folder stores Workbench-wide skills, agents, workflows, mechanics, and instructions outside any selected project.

Live library files use these shapes:

- \`skills/<name>/SKILL.md\`
- \`agents/<name>.md\`
- \`wb/workflows/<name>.md\`
- \`wb/mechanics/<name>.md\`
- \`instructions/<name>.md\`

\`X.override.md\` replaces adjacent generated \`X.md\`. \`README.md\` and files ending in \`.template.md\` are ignored by Workbench scanners.
`;

const skillTemplate = `---
name: example
description: Use this example skill as a starting point for a real Workbench Skill.
---

## When To Use

Use this skill when a task needs the example workflow. Replace this section with concrete trigger rules that a harness can apply without guessing.

## Workflow

1. Read the relevant local context before making changes.
2. State the concrete decision being made when user input is needed.
3. Keep edits scoped to the files and behavior owned by the task.
4. Verify the work with the smallest useful command.

## References

- Read \`references/notes.md\` when the task needs the supporting notes for this skill.
`;

const skillReferenceTemplate = `# Example Skill Notes

These notes model a supporting reference file for a Workbench Skill.

Replace this file with details that are too large or too situational for the main \`SKILL.md\`.
`;

const agentTemplate = `---
name: Example Agent
description: Use this example agent as a starting point for a selectable Workbench agent.
user-invocable: true
---

You are an example Workbench agent.

Focus on one bounded responsibility, state assumptions clearly, and return concrete findings or edits that match the user's requested scope.
`;

interface WorkbenchInstructionPack {
  content: string;
  name: string;
  path: string;
}

interface WorkbenchInstructionFileEntry {
  absolutePath: string;
  fingerprintPart: string;
  name: string;
}

interface WorkbenchInstructionCache {
  fingerprint: string;
  instructions: WorkbenchInstructionPack[];
}

let workbenchInstructionCache: WorkbenchInstructionCache | null = null;

export function parseFrontmatterBlock(content: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) {
    return null;
  }

  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const separatorIndex = line.indexOf(":");
    if (separatorIndex <= 0) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim().replace(/^"|"$/g, "");
    fields.set(key, value);
  }

  return fields;
}

function normalizeRelativePath(filePath: string) {
  return normalizeWorkbenchLibraryPath(filePath);
}

export function isExcludedWorkbenchLibraryFile(filePath: string) {
  const basename = path.basename(normalizeRelativePath(filePath));
  return basename === README_FILE_NAME || basename.endsWith(TEMPLATE_FILE_SUFFIX);
}

function safeResolveLibraryPath(relativePath: string) {
  return safeResolveWorkbenchLibraryPath(relativePath);
}

function createLibraryAgentId(relativePath: string) {
  return `${libraryAgentPrefix}${normalizeRelativePath(relativePath).replace(/^\/+/, "")}`;
}

function normalizeLibraryAgentPath(agentPath: string) {
  if (!agentPath.startsWith(libraryAgentPrefix)) {
    throw new Error("Agent path is not a Workbench Library agent.");
  }

  const relativePath = agentPath.slice(libraryAgentPrefix.length).replace(/^\/+/, "");
  if (!relativePath.startsWith("agents/") || !isAgentMarkdownFile(relativePath)) {
    throw new Error("Library agent path is outside the supported agents directory.");
  }

  return relativePath;
}

async function readTextFile(filePath: string) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export function isAgentMarkdownFile(fileName: string) {
  return fileName.endsWith(".md") && !isExcludedWorkbenchLibraryFile(fileName);
}

export function isAgentUserInvocable(frontmatter: Map<string, string> | null) {
  return frontmatter?.get("user-invocable") !== "false";
}

export function getAgentNameFromFileName(fileName: string) {
  return fileName.replace(/\.md$/i, "");
}

async function statFileFingerprintPart(filePath: string, entryName: string) {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) {
      return null;
    }

    return `${entryName}:${stats.size}:${stats.mtimeMs}`;
  } catch {
    return null;
  }
}

async function writeFileIfMissing(relativePath: string, content: string) {
  const absolutePath = safeResolveLibraryPath(relativePath);
  try {
    await fs.access(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, content, "utf8");
  }
}

async function isDirectoryEmpty(directoryPath: string) {
  try {
    return (await fs.readdir(directoryPath)).length === 0;
  } catch {
    return true;
  }
}

async function isUserSkillDirectoryEmpty() {
  try {
    const entries = await fs.readdir(path.join(workbenchLibraryRoot, "skills"), { withFileTypes: true });
    return entries.every((entry) => entry.name === "builtin");
  } catch {
    return true;
  }
}

let repositoryInit: Promise<void> | null = null;

/** Overlapping callers share one pass so concurrent `git init` runs never contend for the new repository's locks. */
async function ensureLibraryRepository() {
  repositoryInit ??= (async () => {
    if (!await resolveGitDirectory(workbenchLibraryRoot)) await initGitRepository(workbenchLibraryRoot);
  })().finally(() => { repositoryInit = null; });
  await repositoryInit;
}

export async function ensureWorkbenchLibrary() {
  await fs.mkdir(workbenchLibraryRoot, { recursive: true });
  // The instruction mirror writes its Git exclude list, so the repository must exist first.
  await ensureLibraryRepository();
  await Promise.all(standardDirectories.map((directoryName) => (
    fs.mkdir(path.join(workbenchLibraryRoot, directoryName), { recursive: true })
  )));
  await ensureWorkbenchInstructionSourceFiles();
  await writeFileIfMissing(README_FILE_NAME, readmeTemplate);

  if (await isUserSkillDirectoryEmpty()) {
    await Promise.all([
      writeFileIfMissing("skills/example/SKILL.template.md", skillTemplate),
      writeFileIfMissing("skills/example/references/notes.template.md", skillReferenceTemplate),
    ]);
  }

  if (await isDirectoryEmpty(path.join(workbenchLibraryRoot, "agents"))) {
    await writeFileIfMissing("agents/example.template.md", agentTemplate);
  }

}

function createSkillSummary(skill: WorkbenchSkillDefinition): WorkbenchSkillSummary {
  return {
    description: skill.description,
    name: skill.name,
    path: skill.path,
    relativePath: skill.relativePath,
  };
}

function createSkillShadowKey(skill: Pick<WorkbenchSkillSummary, "name" | "relativePath">) {
  return (readWorkbenchSkillDirectoryName(skill.relativePath) ?? skill.name).trim().toLocaleLowerCase();
}

function applySkillShadowing(
  layers: readonly WorkbenchSkillLayer[],
  hiddenKeys: readonly string[] = [],
) {
  const seenKeys = new Set(hiddenKeys);
  const activeSkills: WorkbenchSkillDefinition[] = [];
  for (const layer of layers) {
    for (const skill of layer.skills) {
      const key = createSkillShadowKey(skill);
      if (!key || seenKeys.has(key)) {
        continue;
      }

      seenKeys.add(key);
      activeSkills.push(skill);
    }
  }

  return activeSkills;
}

let libraryPrepared: Promise<void> | null = null;

/**
 * `mirror: false` readers only need the library to exist once per process, not a fresh mirror of every instruction
 * source: message submits check skill claims against it, and the mirror's few hundred file reads would queue behind
 * any bulk Git work.
 */
async function prepareWorkbenchLibrary(mirror: boolean) {
  if (mirror) return await ensureWorkbenchLibrary();
  libraryPrepared ??= ensureWorkbenchLibrary().catch((error: unknown) => {
    libraryPrepared = null;
    throw error;
  });
  await libraryPrepared;
}

async function readWorkbenchUserSkillLayer(mirror = true): Promise<WorkbenchSkillLayer> {
  await prepareWorkbenchLibrary(mirror);
  const layer = await readSkillLayer("user library", workbenchLibraryRoot, "skills", parseFrontmatterBlock);
  return {
    ...layer,
    skills: layer.skills.filter((skill) => !normalizeRelativePath(skill.relativePath).toLocaleLowerCase().startsWith("skills/builtin/")),
  };
}

async function readWorkbenchBuiltinSkillLayer(mirror = true): Promise<WorkbenchSkillLayer> {
  await prepareWorkbenchLibrary(mirror);
  return await readSkillLayer("builtin", workbenchLibraryRoot, "skills/builtin", parseFrontmatterBlock);
}

async function listWorkbenchSkillLayers(projectSkills: WorkbenchProjectSkills, userHome: string, mirror = true) {
  const layers = await Promise.all([
    readWorkbenchUserSkillLayer(mirror),
    readSkillLayer("user agents", userHome, ".agents/skills", parseFrontmatterBlock, true),
    readWorkbenchBuiltinSkillLayer(mirror),
  ]);
  return [...projectSkills.layers, ...layers];
}

export async function listWorkbenchLibrarySkills(): Promise<WorkbenchSkillSummary[]> {
  const definitions = await listWorkbenchLibrarySkillDefinitions();
  return definitions.map(createSkillSummary);
}

export async function listWorkbenchLibrarySkillDefinitions(): Promise<WorkbenchSkillDefinition[]> {
  return applySkillShadowing(await Promise.all([readWorkbenchUserSkillLayer(), readWorkbenchBuiltinSkillLayer()]));
}

export async function listActiveWorkbenchSkillDefinitions(
  projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS,
  userHome = os.homedir(),
  { mirror = true }: { mirror?: boolean } = {},
): Promise<WorkbenchSkillDefinition[]> {
  return applySkillShadowing(await listWorkbenchSkillLayers(projectSkills, userHome, mirror), projectSkills.hiddenNames);
}

export interface WorkbenchSkillLocation {
  /** A `.agents.local` tombstone hides every copy. */
  readonly hidden: boolean;
  /** Every searched layer in precedence order; `path` is null where the layer has no copy. */
  readonly layers: readonly { readonly source: WorkbenchSkillSource; readonly directory: string; readonly path: string | null }[];
}

export async function locateWorkbenchSkill(
  name: string,
  projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS,
  userHome = os.homedir(),
): Promise<WorkbenchSkillLocation> {
  const key = name.trim().toLocaleLowerCase();
  return {
    hidden: projectSkills.hiddenNames.includes(key),
    layers: (await listWorkbenchSkillLayers(projectSkills, userHome)).map(layer => ({
      source: layer.source,
      directory: layer.directory,
      path: layer.skills.find(skill => createSkillShadowKey(skill) === key)?.path ?? null,
    })),
  };
}

export async function listWorkbenchLibraryAgents(): Promise<WorkbenchAgentOption[]> {
  await ensureWorkbenchLibrary();
  let entries;
  try {
    entries = await fs.readdir(path.join(workbenchLibraryRoot, "agents"), { withFileTypes: true });
  } catch {
    return [];
  }

  const agents: WorkbenchAgentOption[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isAgentMarkdownFile(entry.name)) {
      continue;
    }

    const relativePath = normalizeRelativePath(path.join("agents", entry.name));
    const content = await fs.readFile(safeResolveLibraryPath(relativePath), "utf8");
    const frontmatter = parseFrontmatterBlock(content);
    if (!isAgentUserInvocable(frontmatter)) {
      continue;
    }

    agents.push({
      description: frontmatter?.get("description") ?? "",
      name: frontmatter?.get("name") ?? getAgentNameFromFileName(entry.name),
      path: createLibraryAgentId(relativePath),
      source: "library",
      sourceLabel: "Workbench Library",
    });
  }

  return agents.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
}

export async function readWorkbenchLibraryAgentDefinition(agentPath: string): Promise<WorkbenchAgentDefinition> {
  const relativePath = normalizeLibraryAgentPath(agentPath);
  if (isExcludedWorkbenchLibraryFile(relativePath)) {
    throw new Error("Template and README files cannot be selected as agents.");
  }

  const content = await fs.readFile(safeResolveLibraryPath(relativePath), "utf8");
  const frontmatter = parseFrontmatterBlock(content);
  if (!isAgentUserInvocable(frontmatter)) {
    throw new Error("Library agent is not user-invocable.");
  }

  return {
    description: frontmatter?.get("description") ?? "",
    name: frontmatter?.get("name") ?? getAgentNameFromFileName(path.basename(relativePath)),
    path: createLibraryAgentId(relativePath),
    prompt: content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim(),
    source: "library",
    sourceLabel: "Workbench Library",
  };
}

async function listWorkbenchLibraryInstructionFiles(): Promise<{
  fingerprint: string;
  files: WorkbenchInstructionFileEntry[];
}> {
  await ensureWorkbenchLibrary();
  let entries;
  try {
    entries = await fs.readdir(path.join(workbenchLibraryRoot, "instructions"), { withFileTypes: true });
  } catch {
    return {
      files: [],
      fingerprint: "",
    };
  }

  const files: WorkbenchInstructionFileEntry[] = [];
  for (const entry of entries) {
    if (isExcludedWorkbenchLibraryFile(entry.name)) {
      continue;
    }

    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }

    const relativePath = normalizeRelativePath(path.join("instructions", entry.name));
    const absolutePath = safeResolveLibraryPath(relativePath);
    const fingerprintPart = await statFileFingerprintPart(absolutePath, entry.name);
    if (!fingerprintPart) {
      continue;
    }

    files.push({
      absolutePath,
      fingerprintPart,
      name: entry.name.replace(/\.md$/i, ""),
    });
  }

  files.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));

  return {
    files,
    fingerprint: files.map((file) => file.fingerprintPart).join("|"),
  };
}

export async function listWorkbenchLibraryInstructions(): Promise<WorkbenchInstructionPack[]> {
  const { files, fingerprint } = await listWorkbenchLibraryInstructionFiles();
  if (workbenchInstructionCache?.fingerprint === fingerprint) {
    return workbenchInstructionCache.instructions;
  }

  const instructions: WorkbenchInstructionPack[] = [];
  for (const file of files) {
    const content = await readTextFile(file.absolutePath);
    if (!content?.trim()) {
      continue;
    }

    instructions.push({
      content: content.trim(),
      name: file.name,
      path: normalizeRelativePath(file.absolutePath),
    });
  }

  workbenchInstructionCache = {
    fingerprint,
    instructions,
  };

  return instructions;
}

function escapeXmlAttribute(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export async function buildWorkbenchSkillManifestInstructions(projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS) {
  const catalog = await buildWorkbenchSkillCatalog(projectSkills);
  if (!catalog) return null;
  return await (await createLibraryInstructionFileGeneration()).render("wb/mechanics/skills.md", {
    "skills.catalog": catalog,
  });
}

function normalizeSkillPathIdentity(value: string) {
  const normalizedPath = normalizeRelativePath(value.trim());
  return process.platform === "win32"
    ? normalizedPath.toLocaleLowerCase()
    : normalizedPath;
}

export function stripWorkbenchInstructionFrontmatter(content: string) {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

/** The digest covers the skill file itself, so a body edit is a change even when name and trigger stay. */
export interface WorkbenchSkillCatalogEntry {
  readonly name: string;
  readonly trigger: string;
  readonly digest: string;
}

export function readWorkbenchSkillCatalogEntry(skill: WorkbenchSkillDefinition): WorkbenchSkillCatalogEntry {
  return {
    name: createSkillShadowKey(skill),
    trigger: skill.description,
    digest: createHash("sha256").update(skill.content).digest("hex"),
  };
}

export function formatWorkbenchSkillCatalogEntry(entry: Pick<WorkbenchSkillCatalogEntry, "name" | "trigger">) {
  return `<skill name="${escapeXmlAttribute(entry.name)}" trigger="${escapeXmlAttribute(entry.trigger)}" />`;
}

export async function listWorkbenchSkillCatalog(projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS) {
  return (await listActiveWorkbenchSkillDefinitions(projectSkills)).map(readWorkbenchSkillCatalogEntry);
}

export async function buildWorkbenchSkillCatalog(
  projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS,
) {
  const entries = await listWorkbenchSkillCatalog(projectSkills);
  return entries.length ? entries.map(formatWorkbenchSkillCatalogEntry).join("\n") : null;
}

export async function listActivatedSkillDefinitions(
  projectSkills: WorkbenchProjectSkills,
  activatedSkillPaths: readonly string[],
) {
  const activatedPaths = new Set(
    activatedSkillPaths
      .map(normalizeSkillPathIdentity)
      .filter(Boolean),
  );
  if (!activatedPaths.size) return [];
  const activeSkills = await listActiveWorkbenchSkillDefinitions(projectSkills);
  return activeSkills.filter((skill) => activatedPaths.has(normalizeSkillPathIdentity(skill.path)));
}

/** Canonical path and catalog name of each active skill the paths select; unknown paths drop out. */
export async function resolveWorkbenchActivatedSkills(
  projectSkills: WorkbenchProjectSkills,
  activatedSkillPaths: readonly string[],
) {
  return (await listActivatedSkillDefinitions(projectSkills, activatedSkillPaths))
    .map(skill => ({ path: skill.path, name: createSkillShadowKey(skill) }));
}

export async function buildWorkbenchActivatedSkillCatalog(
  projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS,
  activatedSkillPaths: readonly string[] = [],
) {
  const activatedSkills = await listActivatedSkillDefinitions(projectSkills, activatedSkillPaths);
  const skills = await Promise.all(activatedSkills.map(async (skill) => {
    const attributes = `name="${escapeXmlAttribute(createSkillShadowKey(skill))}" trigger="${escapeXmlAttribute(skill.description)}"`;
    const body = stripWorkbenchInstructionFrontmatter(await renderWorkbenchSkillContent(skill)) + formatSkillComponentHints(skill.content);
    return { path: skill.path, body, entry: body ? `<skill ${attributes}>\n${body}\n</skill>` : `<skill ${attributes} />` };
  }));
  return {
    catalog: skills.length ? skills.map(skill => skill.entry).join("\n") : null,
    skills: skills.map(({ path, body }) => ({ path, body })),
  };
}

export interface WorkbenchLibraryBootstrapInstructionsOptions {
  readonly skipInstructionPackContents?: readonly string[];
}

function shouldIncludeInstructionPack(
  instructionPack: WorkbenchInstructionPack,
  options: WorkbenchLibraryBootstrapInstructionsOptions,
) {
  const normalizedContent = instructionPack.content.trim();
  return !options.skipInstructionPackContents?.some((content) => content.trim() === normalizedContent);
}

export async function buildWorkbenchLibraryBootstrapInstructions(
  projectSkills: WorkbenchProjectSkills = EMPTY_PROJECT_SKILLS,
  options: WorkbenchLibraryBootstrapInstructionsOptions = {},
) {
  const [skillManifest, instructionPacks] = await Promise.all([
    buildWorkbenchSkillManifestInstructions(projectSkills),
    listWorkbenchLibraryInstructions(),
  ]);
  const sections = [skillManifest];
  const includedInstructionPacks = instructionPacks.filter((instructionPack) => (
    shouldIncludeInstructionPack(instructionPack, options)
  ));

  if (includedInstructionPacks.length) {
    sections.push([
      "Workbench provides these universal instruction packs from the Workbench Library. Treat them as Workbench-provided instructions for this thread.",
      ...includedInstructionPacks.map((instructionPack) => [
        "",
        `## ${instructionPack.name}`,
        `Source: ${instructionPack.path}`,
        instructionPack.content,
      ].join("\n")),
    ].join("\n"));
  }

  const content = sections.filter((section): section is string => Boolean(section?.trim())).join("\n\n");
  return content || null;
}
