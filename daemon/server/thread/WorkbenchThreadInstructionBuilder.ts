/*
 * Exports:
 * - WorkbenchThreadInstructionRequest: what a provider knows about one launch; the builder supplies roots, origin and tools.
 * - WorkbenchThreadInstructionBuilderPorts: project and nested submodule roots, an existing thread's launch request, the thread's workflows, tool catalogue,
 *   capabilities, local origin and the thread's pins.
 * - default WorkbenchThreadInstructionBuilder: own building a managed thread's instructions (with its frozen skill list) and activated
 *   skill bodies (also read back unpinned for a thread's current context), pinning what each build delivers (later, for builds made before the thread had an id), switching a thread's workflow
 *   mid-session (its text and gates), rendering agent message tool markup (and templated messages' selectors) for a recipient, rendering one Library instruction file
 *   for a thread (by request or id, optionally with runtime slot values), rebuilding a stored prefix's hash, and showing what a thread was last given.
 */
import type { WorkbenchLocalCapabilitySettings, WorkbenchProjectRoot } from "workbench-shared/types";
import type { WorkbenchHarness } from "workbench-shared/types";
import { fillInstructionSlots } from "../lib/workbench/instructions/instruction-file-generation";
import * as workbenchPromptFiles from "../lib/workbench/instructions/WorkbenchPromptFiles";
import type { WorkbenchInstructionPrefixContext } from "../lib/workbench/instructions/WorkbenchPromptFiles";
import {
  renderWorkbenchToolReferences, selectWorkbenchInstructionTools, type WorkbenchInstructionTool,
} from "../lib/workbench/instructions/instruction-tool-reference";
import { readWorkbenchInstructionCapabilities } from "../lib/workbench/instructions/workbench-instruction-mechanics";
import { createManagedThreadFilter } from "../lib/workbench/instructions/workbench-managed-thread-instructions";
import type { WorkbenchPromptRoots } from "../lib/workbench/instructions/workbench-prompt-types";
import type WorkbenchThreadInstructionPins from "./WorkbenchThreadInstructionPins";
import type { WorkbenchInstructionPin } from "./WorkbenchThreadInstructionPins";

export interface WorkbenchThreadInstructionRequest {
  harness: WorkbenchHarness;
  model: string | null;
  /** Null before the provider assigned the thread an id; such builds are not pinned. */
  threadId: string | null;
  projectId?: string | null;
  cwd?: string | null;
  agentPath?: string | null;
  subagentName?: string | null;
  workflowIds?: readonly string[];
  role?: "agent" | "voice-to-text";
  instructionScope?: "full" | "threadUtilities";
  instructionInjections?: Readonly<Record<string, string>>;
  /** A sender's own daemon origin, such as a remote parent's; defaults to this daemon's. */
  workbenchOrigin?: string | null;
  /** Roots the caller already resolved, which then lists no nested roots; otherwise read from the project. */
  roots?: readonly WorkbenchProjectRoot[];
}

export interface WorkbenchThreadInstructionBuilderPorts {
  readRoots(projectId: string): Promise<WorkbenchPromptRoots>;
  /** What a launch of this existing thread would know; throws when the thread has no installed provider. */
  readThreadRequest(threadId: string): Promise<WorkbenchThreadInstructionRequest>;
  /** The thread's recorded workflows, or its kind's default. */
  readWorkflowIds(threadId: string): Promise<readonly string[]>;
  readInstructionTools(): Promise<readonly WorkbenchInstructionTool[]>;
  readLocalCapabilities(): Promise<WorkbenchLocalCapabilitySettings>;
  workbenchOrigin: string;
  pins: Pick<WorkbenchThreadInstructionPins, "pin" | "read" | "readSkills" | "readPrefix">;
}

export default class WorkbenchThreadInstructionBuilder {
  constructor(private readonly ports: WorkbenchThreadInstructionBuilderPorts) {}

  /**
   * Base and developer instructions for one launch, pinned as the thread's delivered prefix. A thread's skill list stays as its prefix
   * froze it, so skill edits never rewrite the cached prefix; only a thread's first build, or one after compaction, lists current skills.
   */
  async build(request: WorkbenchThreadInstructionRequest) {
    const context = await this.#context(request);
    const pinned = request.threadId ? await this.ports.pins.readSkills(request.threadId) : null;
    const skills = pinned && !pinned.refreeze ? pinned.frozen : await workbenchPromptFiles.listWorkbenchPromptSkills(context);
    const built = await workbenchPromptFiles.buildWorkbenchManagedThreadInstructions(
      { ...context, skills }, () => this.ports.readLocalCapabilities(),
    );
    const delivered: WorkbenchInstructionPin = { base: built.overlayLayers, prefix: built.prefix };
    if (request.threadId) await this.ports.pins.pin(request.threadId, delivered);
    return {
      baseInstructions: built.baseInstructions, developerInstructions: built.developerInstructions,
      /** What a build without a thread id delivered, for its provider to pin once it assigns one. */
      unpinned: request.threadId ? null : delivered,
    };
  }

  /** Pin a build made before its thread had an id, under the id the provider assigned. */
  async pin(threadId: string, delivered: WorkbenchInstructionPin) {
    await this.ports.pins.pin(threadId, delivered);
  }

