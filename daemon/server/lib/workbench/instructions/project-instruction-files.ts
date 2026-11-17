/*
 * Exports:
 * - ProjectInstructionContext: cwd and workspace roots used to select one project instruction chain.
 * - ProjectInstructionContent: rendered project instructions and their owning workspace root.
 * - buildProjectInstructionContentWithSources: resolve main and worktree-local instructions with active-source provenance.
 * - buildProjectInstructionContent: read the current owning root-to-cwd AGENTS chain without source narration.
 */

import fs from "node:fs/promises";
import path from "node:path";

import { isPathWithinRoot } from "../../project-paths";
import {
  createInstructionFileGeneration,
  trimRenderedContent,
  type InstructionSourceSpan,
  type RenderedInstructionContent,
} from "./instruction-file-generation";

export interface ProjectInstructionContext {
  readonly cwd?: string | null;
  readonly roots?: readonly { readonly rootPath: string }[] | null;
}

export interface ProjectInstructionContent extends RenderedInstructionContent {
  readonly rootPath: string;
}

const AGENTS_FILE_NAME = "AGENTS.md";
const AGENTS_OVERRIDE_FILE_NAME = "AGENTS.override.md";
const AGENTS_LOCAL_FILE_NAME = "AGENTS.local.md";
const WORKTREE_INSTRUCTION_NOTE = "The following are instructions specific to this worktree.";

async function isFile(filePath: string) {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function selectOwningRoot(context: ProjectInstructionContext) {
  const cwd = context.cwd?.trim();
  if (!cwd) return null;
  const resolvedCwd = path.resolve(cwd);
  const root = (context.roots ?? [])
    .map((candidate) => path.resolve(candidate.rootPath))
    .filter((candidate) => isPathWithinRoot(resolvedCwd, candidate))
    .sort((left, right) => right.length - left.length)[0];
  return root ? { cwd: resolvedCwd, root } : null;
}

function listChainDirectories(rootPath: string, cwd: string) {
  const relativeCwd = path.relative(rootPath, cwd);
  const segments = relativeCwd ? relativeCwd.split(path.sep).filter(Boolean) : [];
  const directories = [rootPath];
  let currentDirectory = rootPath;
  for (const segment of segments) {
    currentDirectory = path.join(currentDirectory, segment);
    directories.push(currentDirectory);
  }
  return directories;
}

export async function buildProjectInstructionContentWithSources(
  context: ProjectInstructionContext,
): Promise<ProjectInstructionContent | null> {
  const owner = selectOwningRoot(context);
  if (!owner) return null;

  const instructionFiles = await createInstructionFileGeneration({
    rootPath: owner.root,
    scopeLabel: "project instructions",
  });
  const sections: RenderedInstructionContent[] = [];
  for (const directory of listChainDirectories(owner.root, owner.cwd)) {
    const render = async (fileName: string) => {
      const relativePath = path.relative(owner.root, path.join(directory, fileName))
        .split(path.sep)
        .join("/");
      return trimRenderedContent(await instructionFiles.renderWithSources(relativePath));
    };
    if (
      await isFile(path.join(directory, AGENTS_OVERRIDE_FILE_NAME))
      || await isFile(path.join(directory, AGENTS_FILE_NAME))
    ) {
      sections.push(await render(AGENTS_FILE_NAME));
    }
    if (await isFile(path.join(directory, AGENTS_LOCAL_FILE_NAME))) {
      const local = await render(AGENTS_LOCAL_FILE_NAME);
      if (local.content) {
        sections.push({ content: WORKTREE_INSTRUCTION_NOTE, sources: [] }, local);
      }
    }
  }
  const nonEmptySections = sections.filter(({ content }) => content);
  if (!nonEmptySections.length) return null;

  let content = "";
  const sources: InstructionSourceSpan[] = [];
  nonEmptySections.forEach((section, index) => {
    if (index > 0) content += "\n\n";
    const outputStart = content.length;
    content += section.content;
    sources.push(...section.sources.map((source) => ({
      ...source,
      outputEnd: outputStart + source.outputEnd,
      outputStart: outputStart + source.outputStart,
    })));
  });

  return { content, rootPath: owner.root, sources };
}

export async function buildProjectInstructionContent(context: ProjectInstructionContext) {
  return (await buildProjectInstructionContentWithSources(context))?.content ?? null;
}
