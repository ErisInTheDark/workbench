/*
 * Exports:
 * - default WorkbenchHomeDraftProjectControl: the home draft composer's project pill, or Chat | project track while the chat project
 *   is selected; choosing a project moves the draft (and its open editor session) to that project's preferred folder.
 */
"use client";

import type { WorkbenchLogicalProject } from "workbench-shared/types";
import { LogicalProjectIdSchema } from "workbench-shared/workbench/identity";
import type { DraftPlacement } from "./use-draft-placement";
import WorkbenchDraftTargetControl from "./WorkbenchDraftTargetControl";
import WorkbenchProjectControl from "./WorkbenchProjectControl";

export default function WorkbenchHomeDraftProjectControl ({
  chatProjectId = null, placement, project, projects,
}: {
  /** The chat project, offered as the Chat choice beside the project picker when selected. */
  chatProjectId?: string | null;
  placement: DraftPlacement;
  /** The project the draft lives in now. */
  project: WorkbenchLogicalProject;
  /** The sidebar's selected projects. */
  projects: readonly WorkbenchLogicalProject[];
}) {
  const select = (nextProjectId: string) => {
    if (nextProjectId === project.id || !projects.some(({ id }) => id === nextProjectId)) return;
    placement.place(LogicalProjectIdSchema.parse(nextProjectId), null);
  };
  return chatProjectId && projects.some(({ id }) => id === chatProjectId) ? (
    <WorkbenchDraftTargetControl
      chatProjectId={chatProjectId}
      disabled={placement.isPending}
      onSelect={select}
      project={project}
      projects={projects}
    />
  ) : (
    <WorkbenchProjectControl
      disabled={placement.isPending || projects.length < 2}
      onSelect={select}
      project={project}
      projects={projects}
    />
  );
}
