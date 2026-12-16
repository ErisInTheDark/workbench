/*
 * Exports:
 * - default WorkbenchDraftTargetControl: the new-thread composer's Chat | project track; Chat is picked exactly while the draft sits
 *   in the chat project, and picking that project in the picker picks Chat.
 */
"use client";

import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "workbench-shared/types";
import { MessageCircleIcon } from "./workbench-icons";
import WorkbenchProjectControl from "./WorkbenchProjectControl";

type DraftProject = WorkbenchProjectOption | WorkbenchLogicalProject;

/** Both choices share one segment look, so the picked one reads the same whichever side it is. */
function segmentClassName(selected: boolean) {
  return `
    inline-flex items-center justify-center gap-1.5 rounded-full px-2.5 py-[0.3125rem] font-medium leading-none transition
    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
    ${selected
      ? "bg-[color-mix(in_srgb,var(--bg)_82%,transparent)] text-text shadow-[0_0_0_1px_color-mix(in_srgb,var(--text)_14%,transparent)]"
      : "text-fg/muted hover:bg-fg/5 hover:text-text"}
  `;
}

export default function WorkbenchDraftTargetControl({
  chatProjectId, disabled, onSelect, project, projects,
}: {
  chatProjectId: string;
  disabled: boolean;
  onSelect: (projectId: string) => void;
  /** The project the draft lives in now. */
  project: DraftProject;
  projects: readonly DraftProject[];
}) {
  const chat = project.id === chatProjectId;
  return (
    <div className="inline-flex min-w-0 items-stretch gap-0.5 rounded-full bg-fg/5 p-[0.1875rem]">
      <button
        aria-pressed={chat}
        className={`${segmentClassName(chat)} disabled:cursor-not-allowed disabled:opacity-45`}
        disabled={disabled}
        onClick={() => { if (!chat) onSelect(chatProjectId); }}
        type="button"
      >
        <MessageCircleIcon aria-hidden="true" className="shrink-0" size={14} />
        Chat
      </button>
      <WorkbenchProjectControl
        disabled={disabled || projects.length < 2}
        onSelect={onSelect}
        project={project}
        projects={projects}
        segmentClassName={segmentClassName(!chat)}
      />
    </div>
  );
}
