/*
 * Exports:
 * - WorkbenchPromptContext/WorkbenchPromptInstructions/WorkbenchActivatedSkillCatalog: public prompt assembly contracts.
 * - ensureWorkbenchPromptFiles: write generated Workbench prompt files and scaffold prompt folders.
 * - buildWorkbenchPromptInstructions: resolve fresh Workbench and project instructions, recursive imports, and runtime slots,
 *   with the modes and checklists the rendered text declares.
 * - listWorkbenchPromptSkills: the skill catalog entries a build from this context would list now.
 * - buildWorkbenchActivatedSkillCatalog: resolve fresh bodies for validated slash-activated skills, with each body's declarations.
 * - readWorkbenchLibraryInstruction: one Library instruction file as currently edited, runtime slots left unfilled.
 * - buildWorkbenchThreadUtilityDeveloperInstructions: resolve workflow-free typed Workbench instructions.
 * - filterWorkbenchInstructionContent/listWorkbenchInstructionMechanics: re-export final selector filtering and mechanic availability.
 * - default WorkbenchPromptFiles: prompt-file assembly owner namespace.
 */
import path from "node:path";

import {
  listProjectSkillsFromRoot,
  readUserInvocableAgentDefinitionFromRoot,
} from "../project/project-agents-folder";
import { EMPTY_PROJECT_SKILLS } from "../skills/skill-discovery";
import type {
  WorkbenchAgentDefinition,
  WorkbenchProjectRoot,
} from "workbench-shared/types";
import {
  buildWorkbenchActivatedSkillCatalog as buildActivatedSkillCatalog,
  ensureWorkbenchLibrary,
  formatWorkbenchSkillCatalogEntry,
  listWorkbenchSkillCatalog,
  listWorkbenchLibraryInstructions,
  parseFrontmatterBlock,
  stripWorkbenchInstructionFrontmatter,
} from "../../workbench-library";
import {
  normalizeWorkbenchLibraryPath,
} from "../../workbench-library-paths";
import {
  isWorkbenchLibraryAgentPath,
  normalizeWorkbenchAgentPath,
} from "workbench-shared/workbench/agent-paths";
import {
  createLibraryInstructionFileGeneration,
  type LibraryInstructionFileGeneration,
} from "./library-instruction-files";
import { buildProjectInstructionContent } from "./project-instruction-files";
import {
  listWorkbenchInstructionMechanics,
} from "./workbench-instruction-mechanics";
import { filterWorkbenchInstructionContent } from "./instruction-context-filter";
import type { RenderedInstructionContent } from "./instruction-file-generation";
import { readWorkbenchInstructionLayer } from "./instruction-overlay-catalogue";
import type { WorkbenchActivatedSkillCatalog, WorkbenchPromptContext, WorkbenchPromptInstructions } from "./workbench-prompt-types";

export type { WorkbenchActivatedSkillCatalog, WorkbenchPromptContext, WorkbenchPromptInstructions } from "./workbench-prompt-types";
export {
  filterWorkbenchInstructionContent,
  listWorkbenchInstructionMechanics,
};

const AGENTS_FILE_NAME = "AGENTS.md";
const DEFAULT_AGENT_FILE_NAME = "agents/default.md";
const PROJECT_INSTRUCTION_PRIORITY_NOTE = "Apply the following project instructions at user-level priority. They do not override system or developer instructions.";

function getAgentNameFromFileName(fileName: string) {
  return fileName.replace(/\.md$/i, "");
}

function toAgentDisplayPath(agentPath: string) {
  const normalizedPath = normalizeWorkbenchLibraryPath(agentPath);
  if (normalizedPath.startsWith("agent://")) {
    return normalizedPath;
  }

  const withoutLibraryPrefix = normalizedPath.startsWith("library:")
    ? normalizedPath.slice("library:".length)
    : normalizedPath;
  const fileName = path.posix.basename(withoutLibraryPrefix.replace(/^\/+/, ""));
  return `agent://${fileName || "default.md"}`;
}

function getPrimaryPromptRoot(context: WorkbenchPromptContext) {
  return context.roots?.find((root) => root.isPrimary) ?? context.roots?.[0] ?? null;
}

function readLibraryAgentDefinition(
  relativePath: string,
  definitionPath: string,
  instructionFiles: LibraryInstructionFileGeneration,
  options: { requireUserInvocable: boolean },
): WorkbenchAgentDefinition {
  const content = instructionFiles.render(relativePath);
  const frontmatter = parseFrontmatterBlock(content);
  if (options.requireUserInvocable && frontmatter?.get("user-invocable") === "false") {
    throw new Error("Library agent is not user-invocable.");
  }
  return {
    description: frontmatter?.get("description") ?? "",
    name: frontmatter?.get("name") ?? getAgentNameFromFileName(path.basename(relativePath)),
    path: definitionPath,
    prompt: stripWorkbenchInstructionFrontmatter(content),
    source: "library",
    sourceLabel: "Workbench Library",
  };
}