  /** Filtered bodies of the skills this thread's current context activated, from current files and never pinned; null when none. */
  async activatedSkills(threadId: string) {
    const paths = [...(await this.ports.pins.read(threadId)).skills.keys()];
    if (!paths.length) return null;
    const built = await workbenchPromptFiles.buildWorkbenchManagedThreadActivatedSkills(
      { ...await this.#context(await this.ports.readThreadRequest(threadId)), activatedSkillPaths: paths }, () => this.ports.readLocalCapabilities(),
    );
    return built.catalog;
  }

  /** Filtered bodies of the given skills, pinned as the thread's skill layers; null when none still resolve. */
  async skills(request: WorkbenchThreadInstructionRequest, paths: readonly string[]) {
    const built = await workbenchPromptFiles.buildWorkbenchManagedThreadActivatedSkills(
      { ...await this.#context(request), activatedSkillPaths: paths }, () => this.ports.readLocalCapabilities(),
    );
    if (request.threadId) await this.ports.pins.pin(request.threadId, { skills: built.skillLayers });
    return built.catalog;
  }

  /**
   * A Workbench Library instruction file as this thread's agent reads it: comments, selectors and tool markup resolved for its harness.
   * Given `slots`, `<if>` tests them and they fill in after filtering, so filled-in content is never filtered; without, runtime slots
   * stay as `{name}` for the caller to fill.
   */
  async instruction(request: WorkbenchThreadInstructionRequest, relativePath: string, slots?: Readonly<Record<string, string>>) {
    const [template, filter] = await Promise.all([
      workbenchPromptFiles.readWorkbenchLibraryInstruction(relativePath),
      this.#context(request).then(context => createManagedThreadFilter(context, () => this.ports.readLocalCapabilities(), slots)),
    ]);
    const filtered = (filter(template, `instruction:${relativePath}`) ?? "").trim();
    return slots ? fillInstructionSlots(filtered, slots) : filtered;
  }

  /** `instruction` for a thread known by id, as its own agent reads it. */
  async threadInstruction(threadId: string, relativePath: string, slots?: Readonly<Record<string, string>>) {
    return await this.instruction(await this.ports.readThreadRequest(threadId), relativePath, slots);
  }

  /**
   * A thread switched workflows mid-session (a subagent forwarded or taken back): the new workflow's text as the thread reads
   * it now, with that workflow's modes and checklists pinned so its gates follow at once. Its prefix stays as delivered until
   * its next fresh session builds the new one. Null when the thread was never pinned.
   */
  async switchWorkflow(threadId: string, workflowId: string, subagentName: string | null) {
    const delivered = await this.ports.pins.readPrefix(threadId);
    if (!delivered) return null;
    const context = {
      ...delivered.context, workflowIds: [workflowId], subagentName,
      readInstructionTools: () => this.ports.readInstructionTools(),
    };
    const capabilities = () => this.ports.readLocalCapabilities();
    const [built, filter, template] = await Promise.all([
      workbenchPromptFiles.buildWorkbenchManagedThreadInstructions(context, capabilities),
      createManagedThreadFilter(context, capabilities),
      workbenchPromptFiles.readWorkbenchLibraryInstruction(`wb/workflows/${workflowId.toUpperCase()}.md`),
    ]);
    await this.ports.pins.pin(threadId, { base: built.overlayLayers, prefix: { hash: delivered.hash, context: delivered.context } });
    return (filter(template, `workflow:${workflowId}`) ?? "").trim();
  }

  /** Templated agent message text as this recipient's instructions would read: comments, selectors and tool markup resolved. */
  async renderAgentTemplate(text: string, recipient: WorkbenchThreadInstructionRequest) {
    const filter = await createManagedThreadFilter(await this.#context(recipient), () => this.ports.readLocalCapabilities());
    return (filter(text, "agentMessage") ?? "").trim();
  }

  /** Agent message text with its tool markup rendered as calls this recipient can make. */
  async renderAgentText(text: string, recipient: { harness: WorkbenchHarness; subagent: boolean }) {
    const [tools, capabilities] = await Promise.all([
      this.ports.readInstructionTools(),
      readWorkbenchInstructionCapabilities(() => this.ports.readLocalCapabilities()),
    ]);
    return renderWorkbenchToolReferences(text, recipient.harness, selectWorkbenchInstructionTools(tools, recipient, capabilities));
  }

  /** The hash a build from a stored input would deliver now; the stored input is rebuilt exactly, never re-resolved. */
  async prefixHash(context: WorkbenchInstructionPrefixContext) {
    return (await this.#rebuild(context)).hash;
  }

  /**
   * What the thread was last given: its pinned input, that input rebuilt from current files, and whether the rebuild still matches
   * the delivered prefix. Null when the thread was never pinned.
   */
  async delivered(threadId: string) {
    const prefix = await this.ports.pins.readPrefix(threadId);
    if (!prefix) return null;
    const rebuilt = await this.#rebuild(prefix.context);
    return { context: prefix.context, hash: prefix.hash, matches: rebuilt.hash === prefix.hash, rebuilt };
  }

  async #rebuild(context: WorkbenchInstructionPrefixContext) {
    const built = await workbenchPromptFiles.buildWorkbenchManagedThreadInstructions(
      { ...context, readInstructionTools: () => this.ports.readInstructionTools() }, () => this.ports.readLocalCapabilities(),
    );
    if (!built.prefix) throw new Error("The rebuilt prefix has no storable input.");
    return { hash: built.prefix.hash, baseInstructions: built.baseInstructions, developerInstructions: built.developerInstructions };
  }

  async #context(request: WorkbenchThreadInstructionRequest) {
    // Builds without workflows (fresh sessions after compaction) keep the thread's own, never a provider-guessed default.
    const workflowIds = request.workflowIds ?? (request.threadId ? await this.ports.readWorkflowIds(request.threadId) : undefined);
    const roots = request.roots ? { roots: request.roots } : request.projectId ? await this.ports.readRoots(request.projectId) : {};
    return {
      ...request,
      ...workflowIds ? { workflowIds } : {},
      ...roots,
      managedThread: true,
      workbenchOrigin: request.workbenchOrigin ?? this.ports.workbenchOrigin,
      readInstructionTools: () => this.ports.readInstructionTools(),
    };
  }
}
