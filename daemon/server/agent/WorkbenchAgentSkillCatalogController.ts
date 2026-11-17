/*
 * Exports:
 * - default WorkbenchAgentSkillCatalogController: own browser-visible agent, skill, proof-of-work checklist and workflow mode catalog reads, and the activatable skills messages are checked against.
 */
import { readWorkbenchInstructionOverlays } from "../lib/workbench/instructions/instruction-overlay-catalogue";
import type { ResolvedProject } from "../lib/project";
import {
  listProjectSkillsFromRoot,
  listUserInvocableAgentsFromResolvedProject,
  readUserInvocableAgentDefinitionFromRoot,
} from "../lib/workbench/project/project-agents-folder";
import { EMPTY_PROJECT_SKILLS, type WorkbenchProjectSkills } from "../lib/workbench/skills/skill-discovery";
import {
  buildWorkbenchLibraryBootstrapInstructions,
  listActiveWorkbenchSkillDefinitions,
  listWorkbenchLibraryInstructions,
} from "../lib/workbench-library";

interface WorkbenchAgentSkillCatalogOperations {
  buildBootstrap: typeof buildWorkbenchLibraryBootstrapInstructions;
  listActiveSkills: typeof listActiveWorkbenchSkillDefinitions;
  listInstructionPacks: typeof listWorkbenchLibraryInstructions;
  listProjectSkills: typeof listProjectSkillsFromRoot;
  listUserAgents: typeof listUserInvocableAgentsFromResolvedProject;
  readAgent: typeof readUserInvocableAgentDefinitionFromRoot;
  readInstructionOverlays: typeof readWorkbenchInstructionOverlays;
}

const defaultOperations: WorkbenchAgentSkillCatalogOperations = {
  buildBootstrap: buildWorkbenchLibraryBootstrapInstructions,
  listActiveSkills: listActiveWorkbenchSkillDefinitions,
  listInstructionPacks: listWorkbenchLibraryInstructions,
  listProjectSkills: listProjectSkillsFromRoot,
  listUserAgents: listUserInvocableAgentsFromResolvedProject,
  readAgent: readUserInvocableAgentDefinitionFromRoot,
  readInstructionOverlays: readWorkbenchInstructionOverlays,
};

export default class WorkbenchAgentSkillCatalogController {
  private readonly operations: WorkbenchAgentSkillCatalogOperations;

  constructor(
    private readonly resolveProjectById: (projectId: string) => Promise<ResolvedProject>,
    private readonly containsGlobalGuidance: (provider: string, sections: string[]) => Promise<boolean[]>,
    operations: Partial<WorkbenchAgentSkillCatalogOperations> = {},
  ) {
    this.operations = { ...defaultOperations, ...operations };
  }

  async listAgents(projectId: string) {
    const project = await this.resolveProjectById(projectId);
    return { data: await this.operations.listUserAgents(project) };
  }

  async readAgent(projectId: string, agentPath: string, provider: string) {
    const readAgent = agentPath.startsWith("library:")
      ? this.operations.readAgent(agentPath, "")
      : this.resolveProjectById(projectId).then((project) => this.operations.readAgent(agentPath, project.root));
    const data = await readAgent;
    const [providerGlobalDuplicate] = await this.containsGlobalGuidance(provider, [data.prompt]);
    return { providerGlobalDuplicate: providerGlobalDuplicate ?? false, data };
  }

  async readSkills(projectId: string | null, provider: string) {
    const [projectSkills, instructionPacks] = await Promise.all([
      this.readProjectSkills(projectId),
      this.operations.listInstructionPacks(),
    ]);
    const [activeSkills, globallyIncluded] = await Promise.all([
      this.activeSkillSummaries(projectSkills),
      this.containsGlobalGuidance(provider, instructionPacks.map(pack => pack.content)),
    ]);
    const globallyPresent = instructionPacks
      .filter((_pack, index) => globallyIncluded[index])
      .map((pack) => pack.content);
    return {
      data: activeSkills,
      instructionPacks,
      instructions: await this.operations.buildBootstrap(projectSkills, { skipInstructionPackContents: globallyPresent }) ?? "",
    };
  }

  async readProofOfWorkChecklists(projectId: string | null) {
    return { data: (await this.readOverlays(projectId)).checklists };
  }

  async readWorkflowModes(projectId: string | null) {
    return { data: (await this.readOverlays(projectId)).modes };
  }

  private async readOverlays(projectId: string | null) {
    const project = projectId ? await this.resolveProjectById(projectId) : null;
    return await this.operations.readInstructionOverlays({ projectRoot: project && project.kind !== "workbench-library" ? project.root : null });
  }

  /** The skills a message in this project can activate: the same list `readSkills` gives the composer, which mirrored the library. */
  async readActivatableSkills(projectId: string) {
    return await this.activeSkillSummaries(await this.readProjectSkills(projectId), { mirror: false });
  }

  private async readProjectSkills(projectId: string | null) {
    const project = projectId ? await this.resolveProjectById(projectId) : null;
    return project && project.kind !== "workbench-library" ? await this.operations.listProjectSkills(project.root) : EMPTY_PROJECT_SKILLS;
  }

  private async activeSkillSummaries(projectSkills: WorkbenchProjectSkills, options?: { mirror: boolean }) {
    return (await this.operations.listActiveSkills(projectSkills, undefined, options))
      .map(({ description, name, path, relativePath }) => ({ description, name, path, relativePath }));
  }
}
