/*
 * Exports:
 * - ProjectInstructionContext: cwd and workspace roots used to select one project instruction chain.
 * - ProjectInstructionContent: rendered project instructions and their owning workspace root.
 * - buildProjectInstructionContentWithSources: resolve main and worktree-local instructions with active-source provenance, as
 *   agents receive them (files live claims hold read as accepted) or as saved.
 * - buildProjectInstructionContent: read the owning root-to-cwd AGENTS chain as agents receive it, without source narration.
 */

import path from "node:path";

import { isPathWithinRoot } from "../../project-paths";
import {
  createInstructionFileGeneration,
  trimRenderedContent,
  type InstructionSourceSpan,
  type RenderedInstructionContent,
} from "./instruction-file-generation";
import { readInstructionDrafts, type InstructionSourceView } from "./instruction-drafts";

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
  view: InstructionSourceView = "accepted",
): Promise<ProjectInstructionContent | null> {
  const owner = selectOwningRoot(context);
  if (!owner) return null;

  const instructionFiles = await createInstructionFileGeneration({
    rootPath: owner.root,
    scopeLabel: "project instructions",
    drafts: view === "accepted" ? await readInstructionDrafts(owner.root) : null,
  });
  const sections: RenderedInstructionContent[] = [];
  for (const directory of listChainDirectories(owner.root, owner.cwd)) {
    const relativePath = (fileName: string) => path.relative(owner.root, path.join(directory, fileName)).split(path.sep).join("/");
    const render = async (fileName: string) => trimRenderedContent(await instructionFiles.renderWithSources(relativePath(fileName)));
    if (
      await instructionFiles.exists(relativePath(AGENTS_OVERRIDE_FILE_NAME))
      || await instructionFiles.exists(relativePath(AGENTS_FILE_NAME))
    ) {
      sections.push(await render(AGENTS_FILE_NAME));
    }
    if (await instructionFiles.exists(relativePath(AGENTS_LOCAL_FILE_NAME))) {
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