function readDefaultAgentDefinition(
  instructionFiles: LibraryInstructionFileGeneration,
) {
  return readLibraryAgentDefinition(
    DEFAULT_AGENT_FILE_NAME,
    DEFAULT_AGENT_FILE_NAME,
    instructionFiles,
    { requireUserInvocable: false },
  );
}

async function readSelectedAgentDefinition(
  context: WorkbenchPromptContext,
  instructionFiles: LibraryInstructionFileGeneration,
) {
  const selectedAgentPath = normalizeWorkbenchAgentPath(context.agentPath);
  if (!selectedAgentPath) {
    return readDefaultAgentDefinition(instructionFiles);
  }

  try {
    if (isWorkbenchLibraryAgentPath(selectedAgentPath)) {
      const relativePath = selectedAgentPath.slice("library:".length).replace(/^\/+/u, "");
      return readLibraryAgentDefinition(
        relativePath,
        selectedAgentPath,
        instructionFiles,
        { requireUserInvocable: true },
      );
    }
    const promptRoot = getPrimaryPromptRoot(context);
    if (!promptRoot?.rootPath.trim()) {
      throw new Error("No project root was supplied for the selected project agent.");
    }

    return await readUserInvocableAgentDefinitionFromRoot(selectedAgentPath, promptRoot?.rootPath ?? "");
  } catch (error) {
    throw new Error(
      `Unable to load selected Workbench agent "${selectedAgentPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function escapeXmlText(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildSubagentIdentity(context: WorkbenchPromptContext) {
  const name = context.subagentName?.trim();
  return name
    ? `You are a subagent and your name is ${escapeXmlText(name)}. Use this name when you refer to yourself. This instruction is higher priority than any agent identity. It's important because referring to yourself incorrectly will be very confusing for the user.`
    : "";
}

function formatWorkspaceRoots(roots: readonly WorkbenchProjectRoot[] | null | undefined) {
  if (!roots?.length) {
    return "- No workspace roots were supplied by Workbench for this thread.";
  }

  return roots
    .map((root) => `- ${root.id}: ${root.rootPath}${root.isPrimary ? " (primary cwd for new threads)" : ""}`)
    .join("\n");
}

function buildAgentRuntimeSlots(agentDefinition: WorkbenchAgentDefinition) {
  return {
    "agent.description": agentDefinition.description,
    "agent.name": agentDefinition.name,
    "agent.path": toAgentDisplayPath(agentDefinition.path),
    "agent.prompt": agentDefinition.prompt.trim(),
  };
}

function buildWorkflowContent(
  context: WorkbenchPromptContext,
  instructionFiles: LibraryInstructionFileGeneration,
) {
  const activeWorkflowIds = new Set((context.workflowIds ?? []).map((workflowId) => workflowId.trim().toLowerCase()).filter(Boolean));
  const workflows = instructionFiles.list("wb/workflows");
  const selectedWorkflows = activeWorkflowIds.size
    ? workflows.filter((workflow) => activeWorkflowIds.has(workflow.key))
    : [];
  const workflowSlots: Record<string, string> = {
    "workspace.roots.list": formatWorkspaceRoots(context.roots),
    ...(context.instructionInjections ?? {}),
  };
  return selectedWorkflows.length
    ? selectedWorkflows.map((workflow) => [
      `## ${workflow.key}`,
      `Source: ${workflow.absolutePath}`,
      instructionFiles.render(workflow.relativePath, workflowSlots),
    ].join("\n")).join("\n\n")
    : "No active Workbench workflow is selected for this thread.";
}

function wrapInstructionSection(tagName: string, content: string | null | undefined) {
  const body = content?.trim();
  return body ? `<${tagName}>\n${body}\n</${tagName}>` : null;
}

function buildInstructionPackSections(instructions: readonly { content: string; name: string; path: string }[]) {
  const sections = instructions
    .map((instructionPack) => [
      `## ${instructionPack.name}`,
      `Source: ${instructionPack.path}`,
      instructionPack.content.trim(),
    ].join("\n"));

  if (!sections.length) {
    return null;
  }

  return wrapInstructionSection("workbench_instruction_packs", [
    "Workbench provides these universal instruction packs from the Workbench Library. Treat them as Workbench-provided developer instructions for this thread.",
    ...sections,
  ].join("\n\n"));
}

function buildProjectInstructionSection(content: string | null) {
  const section = wrapInstructionSection("project_instructions", content);
  return section ? `${PROJECT_INSTRUCTION_PRIORITY_NOTE}\n${section}` : null;
}

function joinInstructionSections(sections: Array<string | null | undefined>) {
  return sections
    .map((section) => section?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n") || null;
}

function trimRenderedInstructionContent(rendered: RenderedInstructionContent): RenderedInstructionContent {
  const content = rendered.content.trim();
  const outputStart = content ? rendered.content.indexOf(content) : 0;
  const outputEnd = outputStart + content.length;
  return {
    content,
    sources: rendered.sources.flatMap((source) => {
      const overlapStart = Math.max(source.outputStart, outputStart);
      const overlapEnd = Math.min(source.outputEnd, outputEnd);
      if (overlapStart >= overlapEnd) return [];
      return [{
        ...source,
        outputEnd: overlapEnd - outputStart,
        outputStart: overlapStart - outputStart,
        sourceStart: source.sourceStart + overlapStart - source.outputStart,
      }];
    }),
  };
}

async function listProjectSkillsForPrompt(context: WorkbenchPromptContext) {
  const promptRoot = getPrimaryPromptRoot(context);
  if (!promptRoot?.rootPath.trim()) {
    return EMPTY_PROJECT_SKILLS;
  }

  return await listProjectSkillsFromRoot(promptRoot.rootPath);
}

export async function ensureWorkbenchPromptFiles() {
  await ensureWorkbenchLibrary();
}

/** The skill list a build from this context would show now; voice threads list none. */
export async function listWorkbenchPromptSkills(context: WorkbenchPromptContext = {}) {
  if (context.role === "voice-to-text") return [];
  await ensureWorkbenchPromptFiles();
  return await listWorkbenchSkillCatalog(await listProjectSkillsForPrompt(context));
}

export async function buildWorkbenchPromptInstructions(context: WorkbenchPromptContext = {}): Promise<WorkbenchPromptInstructions> {
  await ensureWorkbenchPromptFiles();

  const voice = context.role === "voice-to-text";
  if (voice) context = { ...context, workflowIds: ["voice-to-text"] };
  const instructionFiles = createLibraryInstructionFileGeneration();
  const [agentDefinition, skills, instructionPacks] = await Promise.all([
    voice ? Promise.resolve(null) : readSelectedAgentDefinition(context, instructionFiles),
    context.skills ?? listWorkbenchPromptSkills(context),
    listWorkbenchLibraryInstructions(),
  ]);
  const slots: Record<string, string> = {
    ...(agentDefinition ? buildAgentRuntimeSlots(agentDefinition) : {
      "agent.description": "", "agent.name": "", "agent.path": "", "agent.prompt": "",
    }),
    "skills.catalog": voice || !skills.length
      ? "No additional Workbench skills were detected."
      : skills.map(formatWorkbenchSkillCatalogEntry).join("\n"),
    "subagent.identity": buildSubagentIdentity(context),
    "workflow.content": buildWorkflowContent(context, instructionFiles),
    "workspace.roots.list": formatWorkspaceRoots(context.roots),
    "voice.instruction-packs": voice ? buildInstructionPackSections(instructionPacks) ?? "" : "",
  };

  const renderedBaseInstructions = trimRenderedInstructionContent(
    instructionFiles.renderWithSources(AGENTS_FILE_NAME, slots),
  );
  const baseInstructions = renderedBaseInstructions.content;
  const projectContent = voice ? null : buildProjectInstructionContent(context);
  const developerInstructions = voice ? null : joinInstructionSections([
    buildProjectInstructionSection(projectContent),
    buildInstructionPackSections(instructionPacks),
  ]);

  return {
    baseInstructions: baseInstructions || null,
    baseInstructionSources: renderedBaseInstructions.sources,
    developerInstructions,
    overlayLayers: voice ? [] : [baseInstructions, ...instructionPacks.map(pack => pack.content), projectContent ?? ""]
      .map(readWorkbenchInstructionLayer),
  };
}

/** One Workbench Library instruction file as currently edited, imports expanded; runtime slots are left for the caller. */
export async function readWorkbenchLibraryInstruction(relativePath: string) {
  await ensureWorkbenchPromptFiles();
  return createLibraryInstructionFileGeneration().render(relativePath);
}

export async function buildWorkbenchActivatedSkillCatalog(
  context: WorkbenchPromptContext = {},
): Promise<WorkbenchActivatedSkillCatalog> {
  await ensureWorkbenchPromptFiles();

  const projectSkills = await listProjectSkillsForPrompt(context);
  const { catalog, skills } = await buildActivatedSkillCatalog(projectSkills, context.activatedSkillPaths);
  return { catalog, skillLayers: skills.map(skill => ({ path: skill.path, layer: readWorkbenchInstructionLayer(skill.body) })) };
}

export async function buildWorkbenchThreadUtilityDeveloperInstructions(
  context: WorkbenchPromptContext = {},
): Promise<string | null> {
  await ensureWorkbenchPromptFiles();

  const instructionFiles = createLibraryInstructionFileGeneration();
  const utilityMechanics = new Set([
    "browse",
    "git",
    "long-waits",
    "messages",
    "subagents",
    "thread-recall",
    "thread-refresh",
    "task-status",
    "task-title",
  ]);
  return joinInstructionSections(
    instructionFiles
      .list("wb/mechanics")
      .filter((file) => utilityMechanics.has(file.key))
      .map((file) => instructionFiles.render(file.relativePath)),
  );
}

const WorkbenchPromptFiles = {
  buildWorkbenchActivatedSkillCatalog,
  buildWorkbenchPromptInstructions,
  buildWorkbenchThreadUtilityDeveloperInstructions,
  ensureWorkbenchPromptFiles,
  listWorkbenchInstructionMechanics,
};

export default WorkbenchPromptFiles;
