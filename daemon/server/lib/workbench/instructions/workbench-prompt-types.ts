/*
 * Exports:
 * - WorkbenchPromptContext: prompt assembly input, including an optional frozen skill list.
 * - WorkbenchPromptNestedRoot/WorkbenchPromptRoots: a submodule arc root listed under the project roots, and both lists.
 * - WorkbenchPromptInstructions: assembled base and developer instructions, and the instruction layers they declare in prompt order.
 * - WorkbenchSkillLayer/WorkbenchActivatedSkillCatalog: activated skill bodies joined for the prompt, and each body's declared layer.
 */

import type { WorkbenchHarness, WorkbenchProjectRoot } from "workbench-shared/types";
import type { WorkbenchSkillCatalogEntry } from "../../workbench-library";
import type { InstructionSourceSpan } from "./instruction-file-generation";
import type { WorkbenchInstructionOverlays } from "./instruction-overlay-catalogue";

export interface WorkbenchPromptContext {
  readonly role?: "agent" | "voice-to-text";
  readonly agentPath?: string | null;
  readonly cwd?: string | null;
  readonly harness?: WorkbenchHarness | null;
  readonly managedThread?: boolean;
  readonly instructionScope?: "full" | "threadUtilities";
  readonly instructionInjections?: Readonly<Record<string, string>>;
  readonly activatedSkillPaths?: readonly string[];
  /** A thread's frozen skill list; absent lists the project's skills now. */
  readonly skills?: readonly WorkbenchSkillCatalogEntry[];
  readonly projectId?: string | null;
  readonly roots?: readonly WorkbenchProjectRoot[];
  /** Listed apart from `roots`, which own project instruction selection, so nested AGENTS files load under the containing root. */
  readonly nestedRoots?: readonly WorkbenchPromptNestedRoot[];
  readonly subagentName?: string | null;
  readonly threadId?: string | null;
  readonly workbenchOrigin?: string | null;
  readonly workflowIds?: readonly string[];
}

/** `patch`: the project-relative patch file a patch-mode submodule lands as; null in commits mode. */
export interface WorkbenchPromptNestedRoot {
  readonly id: string;
  readonly rootPath: string;
  readonly patch: string | null;
}

export interface WorkbenchPromptRoots {
  readonly roots: readonly WorkbenchProjectRoot[];
  readonly nestedRoots: readonly WorkbenchPromptNestedRoot[];
}

export interface WorkbenchPromptInstructions {
  readonly baseInstructions: string | null;
  readonly baseInstructionSources?: readonly InstructionSourceSpan[];
  readonly developerInstructions: string | null;
  readonly overlayLayers: readonly WorkbenchInstructionOverlays[];
}

export interface WorkbenchSkillLayer {
  readonly path: string;
  readonly layer: WorkbenchInstructionOverlays;
}

export interface WorkbenchActivatedSkillCatalog {
  readonly catalog: string | null;
  readonly skillLayers: readonly WorkbenchSkillLayer[];
}
